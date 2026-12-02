import { describe, expect, test } from 'bun:test';
import {
  buildAckFrame,
  buildControlFrame,
  decodePbbp2Frame,
  encodePbbp2Frame,
  getHeader,
  headerMap,
  MAX_PBBP2_FRAME_BYTES,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  PBBP2_TYPE_EVENT,
  PBBP2_TYPE_PING,
  Pbbp2Error,
  type Pbbp2Frame,
} from './pbbp2';

describe('pbbp2 codec', () => {
  test('round-trips a full Frame with 64-bit BigInt IDs, headers, and binary payload', () => {
    const payload = new TextEncoder().encode(JSON.stringify({ hello: '飞书', n: 42 }));
    const frame: Pbbp2Frame = {
      seqId: (1n << 62n) + 123456789n,
      logId: 0xffffffffffffffffn,
      service: 33554678,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: 'type', value: PBBP2_TYPE_EVENT },
        { key: 'message_id', value: 'msg_001' },
        { key: 'sum', value: '1' },
        { key: 'seq', value: '0' },
        { key: 'trace_id', value: 'trace_abc' },
      ],
      payloadEncoding: 'utf-8',
      payloadType: 'json',
      payload,
      logIdNew: '20261202000000123456',
    };

    const encoded = encodePbbp2Frame(frame);
    const decoded = decodePbbp2Frame(encoded);

    expect(decoded.seqId).toBe(frame.seqId);
    expect(decoded.logId).toBe(frame.logId);
    expect(decoded.service).toBe(frame.service);
    expect(decoded.method).toBe(PBBP2_METHOD_DATA);
    expect(decoded.headers).toEqual(frame.headers);
    expect(decoded.payloadEncoding).toBe('utf-8');
    expect(decoded.payloadType).toBe('json');
    expect(decoded.logIdNew).toBe('20261202000000123456');
    expect(decoded.payload).toEqual(payload);
  });

  test('round-trips minimal zero-value control frame and negative int32 service', () => {
    const empty = decodePbbp2Frame(encodePbbp2Frame({
      seqId: 0n,
      logId: 0n,
      service: 0,
      method: PBBP2_METHOD_CONTROL,
      headers: [],
    }));
    expect(empty).toEqual({
      seqId: 0n,
      logId: 0n,
      service: 0,
      method: 0,
      headers: [],
    });

    const negative = decodePbbp2Frame(encodePbbp2Frame({
      seqId: 1n,
      logId: 2n,
      service: -42,
      method: -1,
      headers: [{ key: 'type', value: PBBP2_TYPE_PING }],
    }));
    expect(negative.service).toBe(-42);
    expect(negative.method).toBe(-1);
  });

  test('skips unknown protobuf wire fields safely (varint, fixed64, length-delimited, fixed32)', () => {
    const known = encodePbbp2Frame({
      seqId: 7n,
      logId: 9n,
      service: 100,
      method: 1,
      headers: [{ key: 'type', value: 'event' }],
      logIdNew: 'log_9',
    });

    // Append unknown fields:
    // field 15 varint (wire 0): tag = (15<<3)|0 = 0x78, val = 0x2a
    // field 16 fixed64 (wire 1): tag = (16<<3)|1 = 0x81 0x01, 8 bytes
    // field 17 bytes (wire 2): tag = (17<<3)|2 = 0x8a 0x01, len 3, "abc"
    // field 18 fixed32 (wire 5): tag = (18<<3)|5 = 0x95 0x01, 4 bytes
    const extra = Uint8Array.from([
      0x78, 0x2a,
      0x81, 0x01, 1, 2, 3, 4, 5, 6, 7, 8,
      0x8a, 0x01, 0x03, 0x61, 0x62, 0x63,
      0x95, 0x01, 9, 10, 11, 12,
    ]);
    const combined = new Uint8Array(known.byteLength + extra.byteLength);
    combined.set(known, 0);
    combined.set(extra, known.byteLength);

    const decoded = decodePbbp2Frame(combined);
    expect(decoded.seqId).toBe(7n);
    expect(decoded.logId).toBe(9n);
    expect(decoded.service).toBe(100);
    expect(decoded.logIdNew).toBe('log_9');
    expect(getHeader(decoded.headers, 'type')).toBe('event');
  });

  test('rejects truncated varints, overflowing varints, truncated payloads, invalid wire types, and oversized frames', () => {
    // Truncated varint: tag 0x08 followed by continuation byte 0x80 with no terminator
    expect(() => decodePbbp2Frame(Uint8Array.from([0x08, 0x80]))).toThrow(Pbbp2Error);

    // 10th varint byte > 0x01 (64-bit overflow)
    expect(() =>
      decodePbbp2Frame(Uint8Array.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02])),
    ).toThrow(Pbbp2Error);

    // Truncated length-delimited payload (field 8 declares 10 bytes, only 2 present)
    expect(() => decodePbbp2Frame(Uint8Array.from([0x42, 0x0a, 0x01, 0x02]))).toThrow(Pbbp2Error);

    // Deprecated/invalid wire type 3 (start group)
    expect(() => decodePbbp2Frame(Uint8Array.from([(12 << 3) | 3]))).toThrow(Pbbp2Error);

    // Oversized frame rejected on decode & encode
    expect(() => decodePbbp2Frame(new Uint8Array(64), 32)).toThrow(Pbbp2Error);
    expect(() =>
      encodePbbp2Frame(
        {
          seqId: 1n,
          logId: 1n,
          service: 1,
          method: 1,
          headers: [],
          payload: new Uint8Array(100),
        },
        64,
      ),
    ).toThrow(Pbbp2Error);
    expect(MAX_PBBP2_FRAME_BYTES).toBe(8 * 1024 * 1024);
  });

  test('headerMap, getHeader, buildControlFrame, and buildAckFrame helpers work correctly', () => {
    const ctrl = buildControlFrame({
      service: 12345,
      type: PBBP2_TYPE_PING,
      extraHeaders: [{ key: 'trace_id', value: 'tr_1' }],
    });
    expect(ctrl.method).toBe(PBBP2_METHOD_CONTROL);
    expect(ctrl.service).toBe(12345);
    expect(getHeader(ctrl.headers, 'type')).toBe('ping');
    expect(headerMap(ctrl.headers)).toEqual({ type: 'ping', trace_id: 'tr_1' });

    const req: Pbbp2Frame = {
      seqId: 55n,
      logId: 99n,
      service: 12345,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: 'type', value: 'card' },
        { key: 'message_id', value: 'm_1' },
        { key: 'biz_rt', value: 'stale' },
      ],
      logIdNew: 'log_55',
    };
    const ack = buildAckFrame(req, {
      code: 200,
      bizRtMs: 14.7,
      data: { toast: { type: 'success', content: 'Approved' } },
    });

    const roundTripped = decodePbbp2Frame(encodePbbp2Frame(ack));
    expect(roundTripped.seqId).toBe(55n);
    expect(roundTripped.logId).toBe(99n);
    expect(roundTripped.logIdNew).toBe('log_55');
    expect(roundTripped.headers.filter((h) => h.key === 'biz_rt')).toEqual([{ key: 'biz_rt', value: '15' }]);

    const ackBody = JSON.parse(new TextDecoder().decode(roundTripped.payload)) as {
      code: number;
      headers: Record<string, string>;
      data: string;
    };
    expect(ackBody.code).toBe(200);
    expect(ackBody.headers).toEqual({});
    expect(JSON.parse(Buffer.from(ackBody.data, 'base64').toString('utf8'))).toEqual({
      toast: { type: 'success', content: 'Approved' },
    });
  });
});
