/**
 * Zero-dependency binary wire codecs for MK-Net v2 (32-byte header) and ULDP (16-byte header).
 * 100% wire-compatible with include/mknet_proto.h, include/uldp.h, and Go server/internal/proto/.
 */

export const MKNET_MAGIC = 0x4d; // 'M'
export const MKNET_VERSION = 1;
export const MKNET_HDR_SIZE = 32;
export const MKNET_MAX_EXTRA = 224;
export const MKNET_MAX_FRAME_SIZE = MKNET_HDR_SIZE + MKNET_MAX_EXTRA;

export const MSG_SAMPLE = 1;
export const MSG_TIME_SYNC_REQ = 2;
export const MSG_TIME_SYNC_RESP = 3;
export const MSG_CMD = 4;
export const MSG_ACK = 5;
export const MSG_PEER_FRAME = 6;
export const MSG_PEER_GOSSIP = 7;
export const MSG_CLUSTER_LIST = 8;

export const FLAG_REPLAY = 0x01;
export const FLAG_ACK_REQ = 0x02;
export const FLAG_TRIGGERED = 0x04;

export const ULDP_VERSION = 1;
export const ULDP_HEADER_SIZE = 16;
export const ULDP_PKT_DATA = 0;
export const ULDP_PKT_ACK = 1;
export const ULDP_PKT_SYN = 2;
export const ULDP_PKT_SYN_ACK = 3;
export const ULDP_PKT_FIN = 4;
export const ULDP_PKT_PING = 5;
export const ULDP_PKT_PONG = 6;
export const ULDP_PKT_RST = 7;

export const ULDP_FLAG_ACK = 0x01;
export const ULDP_FLAG_FAST = 0x02;
export const ULDP_FLAG_MORE = 0x04;

// Precomputed 256-entry CRC-16-CCITT table (poly 0x1021, init 0xFFFF)
const crc16Table = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let b = 0; b < 8; b++) {
    crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  crc16Table[i] = crc;
}

function crc16Update(crc, buf, start, end) {
  for (let i = start; i < end; i++) {
    const idx = ((crc >> 8) ^ buf[i]) & 0xff;
    crc = ((crc << 8) ^ crc16Table[idx]) & 0xffff;
  }
  return crc;
}

export function crc16CCITT(buf) {
  return crc16Update(0xffff, buf, 0, buf.length);
}

export function decodeMKNet(buf) {
  if (!buf || buf.length < MKNET_HDR_SIZE) return null;
  if (buf[0] !== MKNET_MAGIC || (buf[1] >> 4) !== MKNET_VERSION) return null;
  const extraLen = buf[3];
  if (MKNET_HDR_SIZE + extraLen !== buf.length) return null;

  return {
    msgType: buf[1] & 0x0f,
    flags: buf[2],
    extraLen,
    stationID: buf.readUInt32BE(4),
    sessionID: buf.readUInt16BE(8),
    statusFlags: buf.readUInt16BE(10),
    seqNo: buf.readUInt32BE(12),
    espTsUs: buf.readUInt32BE(16),
    accelXUg: buf.readInt32BE(20),
    accelYUg: buf.readInt32BE(24),
    accelZUg: buf.readInt32BE(28),
    extra: extraLen > 0 ? buf.subarray(MKNET_HDR_SIZE) : null,
  };
}

/** Decode 1 or more concatenated MK-Net v2 frames in a single WebSocket binary message. */
export function decodeMKNetFrames(buf) {
  if (!buf || buf.length < MKNET_HDR_SIZE) return [];
  const frames = [];
  let offset = 0;
  while (offset + MKNET_HDR_SIZE <= buf.length) {
    if (buf[offset] !== MKNET_MAGIC || (buf[offset + 1] >> 4) !== MKNET_VERSION) return [];
    const extraLen = buf[offset + 3];
    const frameLen = MKNET_HDR_SIZE + extraLen;
    if (offset + frameLen > buf.length) return [];
    const raw = buf.subarray(offset, offset + frameLen);
    frames.push({
      raw,
      frame: {
        msgType: raw[1] & 0x0f,
        flags: raw[2],
        extraLen,
        stationID: raw.readUInt32BE(4),
        sessionID: raw.readUInt16BE(8),
        statusFlags: raw.readUInt16BE(10),
        seqNo: raw.readUInt32BE(12),
        espTsUs: raw.readUInt32BE(16),
        accelXUg: raw.readInt32BE(20),
        accelYUg: raw.readInt32BE(24),
        accelZUg: raw.readInt32BE(28),
        extra: extraLen > 0 ? raw.subarray(MKNET_HDR_SIZE) : null,
      },
    });
    offset += frameLen;
  }
  return offset === buf.length ? frames : [];
}

