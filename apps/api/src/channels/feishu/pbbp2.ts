/**
 * Zero-dependency Protobuf binary codec for Feishu's `pbbp2.Frame` wire
 * protocol (used over the `/callback/ws/endpoint` WebSocket long connection).
 *
 * Schema (`pbbp2`):
 *   message Header {
 *     string key = 1;
 *     string value = 2;
 *   }
 *   message Frame {
 *     uint64 SeqID = 1;
 *     uint64 LogID = 2;
 *     int32 service = 3;
 *     int32 method = 4;
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes payload = 8;
 *     string LogIDNew = 9;
 *   }
 */

export const MAX_PBBP2_FRAME_BYTES = 8 * 1024 * 1024; // 8 MiB

export const PBBP2_METHOD_CONTROL = 0;
export const PBBP2_METHOD_DATA = 1;

export const PBBP2_TYPE_PING = 'ping';
export const PBBP2_TYPE_PONG = 'pong';
export const PBBP2_TYPE_EVENT = 'event';
export const PBBP2_TYPE_CARD = 'card';

export interface Pbbp2Header {
  key: string;
  value: string;
}

export interface Pbbp2Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: Pbbp2Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export class Pbbp2Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Pbbp2Error';
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

function appendVarint(out: number[], value: bigint): void {
  let v = BigInt.asUintN(64, value);
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}

function appendTag(out: number[], fieldNumber: number, wireType: number): void {
  appendVarint(out, BigInt((fieldNumber << 3) | wireType));
}

function appendBytes(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  appendTag(out, fieldNumber, WIRE_BYTES);
  appendVarint(out, BigInt(bytes.byteLength));
  for (let i = 0; i < bytes.byteLength; i++) {
    out.push(bytes[i]!);
  }
}

function appendString(out: number[], fieldNumber: number, value: string): void {
  if (!value) return;
  appendBytes(out, fieldNumber, textEncoder.encode(value));
}

function encodeHeader(header: Pbbp2Header): Uint8Array {
  const out: number[] = [];
  appendString(out, 1, header.key);
  appendString(out, 2, header.value);
  return Uint8Array.from(out);
}

/** Encode a `pbbp2.Frame` into Protobuf binary wire format. */
export function encodePbbp2Frame(
  frame: Pbbp2Frame,
  maxBytes: number = MAX_PBBP2_FRAME_BYTES,
): Uint8Array {
  const out: number[] = [];

  if (frame.seqId !== 0n) {
    appendTag(out, 1, WIRE_VARINT);
    appendVarint(out, frame.seqId);
  }
  if (frame.logId !== 0n) {
    appendTag(out, 2, WIRE_VARINT);
    appendVarint(out, frame.logId);
  }
  if (frame.service !== 0) {
    appendTag(out, 3, WIRE_VARINT);
    appendVarint(out, BigInt(Math.trunc(frame.service)));
  }
  if (frame.method !== 0) {
    appendTag(out, 4, WIRE_VARINT);
    appendVarint(out, BigInt(Math.trunc(frame.method)));
  }
  for (const header of frame.headers) {
    appendBytes(out, 5, encodeHeader(header));
  }
  if (frame.payloadEncoding) {
    appendString(out, 6, frame.payloadEncoding);
  }
  if (frame.payloadType) {
    appendString(out, 7, frame.payloadType);
  }
  if (frame.payload && frame.payload.byteLength > 0) {
    if (out.length + frame.payload.byteLength > maxBytes) {
      throw new Pbbp2Error(`Frame exceeds max size (${maxBytes} bytes)`);
    }
    appendBytes(out, 8, frame.payload);
  }
  if (frame.logIdNew) {
    appendString(out, 9, frame.logIdNew);
  }

  if (out.length > maxBytes) {
    throw new Pbbp2Error(`Frame exceeds max size (${maxBytes} bytes)`);
  }
  return Uint8Array.from(out);
}

interface ReaderState {
  buf: Uint8Array;
  pos: number;
  end: number;
}

