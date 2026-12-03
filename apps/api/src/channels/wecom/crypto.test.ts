import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  computeWeComSignature,
  decodeWeComAesKey,
  decryptWeComMessage,
  encryptWeComMessage,
  extractXmlTag,
  parseWeComXml,
  verifyWeComSignature,
  WeComCryptoError,
} from './crypto';

const VALID_AES_KEY = randomBytes(32).toString('base64').slice(0, 43);
const CORP_ID = 'ww_test_corp_12345';

describe('WeCom SHA1 signature', () => {
  test('computes deterministic sorted SHA1 and verifies in constant time', () => {
    const token = 'kortix_callback_token';
    const timestamp = '1700000000';
    const nonce = 'nonce_42';
    const encrypt = 'encrypted_blob_xyz';

    const sig = computeWeComSignature(token, timestamp, nonce, encrypt);
    expect(sig).toMatch(/^[0-9a-f]{40}$/);
    expect(verifyWeComSignature(token, timestamp, nonce, encrypt, sig)).toBe(true);
    expect(verifyWeComSignature(token, timestamp, nonce, encrypt, sig.toUpperCase())).toBe(true);

    // Tampered inputs / invalid signature shapes rejected
    expect(verifyWeComSignature('wrong_token', timestamp, nonce, encrypt, sig)).toBe(false);
    expect(verifyWeComSignature(token, '1700000001', nonce, encrypt, sig)).toBe(false);
    expect(verifyWeComSignature(token, timestamp, 'other', encrypt, sig)).toBe(false);
    expect(verifyWeComSignature(token, timestamp, nonce, `${encrypt}x`, sig)).toBe(false);
    expect(verifyWeComSignature(token, timestamp, nonce, encrypt, 'short')).toBe(false);
    expect(verifyWeComSignature(token, timestamp, nonce, encrypt, `${'z'.repeat(40)}`)).toBe(false);
    expect(verifyWeComSignature(token, timestamp, nonce, encrypt, '')).toBe(false);
  });
});

describe('decodeWeComAesKey', () => {
  test('decodes valid 43-char base64 key to exact 32 bytes and rejects malformed keys', () => {
    const key = decodeWeComAesKey(VALID_AES_KEY);
    expect(key.length).toBe(32);

    expect(() => decodeWeComAesKey(VALID_AES_KEY.slice(0, 42))).toThrow(WeComCryptoError);
    expect(() => decodeWeComAesKey(`${VALID_AES_KEY}=`)).toThrow(WeComCryptoError);
    expect(() => decodeWeComAesKey(`${VALID_AES_KEY.slice(0, 42)}-`)).toThrow(WeComCryptoError);
    expect(() => decodeWeComAesKey(`${VALID_AES_KEY.slice(0, 42)} `)).toThrow(WeComCryptoError);
  });
});

describe('encryptWeComMessage & decryptWeComMessage', () => {
  test('round-trips empty, ASCII, Unicode/emoji, and all 32-byte PKCS#7 padding boundaries', () => {
    const samples = [
      '',
      'echostr_ok_12345',
      '<xml><Content><![CDATA[你好世界 🚀 WeCom 测试]]></Content></xml>',
    ];
    for (let len = 0; len <= 64; len += 1) {
      samples.push('a'.repeat(len));
    }

    for (const plaintext of samples) {
      const cipher = encryptWeComMessage(VALID_AES_KEY, CORP_ID, plaintext);
      const rawBuf = Buffer.from(cipher, 'base64');
      expect(rawBuf.length % 32).toBe(0);
      const decrypted = decryptWeComMessage(VALID_AES_KEY, CORP_ID, cipher);
      expect(decrypted).toBe(plaintext);
    }
  });

  test('fails closed on wrong corpId (same and different length)', () => {
    const cipher = encryptWeComMessage(VALID_AES_KEY, CORP_ID, 'secret message');

    expect(() => decryptWeComMessage(VALID_AES_KEY, 'ww_test_corp_99999', cipher)).toThrow(
      WeComCryptoError,
    );
    expect(() => decryptWeComMessage(VALID_AES_KEY, 'ww_short', cipher)).toThrow(WeComCryptoError);
  });

  test('fails closed on tampered ciphertext or invalid base64', () => {
    const cipher = encryptWeComMessage(VALID_AES_KEY, CORP_ID, 'tamper me');
    const bytes = Buffer.from(cipher, 'base64');
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    const tampered = bytes.toString('base64');

    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, tampered)).toThrow(WeComCryptoError);
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, 'not!valid!b64!')).toThrow(
      WeComCryptoError,
    );
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, 'AAAA')).toThrow(WeComCryptoError);
  });

  test('fails closed on bad PKCS#7 padding bytes (pad=0, pad=33, mixed tail)', () => {
    const key = decodeWeComAesKey(VALID_AES_KEY);
    const iv = key.subarray(0, 16);

    const encryptRaw = (buf: Buffer): string => {
      const cipher = createCipheriv('aes-256-cbc', key, iv);
      cipher.setAutoPadding(false);
      return Buffer.concat([cipher.update(buf), cipher.final()]).toString('base64');
    };

    // pad = 0
    const badPadZero = Buffer.alloc(32, 0);
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, encryptRaw(badPadZero))).toThrow(
      WeComCryptoError,
    );

    // pad = 33 (> 32)
    const badPadOver = Buffer.alloc(64, 33);
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, encryptRaw(badPadOver))).toThrow(
      WeComCryptoError,
    );

    // inconsistent padding tail (last byte says 4, preceding byte is 0x00)
    const badPadMixed = Buffer.alloc(32, 0);
    badPadMixed[31] = 4;
    badPadMixed[30] = 4;
    badPadMixed[29] = 0; // mismatch
    badPadMixed[28] = 4;
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, encryptRaw(badPadMixed))).toThrow(
      WeComCryptoError,
    );

    // out-of-bounds msgLen
    const oob = Buffer.alloc(32, 1);
    oob.writeUInt32BE(9999, 16);
    oob[31] = 1; // valid pad=1 -> body length 31, msgLen=9999 > 11
    expect(() => decryptWeComMessage(VALID_AES_KEY, CORP_ID, encryptRaw(oob))).toThrow(
      WeComCryptoError,
    );
  });
});

