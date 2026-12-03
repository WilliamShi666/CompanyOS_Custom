/**
 * Zero-dependency WeCom (Enterprise WeChat) callback cryptography & XXE-proof
 * flat XML parser using `node:crypto`.
 *
 * Implements WeCom's official callback security protocol:
 *   - SHA1 signature over sorted `[token, timestamp, nonce, encrypt]` with
 *     constant-time `timingSafeEqual` verification.
 *   - AES-256-CBC with 43-char Base64 `EncodingAESKey` (+ `'='` -> 32-byte key),
 *     `IV = key[0..15]`, PKCS#7 **32-byte** block padding, and framing:
 *     `16 random bytes || 4-byte UInt32BE msgLen || msg UTF-8 || corpId UTF-8`.
 *   - Constant-time `corpId` verification on decrypt (fail closed on any
 *     padding, length, or `corpId` mismatch).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { WeComInboundXmlEvent, WeComSelectedItem } from './types';

const WECOM_PKCS7_BLOCK_SIZE = 32;
const WECOM_AES_KEY_RE = /^[A-Za-z0-9+/]{43}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const XXE_FORBIDDEN_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;

export class WeComCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeComCryptoError';
  }
}

/**
 * Compute WeCom callback SHA1 hex signature:
 * `sha1([token, timestamp, nonce, encrypt].sort().join(''))`.
 */
export function computeWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
): string {
  const joined = [token, timestamp, nonce, encrypt].sort().join('');
  return createHash('sha1').update(joined, 'utf8').digest('hex');
}

/**
 * Constant-time verification of a WeCom callback `msg_signature` parameter.
 */
export function verifyWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
  msgSignature: string,
): boolean {
  if (!msgSignature || typeof msgSignature !== 'string') return false;
  const candidate = msgSignature.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(candidate)) return false;

  const expected = computeWeComSignature(token, timestamp, nonce, encrypt);
  const expectedBuf = Buffer.from(expected, 'ascii');
  const candidateBuf = Buffer.from(candidate, 'ascii');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Decode a 43-character WeCom `EncodingAESKey` into an exact 32-byte AES-256
 * key Buffer (`iv = key.subarray(0, 16)`).
 */
export function decodeWeComAesKey(encodingAesKey: string): Buffer {
  if (typeof encodingAesKey !== 'string' || !WECOM_AES_KEY_RE.test(encodingAesKey)) {
    throw new WeComCryptoError('Invalid WeCom EncodingAESKey: expected 43 base64 characters');
  }
  const key = Buffer.from(`${encodingAesKey}=`, 'base64');
  if (key.length !== 32) {
    throw new WeComCryptoError('Invalid WeCom EncodingAESKey: decoded key must be 32 bytes');
  }
  return key;
}

function pkcs7Pad32(data: Buffer): Buffer {
  const padLen = WECOM_PKCS7_BLOCK_SIZE - (data.length % WECOM_PKCS7_BLOCK_SIZE);
  const pad = Buffer.alloc(padLen, padLen);
  return Buffer.concat([data, pad]);
}

function pkcs7Unpad32(data: Buffer): Buffer {
  if (data.length === 0 || data.length % WECOM_PKCS7_BLOCK_SIZE !== 0) {
    throw new WeComCryptoError('Invalid WeCom decrypted block length');
  }
  const pad = data[data.length - 1]!;
  if (pad < 1 || pad > WECOM_PKCS7_BLOCK_SIZE || pad > data.length) {
    throw new WeComCryptoError('Invalid WeCom PKCS#7 padding value');
  }
  let diff = 0;
  const start = data.length - pad;
  for (let i = start; i < data.length; i += 1) {
    diff |= data[i]! ^ pad;
  }
  if (diff !== 0) {
    throw new WeComCryptoError('Invalid WeCom PKCS#7 padding bytes');
  }
  return data.subarray(0, start);
}

/**
 * Encrypt a plaintext payload using WeCom's AES-256-CBC + PKCS#7 (32-byte)
 * envelope format and return standard Base64 ciphertext.
 */
export function encryptWeComMessage(
  encodingAesKey: string,
  corpId: string,
  plaintext: string,
  random16?: Buffer,
): string {
  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);

  const prefix = random16 ?? randomBytes(16);
  if (prefix.length !== 16) {
    throw new WeComCryptoError('WeCom random prefix must be exactly 16 bytes');
  }

  const msgBuf = Buffer.from(plaintext, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, 'utf8');

  const unpadded = Buffer.concat([prefix, lenBuf, msgBuf, corpBuf]);
  const padded = pkcs7Pad32(unpadded);

  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return encrypted.toString('base64');
}

/**
 * Decrypt a Base64 WeCom AES-256-CBC ciphertext, validate PKCS#7 (32-byte)
 * padding and message bounds, and verify the trailing `corpId` with
 * `timingSafeEqual`. Fails closed on any tampering or mismatch.
 */
