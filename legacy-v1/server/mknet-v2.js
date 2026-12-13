import { equalSecret, hash } from '../shared/security.js';

export const MKNET_MAGIC = 0x4d;
export const MKNET_VERSION = 1;
export const MKNET_HDR_SIZE = 32;
export const MKNET_MAX_EXTRA = 224;
export const MKNET_MAX_FRAME_SIZE = MKNET_HDR_SIZE + MKNET_MAX_EXTRA;

export const MKNET_MSG = Object.freeze({
  SAMPLE: 1,
  TIME_SYNC_REQ: 2,
  TIME_SYNC_RESP: 3,
  CMD: 4,
  ACK: 5,
  PEER_FRAME: 6,
  PEER_GOSSIP: 7,
  CLUSTER_LIST: 8,
});

export const MKNET_FLAG = Object.freeze({
  NONE: 0x00,
  REPLAY: 0x01,
  ACK_REQ: 0x02,
  TRIGGERED: 0x04,
});

const SHINDO_MAGIC_0 = 0x53; // 'S'
const SHINDO_MAGIC_1 = 0x48; // 'H'
const SHINDO_CLASS_TO_CODE = new Map([
  ['0', 0],
  ['1', 1],
  ['2', 2],
  ['3', 3],
  ['4', 4],
  ['5弱', 5],
  ['5強', 6],
  ['6弱', 7],
  ['6強', 8],
  ['7', 9],
]);

const MASK_64 = (1n << 64n) - 1n;
const UG_TO_GAL = 0.000980665; // 1,000,000 ug = 1 G = 980.665 Gal

export function encodeMknetFrame(frame, extra = null) {
  const extraBuf = extra ? Buffer.from(extra) : null;
  const extraLen = extraBuf ? extraBuf.length : 0;
  if (extraLen > MKNET_MAX_EXTRA) throw new RangeError('extra_len exceeds 224 bytes');
  const buf = Buffer.allocUnsafe(MKNET_HDR_SIZE + extraLen);
  buf[0] = MKNET_MAGIC;
  buf[1] = ((MKNET_VERSION & 0x0f) << 4) | (frame.msgType & 0x0f);
  buf[2] = (frame.flags ?? 0) & 0xff;
  buf[3] = extraLen;
  buf.writeUInt32BE((frame.stationId ?? 0) >>> 0, 4);
  buf.writeUInt16BE((frame.sessionId ?? 0) & 0xffff, 8);
  buf.writeUInt16BE((frame.statusFlags ?? 0) & 0xffff, 10);
  buf.writeUInt32BE((frame.seqNo ?? 0) >>> 0, 12);
  buf.writeUInt32BE((frame.espTsUs ?? 0) >>> 0, 16);
  buf.writeInt32BE((frame.accelUg?.[0] ?? 0) | 0, 20);
  buf.writeInt32BE((frame.accelUg?.[1] ?? 0) | 0, 24);
  buf.writeInt32BE((frame.accelUg?.[2] ?? 0) | 0, 28);
  if (extraLen > 0) extraBuf.copy(buf, MKNET_HDR_SIZE);
  return buf;
}

export function decodeMknetFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < MKNET_HDR_SIZE) return null;
  if (buf[0] !== MKNET_MAGIC || ((buf[1] >> 4) & 0x0f) !== MKNET_VERSION) return null;
  const extraLen = buf[3];
  if (MKNET_HDR_SIZE + extraLen !== buf.length) return null;
  return {
    msgType: buf[1] & 0x0f,
    flags: buf[2],
    extraLen,
    stationId: buf.readUInt32BE(4),
    sessionId: buf.readUInt16BE(8),
    statusFlags: buf.readUInt16BE(10),
    seqNo: buf.readUInt32BE(12),
    espTsUs: buf.readUInt32BE(16),
    accelUg: [buf.readInt32BE(20), buf.readInt32BE(24), buf.readInt32BE(28)],
    extra: extraLen > 0 ? buf.subarray(MKNET_HDR_SIZE) : null,
  };
}