export function encodeMKNet(f) {
  const extra = f.extra ? Buffer.from(f.extra) : null;
  const extraLen = extra ? extra.length : 0;
  if (extraLen > MKNET_MAX_EXTRA) throw new RangeError('extra exceeds 224 bytes');

  const out = Buffer.allocUnsafe(MKNET_HDR_SIZE + extraLen);
  out[0] = MKNET_MAGIC;
  out[1] = (MKNET_VERSION << 4) | (f.msgType & 0x0f);
  out[2] = f.flags ?? 0;
  out[3] = extraLen;
  out.writeUInt32BE((f.stationID ?? 0) >>> 0, 4);
  out.writeUInt16BE((f.sessionID ?? 0) & 0xffff, 8);
  out.writeUInt16BE((f.statusFlags ?? 0) & 0xffff, 10);
  out.writeUInt32BE((f.seqNo ?? 0) >>> 0, 12);
  out.writeUInt32BE((f.espTsUs ?? 0) >>> 0, 16);
  out.writeInt32BE((f.accelXUg ?? 0) | 0, 20);
  out.writeInt32BE((f.accelYUg ?? 0) | 0, 24);
  out.writeInt32BE((f.accelZUg ?? 0) | 0, 28);
  if (extraLen > 0) extra.copy(out, MKNET_HDR_SIZE);
  return out;
}

export function encodeAck(msgType, stationID, sessionID, ackedSeq, echoEspTsUs, serverUTCUs) {
  const utcBig = BigInt(serverUTCUs);
  const hi = Number((utcBig >> 32n) & 0xffffffffn) | 0;
  const lo = Number(utcBig & 0xffffffffn) | 0;
  return encodeMKNet({
    msgType,
    flags: 0,
    stationID,
    sessionID,
    seqNo: ackedSeq,
    espTsUs: echoEspTsUs,
    accelXUg: hi,
    accelYUg: lo,
    accelZUg: 0,
  });
}

export function encodeControlBlob(msgType, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.allocUnsafe(4 + body.length);
  out[0] = MKNET_MAGIC;
  out[1] = (MKNET_VERSION << 4) | (msgType & 0x0f);
  out.writeUInt16BE(body.length, 2);
  body.copy(out, 4);
  return out;
}

export function decodeControlBlob(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] !== MKNET_MAGIC || (buf[1] >> 4) !== MKNET_VERSION) return null;
  const plen = buf.readUInt16BE(2);
  if (4 + plen !== buf.length) return null;
  return {
    msgType: buf[1] & 0x0f,
    payload: buf.subarray(4),
  };
}

export function encodePeerFrame(ttl, rawSample) {
  const out = Buffer.allocUnsafe(6 + rawSample.length);
  out[0] = MKNET_MAGIC;
  out[1] = (MKNET_VERSION << 4) | (MSG_PEER_FRAME & 0x0f);
  out[2] = ttl & 0xff;
  out[3] = 0;
  out.writeUInt16BE(rawSample.length, 4);
  rawSample.copy(out, 6);
  return out;
}

export function decodePeerFrame(buf) {
  if (!buf || buf.length < 6) return null;
  if (buf[0] !== MKNET_MAGIC || (buf[1] >> 4) !== MKNET_VERSION) return null;
  if ((buf[1] & 0x0f) !== MSG_PEER_FRAME) return null;
  const plen = buf.readUInt16BE(4);
  if (6 + plen !== buf.length) return null;
  return {
    ttl: buf[2],
    rawSample: buf.subarray(6),
  };
}

export function decodeULDP(buf) {
  if (!buf || buf.length < ULDP_HEADER_SIZE) return null;
  const b0 = buf[0];
  const version = (b0 >> 6) & 0x03;
  if (version !== ULDP_VERSION) return null;
  const payloadLen = buf.readUInt16BE(12);
  if (ULDP_HEADER_SIZE + payloadLen !== buf.length) return null;
  const wireCRC = buf.readUInt16BE(14);
  let calcCRC = crc16Update(0xffff, buf, 0, 14);
  if (payloadLen > 0) calcCRC = crc16Update(calcCRC, buf, ULDP_HEADER_SIZE, buf.length);
  if (wireCRC !== calcCRC) return null;

  return {
    header: {
      version,
      type: (b0 >> 3) & 0x07,
      flags: b0 & 0x07,
      rwnd: buf[1],
      sessionID: buf.readUInt16BE(2),
      seq: buf.readUInt16BE(4),
      ack: buf.readUInt16BE(6),
      sackMask: buf.readUInt32BE(8),
      payloadLen,
      crc16: wireCRC,
    },
    payload: buf.subarray(ULDP_HEADER_SIZE),
  };
}

export function encodeULDP(h, payload = null) {
  const plen = payload ? payload.length : 0;
  const out = Buffer.allocUnsafe(ULDP_HEADER_SIZE + plen);
  out[0] = ((ULDP_VERSION & 0x03) << 6) | ((h.type & 0x07) << 3) | (h.flags & 0x07);
  out[1] = (h.rwnd ?? 0) & 0xff;
  out.writeUInt16BE((h.sessionID ?? 0) & 0xffff, 2);
  out.writeUInt16BE((h.seq ?? 0) & 0xffff, 4);
  out.writeUInt16BE((h.ack ?? 0) & 0xffff, 6);
  out.writeUInt32BE((h.sackMask ?? 0) >>> 0, 8);
  out.writeUInt16BE(plen, 12);
  if (plen > 0) payload.copy(out, ULDP_HEADER_SIZE);
  let crc = crc16Update(0xffff, out, 0, 14);
  if (plen > 0) crc = crc16Update(crc, out, ULDP_HEADER_SIZE, out.length);
  out.writeUInt16BE(crc, 14);
  return out;
}