export function decryptWeComMessage(
  encodingAesKey: string,
  expectedCorpId: string,
  cipherBase64: string,
): string {
  if (typeof cipherBase64 !== 'string') {
    throw new WeComCryptoError('WeCom ciphertext must be a Base64 string');
  }
  const normalized = cipherBase64.replace(/\s+/g, '');
  if (!normalized || normalized.length % 4 !== 0 || !STRICT_BASE64_RE.test(normalized)) {
    throw new WeComCryptoError('WeCom ciphertext is not valid Base64');
  }

  const cipherBuf = Buffer.from(normalized, 'base64');
  if (cipherBuf.length < WECOM_PKCS7_BLOCK_SIZE || cipherBuf.length % 16 !== 0) {
    throw new WeComCryptoError('WeCom ciphertext length is invalid');
  }

  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch {
    throw new WeComCryptoError('WeCom AES-256-CBC decryption failed');
  }

  const body = pkcs7Unpad32(decrypted);
  if (body.length < 20) {
    throw new WeComCryptoError('WeCom decrypted payload too short');
  }

  const msgLen = body.readUInt32BE(16);
  if (msgLen > body.length - 20) {
    throw new WeComCryptoError('WeCom decrypted message length out of bounds');
  }

  const msgBuf = body.subarray(20, 20 + msgLen);
  const actualCorpBuf = body.subarray(20 + msgLen);
  const expectedCorpBuf = Buffer.from(expectedCorpId, 'utf8');

  if (
    actualCorpBuf.length !== expectedCorpBuf.length ||
    !timingSafeEqual(actualCorpBuf, expectedCorpBuf)
  ) {
    throw new WeComCryptoError('WeCom decrypted corpId mismatch');
  }

  return msgBuf.toString('utf8');
}

// ─── XXE-Proof Flat XML Parser ──────────────────────────────────────────────

function assertNoXxe(xml: string): void {
  if (XXE_FORBIDDEN_RE.test(xml)) {
    throw new WeComCryptoError('Refused XML containing DOCTYPE or ENTITY declaration');
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unescapeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractRawTagInner(xml: string, tag: string): string | undefined {
  const safeTag = escapeRegex(tag);
  const cdataRe = new RegExp(`<${safeTag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${safeTag}>`);
  const cdataMatch = cdataRe.exec(xml);
  if (cdataMatch) {
    return cdataMatch[1];
  }
  const plainRe = new RegExp(`<${safeTag}>([\\s\\S]*?)</${safeTag}>`);
  const plainMatch = plainRe.exec(xml);
  if (plainMatch) {
    return unescapeXmlEntities(plainMatch[1]!.trim());
  }
  return undefined;
}

/**
 * Safely extract a single flat tag value from a WeCom XML envelope (handling
 * both `<Tag><![CDATA[...]]></Tag>` and `<Tag>...</Tag>`). Rejects `<!DOCTYPE`
 * and `<!ENTITY` declarations to prevent XXE.
 */
export function extractXmlTag(xml: string, tag: string): string | undefined {
  if (typeof xml !== 'string' || !xml) return undefined;
  assertNoXxe(xml);
  if (!/^[A-Za-z0-9_:-]+$/.test(tag)) return undefined;
  return extractRawTagInner(xml, tag);
}

function parseSelectedItems(xml: string): WeComSelectedItem[] | undefined {
  const container = /<SelectedItems>([\s\S]*?)<\/SelectedItems>/.exec(xml)?.[1];
  if (!container) return undefined;

  const items: WeComSelectedItem[] = [];
  const itemRe = /<SelectedItem>([\s\S]*?)<\/SelectedItem>/g;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(container)) !== null) {
    const block = itemMatch[1] ?? '';
    const questionKey = extractRawTagInner(block, 'QuestionKey') ?? '';
    const optionIds: string[] = [];
    const optionRe = /<OptionId>(?:\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*|([\s\S]*?))<\/OptionId>/g;
    let optMatch: RegExpExecArray | null;
    while ((optMatch = optionRe.exec(block)) !== null) {
      const raw = optMatch[1] !== undefined ? optMatch[1] : unescapeXmlEntities((optMatch[2] ?? '').trim());
      if (raw) optionIds.push(raw);
    }
    if (questionKey || optionIds.length > 0) {
      items.push({ questionKey, optionIds });
    }
  }
  return items.length > 0 ? items : undefined;
}

/**
 * Parse a flat WeCom XML envelope (outer encrypted wrapper or decrypted
 * plaintext event) without invoking any external XML entity resolver.
 */
export function parseWeComXml(xml: string): WeComInboundXmlEvent {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new WeComCryptoError('Empty WeCom XML payload');
  }
  assertNoXxe(xml);

  const rawCreateTime = extractRawTagInner(xml, 'CreateTime');
  const parsedCreateTime = rawCreateTime ? Number.parseInt(rawCreateTime, 10) : 0;

  const content = extractRawTagInner(xml, 'Content');
  const msgId = extractRawTagInner(xml, 'MsgId');
  const agentId = extractRawTagInner(xml, 'AgentID');
  const event = extractRawTagInner(xml, 'Event');
  const eventKey = extractRawTagInner(xml, 'EventKey');
  const taskId = extractRawTagInner(xml, 'TaskId');
  const cardType = extractRawTagInner(xml, 'CardType');
  const responseCode = extractRawTagInner(xml, 'ResponseCode');
  const encrypt = extractRawTagInner(xml, 'Encrypt');
  const selectedItems = parseSelectedItems(xml);

  return {
    toUserName: extractRawTagInner(xml, 'ToUserName') ?? '',
    fromUserName: extractRawTagInner(xml, 'FromUserName') ?? '',
    createTime: Number.isFinite(parsedCreateTime) ? parsedCreateTime : 0,
    msgType: extractRawTagInner(xml, 'MsgType') ?? '',
    ...(content !== undefined ? { content } : {}),
    ...(msgId !== undefined ? { msgId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(cardType !== undefined ? { cardType } : {}),
    ...(responseCode !== undefined ? { responseCode } : {}),
    ...(encrypt !== undefined ? { encrypt } : {}),
    ...(selectedItems ? { selectedItems } : {}),
  };
}