/** Decode 1 or more concatenated MK-Net v2 binary frames from a single WS binary message. */
export function decodeMknetFrames(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const frames = [];
  let offset = 0;
  while (offset + MKNET_HDR_SIZE <= buf.length) {
    if (buf[offset] !== MKNET_MAGIC || ((buf[offset + 1] >> 4) & 0x0f) !== MKNET_VERSION) return [];
    const extraLen = buf[offset + 3];
    const frameLen = MKNET_HDR_SIZE + extraLen;
    if (offset + frameLen > buf.length) return [];
    const slice = buf.subarray(offset, offset + frameLen);
    frames.push({
      raw: slice,
      frame: {
        msgType: slice[1] & 0x0f,
        flags: slice[2],
        extraLen,
        stationId: slice.readUInt32BE(4),
        sessionId: slice.readUInt16BE(8),
        statusFlags: slice.readUInt16BE(10),
        seqNo: slice.readUInt32BE(12),
        espTsUs: slice.readUInt32BE(16),
        accelUg: [slice.readInt32BE(20), slice.readInt32BE(24), slice.readInt32BE(28)],
        extra: extraLen > 0 ? slice.subarray(MKNET_HDR_SIZE) : null,
      },
    });
    offset += frameLen;
  }
  return offset === buf.length ? frames : [];
}

export function encodeShindoExtra(status) {
  if (!status) return null;
  const extra = Buffer.alloc(10);
  extra[0] = SHINDO_MAGIC_0;
  extra[1] = SHINDO_MAGIC_1;
  const hasIntensity = typeof status.intensity === 'number' && Number.isFinite(status.intensity);
  let flags = 0;
  if (status.online) flags |= 0x01;
  if (status.ready) flags |= 0x02;
  if (status.clipped) flags |= 0x04;
  if (hasIntensity) flags |= 0x08;
  extra[2] = flags;
  extra[3] = SHINDO_CLASS_TO_CODE.has(status.class) ? SHINDO_CLASS_TO_CODE.get(status.class) : 0xff;
  const int100 = hasIntensity ? Math.max(-32767, Math.min(32767, Math.round(status.intensity * 100))) : -32768;
  extra.writeInt16BE(int100, 4);
  const pga = typeof status.pgaGal === 'number' && Number.isFinite(status.pgaGal)
    ? Math.max(0, Math.min(65535, Math.round(status.pgaGal * 100)))
    : 0;
  extra.writeUInt16BE(pga, 6);
  extra.writeUInt16BE(0, 8);
  return extra;
}

export function encodeMknetAck(msgType, stationId, sessionId, ackedSeqNo, echoEspTsUs, serverUtcUs, status = null) {
  const utc = BigInt(serverUtcUs);
  const hi = Number((utc >> 32n) & 0xffffffffn) | 0;
  const lo = Number(utc & 0xffffffffn) | 0;
  const extra = msgType === MKNET_MSG.ACK ? encodeShindoExtra(status) : null;
  return encodeMknetFrame(
    {
      msgType,
      flags: MKNET_FLAG.NONE,
      stationId,
      sessionId,
      statusFlags: 0,
      seqNo: ackedSeqNo,
      espTsUs: echoEspTsUs,
      accelUg: [hi, lo, 0],
    },
    extra,
  );
}

export function encodeClusterListFrame(urls) {
  const payload = Buffer.from(urls.join('\n'), 'utf8');
  if (payload.length > 0xffff) throw new RangeError('cluster list too large');
  const buf = Buffer.allocUnsafe(4 + payload.length);
  buf[0] = MKNET_MAGIC;
  buf[1] = ((MKNET_VERSION & 0x0f) << 4) | (MKNET_MSG.CLUSTER_LIST & 0x0f);
  buf.writeUInt16BE(payload.length, 2);
  payload.copy(buf, 4);
  return buf;
}

export function decodeClusterListFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 4 || buf[0] !== MKNET_MAGIC) return null;
  if (((buf[1] >> 4) & 0x0f) !== MKNET_VERSION || (buf[1] & 0x0f) !== MKNET_MSG.CLUSTER_LIST) return null;
  const len = buf.readUInt16BE(2);
  if (4 + len !== buf.length) return null;
  return buf.subarray(4).toString('utf8').split('\n').map(s => s.trim()).filter(Boolean);
}

export class SeqDeduplicator {
  constructor() {
    this.sessionId = 0;
    this.initialized = false;
    this.maxSeq = 0;
    this.mask = 0n;
  }

  /** Returns true if accepted (new sample), false if duplicate or too old. */
  accept(sessionId, seqNo) {
    if (!this.initialized || this.sessionId !== sessionId) {
      this.sessionId = sessionId;
      this.initialized = true;
      this.maxSeq = seqNo;
      this.mask = 1n;
      return true;
    }
    const diff = (seqNo - this.maxSeq) | 0;
    if (diff > 0) {
      this.mask = diff >= 64 ? 1n : (((this.mask << BigInt(diff)) & MASK_64) | 1n);
      this.maxSeq = seqNo;
      return true;
    }
    const age = -diff;
    if (age >= 64) return false;
    const bit = 1n << BigInt(age);
    if ((this.mask & bit) !== 0n) return false;
    this.mask |= bit;
    return true;
  }
}