function readVarint(state: ReaderState): bigint {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i++) {
    if (state.pos >= state.end) {
      throw new Pbbp2Error('Truncated varint in pbbp2 frame');
    }
    const byte = state.buf[state.pos++]!;
    if (i === 9 && byte > 0x01) {
      throw new Pbbp2Error('Malformed 64-bit varint overflow in pbbp2 frame');
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7n;
  }
  throw new Pbbp2Error('Unterminated varint in pbbp2 frame');
}

function readLengthDelimited(state: ReaderState): Uint8Array {
  const rawLen = readVarint(state);
  const remaining = BigInt(state.end - state.pos);
  if (rawLen > remaining) {
    throw new Pbbp2Error(
      `Truncated length-delimited field: declared ${rawLen.toString()} bytes, ${remaining.toString()} remaining`,
    );
  }
  const len = Number(rawLen);
  const slice = state.buf.subarray(state.pos, state.pos + len);
  state.pos += len;
  return slice;
}

function skipField(state: ReaderState, wireType: number): void {
  switch (wireType) {
    case WIRE_VARINT:
      readVarint(state);
      return;
    case WIRE_FIXED64:
      if (state.end - state.pos < 8) {
        throw new Pbbp2Error('Truncated 64-bit fixed field in pbbp2 frame');
      }
      state.pos += 8;
      return;
    case WIRE_BYTES:
      readLengthDelimited(state);
      return;
    case WIRE_FIXED32:
      if (state.end - state.pos < 4) {
        throw new Pbbp2Error('Truncated 32-bit fixed field in pbbp2 frame');
      }
      state.pos += 4;
      return;
    default:
      throw new Pbbp2Error(`Unsupported protobuf wire type: ${wireType}`);
  }
}

function decodeHeader(bytes: Uint8Array): Pbbp2Header {
  const state: ReaderState = { buf: bytes, pos: 0, end: bytes.byteLength };
  let key = '';
  let value = '';

  while (state.pos < state.end) {
    const tag = readVarint(state);
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber === 0) {
      throw new Pbbp2Error('Invalid protobuf field number 0 in Header');
    }
    if (fieldNumber === 1 && wireType === WIRE_BYTES) {
      key = textDecoder.decode(readLengthDelimited(state));
    } else if (fieldNumber === 2 && wireType === WIRE_BYTES) {
      value = textDecoder.decode(readLengthDelimited(state));
    } else {
      skipField(state, wireType);
    }
  }

  return { key, value };
}

/** Decode a Protobuf binary buffer into a `pbbp2.Frame`. */
export function decodePbbp2Frame(
  bytes: Uint8Array,
  maxBytes: number = MAX_PBBP2_FRAME_BYTES,
): Pbbp2Frame {
  if (bytes.byteLength > maxBytes) {
    throw new Pbbp2Error(`Frame exceeds max size (${bytes.byteLength} > ${maxBytes} bytes)`);
  }

  const state: ReaderState = { buf: bytes, pos: 0, end: bytes.byteLength };
  const frame: Pbbp2Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };

  while (state.pos < state.end) {
    const tag = readVarint(state);
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber === 0) {
      throw new Pbbp2Error('Invalid protobuf field number 0 in Frame');
    }

    switch (fieldNumber) {
      case 1:
        if (wireType !== WIRE_VARINT) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for SeqID`);
        }
        frame.seqId = BigInt.asUintN(64, readVarint(state));
        break;
      case 2:
        if (wireType !== WIRE_VARINT) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for LogID`);
        }
        frame.logId = BigInt.asUintN(64, readVarint(state));
        break;
      case 3:
        if (wireType !== WIRE_VARINT) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for service`);
        }
        frame.service = Number(BigInt.asIntN(32, readVarint(state)));
        break;
      case 4:
        if (wireType !== WIRE_VARINT) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for method`);
        }
        frame.method = Number(BigInt.asIntN(32, readVarint(state)));
        break;
      case 5:
        if (wireType !== WIRE_BYTES) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for headers`);
        }
        frame.headers.push(decodeHeader(readLengthDelimited(state)));
        break;
      case 6:
        if (wireType !== WIRE_BYTES) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for payload_encoding`);
        }
        frame.payloadEncoding = textDecoder.decode(readLengthDelimited(state));
        break;
      case 7:
        if (wireType !== WIRE_BYTES) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for payload_type`);
        }
        frame.payloadType = textDecoder.decode(readLengthDelimited(state));
        break;
      case 8: {
        if (wireType !== WIRE_BYTES) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for payload`);
        }
        const slice = readLengthDelimited(state);
        // Copy out of the incoming buffer so retained payloads do not pin large WS buffers.
        frame.payload = slice.slice();
        break;
      }
      case 9:
        if (wireType !== WIRE_BYTES) {
          throw new Pbbp2Error(`Unexpected wire type ${wireType} for LogIDNew`);
        }
        frame.logIdNew = textDecoder.decode(readLengthDelimited(state));
        break;
      default:
        skipField(state, wireType);
        break;
    }
  }

  return frame;
}