describe('extractXmlTag & parseWeComXml', () => {
  test('parses CDATA, plain text, entities, encrypted envelope, and template_card_event with SelectedItems', () => {
    const encryptedXml = `
      <xml>
        <ToUserName><![CDATA[ww_corp]]></ToUserName>
        <AgentID><![CDATA[1000002]]></AgentID>
        <Encrypt><![CDATA[BASE64_CIPHER_HERE]]></Encrypt>
      </xml>
    `;
    expect(extractXmlTag(encryptedXml, 'Encrypt')).toBe('BASE64_CIPHER_HERE');
    const outer = parseWeComXml(encryptedXml);
    expect(outer.toUserName).toBe('ww_corp');
    expect(outer.agentId).toBe('1000002');
    expect(outer.encrypt).toBe('BASE64_CIPHER_HERE');

    const textXml = `
      <xml>
        <ToUserName><![CDATA[ww_corp]]></ToUserName>
        <FromUserName><![CDATA[zhangsan]]></FromUserName>
        <CreateTime>1710000123</CreateTime>
        <MsgType><![CDATA[text]]></MsgType>
        <Content><![CDATA[Line 1\nLine 2 & <raw>]]></Content>
        <MsgId>99887766</MsgId>
        <AgentID>1000002</AgentID>
      </xml>
    `;
    const msg = parseWeComXml(textXml);
    expect(msg).toEqual({
      toUserName: 'ww_corp',
      fromUserName: 'zhangsan',
      createTime: 1710000123,
      msgType: 'text',
      content: 'Line 1\nLine 2 & <raw>',
      msgId: '99887766',
      agentId: '1000002',
    });

    const cardXml = `
      <xml>
        <ToUserName><![CDATA[ww_corp]]></ToUserName>
        <FromUserName><![CDATA[lisi]]></FromUserName>
        <CreateTime>1710000200</CreateTime>
        <MsgType><![CDATA[event]]></MsgType>
        <Event><![CDATA[template_card_event]]></Event>
        <EventKey><![CDATA[ka:allow:exec_77]]></EventKey>
        <TaskId><![CDATA[ka_exec_77]]></TaskId>
        <CardType><![CDATA[button_interaction]]></CardType>
        <ResponseCode><![CDATA[resp_code_123]]></ResponseCode>
        <AgentID>1000002</AgentID>
        <SelectedItems>
          <SelectedItem>
            <QuestionKey><![CDATA[env]]></QuestionKey>
            <OptionIds>
              <OptionId><![CDATA[staging]]></OptionId>
              <OptionId><![CDATA[prod]]></OptionId>
            </OptionIds>
          </SelectedItem>
        </SelectedItems>
      </xml>
    `;
    const cardEvent = parseWeComXml(cardXml);
    expect(cardEvent.event).toBe('template_card_event');
    expect(cardEvent.eventKey).toBe('ka:allow:exec_77');
    expect(cardEvent.taskId).toBe('ka_exec_77');
    expect(cardEvent.responseCode).toBe('resp_code_123');
    expect(cardEvent.selectedItems).toEqual([
      { questionKey: 'env', optionIds: ['staging', 'prod'] },
    ]);
  });

  test('rejects XXE DOCTYPE and ENTITY declarations fail-closed', () => {
    const xxe = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><xml><Content>&xxe;</Content></xml>`;
    expect(() => extractXmlTag(xxe, 'Content')).toThrow(WeComCryptoError);
    expect(() => parseWeComXml(xxe)).toThrow(WeComCryptoError);
  });
});