function normalizeModel(model) {
  return model === 'LSM6DSV16XTR' ? 'LSM6DSV16X' : model;
}

function parseClusterUrls(env) {
  const out = [];
  const add = u => {
    const trimmed = String(u || '').trim();
    if ((trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  };
  if (env.CLUSTER_INGEST_URLS) {
    for (const part of String(env.CLUSTER_INGEST_URLS).split(',')) add(part);
  }
  if (env.MKNET_PUBLIC_WS_URL) add(env.MKNET_PUBLIC_WS_URL);
  if (env.REALTIME_BASE_URL) {
    try {
      const base = new URL(env.REALTIME_BASE_URL);
      const proto = base.protocol === 'https:' ? 'wss:' : 'ws:';
      add(`${proto}//${base.host}/v1/mknet`);
    } catch {
      // ignore invalid URL
    }
  }
  return out;
}

export class MknetV2Ingest {
  constructor(service, env = {}) {
    this.service = service;
    this.env = env;
    this.ackEvery = Math.max(1, Number(env.MKNET_ACK_EVERY || 12)); // 12 samples @ 120Hz = 100ms
    this.batchFraction = 2; // flush 0.5s batches (e.g. 60 samples @ 120Hz) for low-latency UI
    this.clusterUrls = parseClusterUrls(env);
    this.dedupers = new Map();
    this.assemblers = new Map();
    this.subscribers = new Set();
    this.stats = {
      accepted: 0,
      deduped: 0,
      batchesFlushed: 0,
      activeConnections: 0,
    };
  }

  healthyIngestUrls(stationNumericId = 0) {
    if (this.clusterUrls.length <= 1) return [...this.clusterUrls];
    const shift = Math.abs(Number(stationNumericId) || 0) % this.clusterUrls.length;
    return [...this.clusterUrls.slice(shift), ...this.clusterUrls.slice(0, shift)];
  }

  authorizeStation(req, url) {
    const stationId = (req.headers['x-mknet-station'] || url.searchParams.get('station') || '').trim();
    if (!stationId) return { ok: false, status: 400, error: 'station query or X-MKNet-Station header required' };
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const row = this.service.stationRow(stationId);
    if (!row || !equalSecret(hash(auth), row.token_hash)) {
      return { ok: false, status: 401, error: 'station authentication required' };
    }
    const station = JSON.parse(row.metadata);
    const declaredModel = String(req.headers['x-mknet-sensor'] || url.searchParams.get('sensor') || '').trim();
    if (declaredModel && normalizeModel(declaredModel) !== normalizeModel(station.sensor?.model)) {
      return { ok: false, status: 409, error: 'sensor model differs from registration' };
    }
    return { ok: true, stationId, station, row };
  }

  authorizeSubscriber(req) {
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!auth) return false;
    if (this.env.ADMIN_TOKEN && equalSecret(auth, this.env.ADMIN_TOKEN)) return true;
    if (this.env.ORIGIN_SECRET && equalSecret(auth, this.env.ORIGIN_SECRET)) return true;
    if (this.env.MKNET_PEER_TOKEN && equalSecret(auth, this.env.MKNET_PEER_TOKEN)) return true;
    return false;
  }

  attachSubscriber(ws) {
    this.subscribers.add(ws);
    ws.on('close', () => this.subscribers.delete(ws));
    ws.on('error', () => this.subscribers.delete(ws));
  }

  broadcastRawToSubscribers(raw) {
    if (this.subscribers.size === 0) return;
    for (const sub of this.subscribers) {
      if (sub.readyState !== 1) continue;
      if (sub.bufferedAmount > 256 * 1024) continue;
      sub.send(raw);
    }
  }

  getDeduper(stationId) {
    let d = this.dedupers.get(stationId);
    if (!d) {
      d = new SeqDeduplicator();
      this.dedupers.set(stationId, d);
    }
    return d;
  }

  getAssembler(stationId, station) {
    let a = this.assemblers.get(stationId);
    if (!a || a.sampleRate !== station.sampleRate) {
      a = {
        sampleRate: station.sampleRate,
        targetCount: Math.max(10, Math.round(station.sampleRate / this.batchFraction)),
        sessionId: null,
        lastSeqNo: null,
        startedAt: 0,
        nextAt: 0,
        samples: [],
        lastStatus: null,
      };
      this.assemblers.set(stationId, a);
    }
    return a;
  }

  flushAssembler(stationId, station, assembler) {
    if (assembler.samples.length === 0) return assembler.lastStatus;
    const batch = {
      startedAt: assembler.startedAt,
      sampleRate: station.sampleRate,
      unit: 'gal',
      sensorModel: station.sensor?.model,
      samples: assembler.samples,
    };
    assembler.samples = [];
    assembler.startedAt = assembler.nextAt;
    const status = this.service.ingestStreamBatch(stationId, batch);
    if (status) assembler.lastStatus = status;
    this.stats.batchesFlushed++;
    return assembler.lastStatus;
  }

  attachStation(ws, authInfo) {
    const { stationId, station } = authInfo;
    const deduper = this.getDeduper(stationId);
    const assembler = this.getAssembler(stationId, station);
    const dtMs = 1000 / station.sampleRate;
    const maxGal = (station.sensor?.rangeG || 2) * 980.665;
    let sinceAck = 0;
    let sentClusterList = false;

    this.stats.activeConnections++;

    const sendClusterList = (numericStationId = 0) => {
      const urls = this.healthyIngestUrls(numericStationId);
      if (urls.length > 0 && ws.readyState === 1) {
        ws.send(encodeClusterListFrame(urls));
      }
    };

    // Push Method B cluster list immediately on connect
    sendClusterList(0);

    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const decodedList = decodeMknetFrames(data);
      if (decodedList.length === 0) return;

      for (const { raw, frame } of decodedList) {
        if (frame.msgType === MKNET_MSG.TIME_SYNC_REQ) {
          const utcUs = BigInt(Date.now()) * 1000n;
          const resp = encodeMknetAck(
            MKNET_MSG.TIME_SYNC_RESP,
            frame.stationId,
            frame.sessionId,
            frame.seqNo,
            frame.espTsUs,
            utcUs,
          );
          if (ws.readyState === 1) ws.send(resp);
          continue;
        }

        if (frame.msgType !== MKNET_MSG.SAMPLE) continue;

        if (!sentClusterList && frame.stationId !== 0) {
          sentClusterList = true;
          if (this.clusterUrls.length > 1) sendClusterList(frame.stationId);
        }

        if (!deduper.accept(frame.sessionId, frame.seqNo)) {
          this.stats.deduped++;
          continue;
        }
        this.stats.accepted++;

        // Forward deduplicated binary frame to any downstream v2 subscribers
        this.broadcastRawToSubscribers(raw);

        // Convert int32 micro-g -> gal (clamp finite within sensor range)
        const gal = [
          Math.max(-maxGal, Math.min(maxGal, frame.accelUg[0] * UG_TO_GAL)),
          Math.max(-maxGal, Math.min(maxGal, frame.accelUg[1] * UG_TO_GAL)),
          Math.max(-maxGal, Math.min(maxGal, frame.accelUg[2] * UG_TO_GAL)),
        ];

        const nowMs = Date.now();
        const isContiguous =
          assembler.sessionId === frame.sessionId &&
          assembler.lastSeqNo !== null &&
          ((frame.seqNo - assembler.lastSeqNo) >>> 0) === 1;

        if (!isContiguous) {
          if (assembler.samples.length > 0) {
            this.flushAssembler(stationId, station, assembler);
          }
          assembler.sessionId = frame.sessionId;
          assembler.startedAt = nowMs;
          assembler.nextAt = nowMs;
        } else if (assembler.samples.length === 0) {
          // Keep strict contiguous clock while seqNo is uninterrupted; only re-anchor on extreme (>5s) clock jump.
          if (Math.abs(nowMs - assembler.nextAt) > 5000) {
            assembler.startedAt = nowMs;
            assembler.nextAt = nowMs;
          } else {
            assembler.startedAt = assembler.nextAt;
          }
        }

        assembler.samples.push(gal);
        assembler.lastSeqNo = frame.seqNo;
        assembler.nextAt += dtMs;

        if (assembler.samples.length >= assembler.targetCount) {
          this.flushAssembler(stationId, station, assembler);
        }

        sinceAck++;
        if (sinceAck >= this.ackEvery || (frame.flags & MKNET_FLAG.ACK_REQ) !== 0) {
          const utcUs = BigInt(Date.now()) * 1000n;
          const status = assembler.lastStatus || this.service.engine.summary(stationId);
          const ack = encodeMknetAck(
            MKNET_MSG.ACK,
            frame.stationId,
            frame.sessionId,
            frame.seqNo,
            frame.espTsUs,
            utcUs,
            status,
          );
          if (ws.readyState === 1) ws.send(ack);
          sinceAck = 0;
        }
      }
    });

    ws.on('close', () => {
      this.stats.activeConnections = Math.max(0, this.stats.activeConnections - 1);
      if (assembler.samples.length > 0) {
        this.flushAssembler(stationId, station, assembler);
      }
    });
  }
}