/** Convert `pbbp2.Header[]` into a plain key-value record (last header wins). */
export function headerMap(headers: readonly Pbbp2Header[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    out[h.key] = h.value;
  }
  return out;
}

/** Read the last matching header value for `key`. */
export function getHeader(headers: readonly Pbbp2Header[], key: string): string | undefined {
  for (let i = headers.length - 1; i >= 0; i--) {
    if (headers[i]!.key === key) return headers[i]!.value;
  }
  return undefined;
}

/** Build a `method = 0` control frame (e.g. `ping` / `pong`). */
export function buildControlFrame(opts: {
  service: number;
  type: string;
  seqId?: bigint;
  logId?: bigint;
  payload?: Uint8Array;
  extraHeaders?: readonly Pbbp2Header[];
}): Pbbp2Frame {
  return {
    seqId: opts.seqId ?? 0n,
    logId: opts.logId ?? 0n,
    service: opts.service,
    method: PBBP2_METHOD_CONTROL,
    headers: [{ key: 'type', value: opts.type }, ...(opts.extraHeaders ?? [])],
    ...(opts.payload ? { payload: opts.payload } : {}),
  };
}

/** Build a `method = 1` ACK frame carrying `biz_rt` and `{ code, headers, data? }`. */
export function buildAckFrame(
  request: Pbbp2Frame,
  opts: {
    code?: number;
    bizRtMs: number;
    headers?: Record<string, string>;
    data?: Uint8Array | string | Record<string, unknown>;
  },
): Pbbp2Frame {
  const filteredHeaders = request.headers.filter((h) => h.key !== 'biz_rt');
  filteredHeaders.push({
    key: 'biz_rt',
    value: String(Math.max(0, Math.round(opts.bizRtMs))),
  });

  let encodedData: string | undefined;
  if (opts.data !== undefined) {
    if (opts.data instanceof Uint8Array) {
      encodedData = Buffer.from(opts.data).toString('base64');
    } else if (typeof opts.data === 'string') {
      encodedData = Buffer.from(opts.data, 'utf8').toString('base64');
    } else {
      encodedData = Buffer.from(JSON.stringify(opts.data), 'utf8').toString('base64');
    }
  }

  const ackBody: { code: number; headers: Record<string, string>; data?: string } = {
    code: opts.code ?? 200,
    headers: opts.headers ?? {},
    ...(encodedData !== undefined ? { data: encodedData } : {}),
  };

  return {
    seqId: request.seqId,
    logId: request.logId,
    service: request.service,
    method: request.method,
    headers: filteredHeaders,
    ...(request.payloadEncoding ? { payloadEncoding: request.payloadEncoding } : {}),
    ...(request.payloadType ? { payloadType: request.payloadType } : {}),
    ...(request.logIdNew ? { logIdNew: request.logIdNew } : {}),
    payload: textEncoder.encode(JSON.stringify(ackBody)),
  };
}
