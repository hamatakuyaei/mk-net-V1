import { calculateIntensity } from './intensity.js';

export const MKNET_MAGIC = 0x4d;
export const MKNET_VERSION = 1;
export const MKNET_HDR_SIZE = 32;
export const MSG_SAMPLE = 1;
export const UG_TO_GAL = 9.80665e-4;

export function formatStationHex(stationId) {
  return '0x' + (Number(stationId) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function toUint8View(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * Decode a single 32+N byte Big-Endian MK-Net v2 binary frame.
 */
export function decodeMknetBinaryFrame(input) {
  const bytes = toUint8View(input);
  if (!bytes || bytes.byteLength < MKNET_HDR_SIZE) return null;
  if (bytes[0] !== MKNET_MAGIC || (bytes[1] >> 4) !== MKNET_VERSION) return null;
  const extraLen = bytes[3];
  if (MKNET_HDR_SIZE + extraLen !== bytes.byteLength) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stationId = view.getUint32(4, false);
  const axUg = view.getInt32(20, false);
  const ayUg = view.getInt32(24, false);
  const azUg = view.getInt32(28, false);

  return {
    msgType: bytes[1] & 0x0f,
    flags: bytes[2],
    extraLen,
    stationId,
    stationHex: formatStationHex(stationId),
    sessionId: view.getUint16(8, false),
    statusFlags: view.getUint16(10, false),
    seqNo: view.getUint32(12, false),
    espTsUs: view.getUint32(16, false),
    accelUg: [axUg, ayUg, azUg],
    accelGal: [axUg * UG_TO_GAL, ayUg * UG_TO_GAL, azUg * UG_TO_GAL],
  };
}

/**
 * Decode 1 or more concatenated MK-Net v2 binary frames from a single WS message
 * (supports both single 32-byte frames and ?coalesce=1 multi-frame chunks).
 */
export function decodeMknetBinaryFrames(input) {
  const bytes = toUint8View(input);
  if (!bytes || bytes.byteLength < MKNET_HDR_SIZE) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let offset = 0;

  while (offset + MKNET_HDR_SIZE <= bytes.byteLength) {
    if (bytes[offset] !== MKNET_MAGIC || (bytes[offset + 1] >> 4) !== MKNET_VERSION) return [];
    const extraLen = bytes[offset + 3];
    const frameLen = MKNET_HDR_SIZE + extraLen;
    if (offset + frameLen > bytes.byteLength) return [];

    const stationId = view.getUint32(offset + 4, false);
    const axUg = view.getInt32(offset + 20, false);
    const ayUg = view.getInt32(offset + 24, false);
    const azUg = view.getInt32(offset + 28, false);

    out.push({
      msgType: bytes[offset + 1] & 0x0f,
      flags: bytes[offset + 2],
      extraLen,
      stationId,
      stationHex: formatStationHex(stationId),
      sessionId: view.getUint16(offset + 8, false),
      statusFlags: view.getUint16(offset + 10, false),
      seqNo: view.getUint32(offset + 12, false),
      espTsUs: view.getUint32(offset + 16, false),
      accelUg: [axUg, ayUg, azUg],
      accelGal: [axUg * UG_TO_GAL, ayUg * UG_TO_GAL, azUg * UG_TO_GAL],
    });
    offset += frameLen;
  }
  return offset === bytes.byteLength ? out : [];
}

/**
 * Causal minimum-delay PLL clock anchor for live browser streams.
 * Guarantees strictly monotonic sample timestamps without ever drifting into the future.
 */
export class CausalClockAnchor {
  constructor() {
    this.reset();
  }

  reset() {
    this.sessionId = null;
    this.lastEspU32 = 0;
    this.unwrappedEspMs = 0;
    this.offsetMs = 0;
    this.lastT = 0;
    this.initialized = false;
  }

  seed(tMs, espU32 = null, sessionId = null) {
    this.sessionId = sessionId;
    this.lastT = tMs;
    if (espU32 != null) {
      this.lastEspU32 = espU32 >>> 0;
      this.unwrappedEspMs = this.lastEspU32 / 1000;
      this.offsetMs = tMs - this.unwrappedEspMs;
      this.initialized = true;
    } else {
      this.initialized = false;
    }
  }

  nextTimestamp(sessionId, espTsUs, nowMs, fallbackDtMs = 1000 / 120, batchRemainMs = 0) {
    const espU32 = espTsUs >>> 0;
    const effectiveNowMs = nowMs - (batchRemainMs > 0 && batchRemainMs < 60_000 ? batchRemainMs : 0);
    if (!this.initialized || (this.sessionId !== null && this.sessionId !== sessionId)) {
      this.sessionId = sessionId;
      this.lastEspU32 = espU32;
      this.unwrappedEspMs = espU32 / 1000;
      this.offsetMs = effectiveNowMs - this.unwrappedEspMs;
      const t = this.lastT > 0 ? Math.max(this.lastT + 0.001, effectiveNowMs) : effectiveNowMs;
      this.lastT = t;
      this.initialized = true;
      return t;
    }

    this.sessionId = sessionId;
    const dEspMs = ((espU32 - this.lastEspU32) >>> 0) / 1000;
    this.lastEspU32 = espU32;

    if (dEspMs > 0 && dEspMs < 300_000) {
      this.unwrappedEspMs += dEspMs;
      const observedOffset = effectiveNowMs - this.unwrappedEspMs;
      if (observedOffset < this.offsetMs) {
        this.offsetMs = observedOffset;
      } else if (observedOffset - this.offsetMs > 30_000) {
        this.offsetMs = observedOffset;
      } else {
        this.offsetMs += Math.min(0.002, observedOffset - this.offsetMs);
      }
      const candidate = this.unwrappedEspMs + this.offsetMs;
      const t = candidate > this.lastT ? candidate : this.lastT + 0.001;
      this.lastT = t;
      return t;
    }

    this.unwrappedEspMs = espU32 / 1000;
    this.offsetMs = effectiveNowMs - this.unwrappedEspMs;
    const t = Math.max(this.lastT + fallbackDtMs, effectiveNowMs);
    this.lastT = t;
    return t;
  }
}

export function buildMetadataMap(catalog) {
  const map = new Map();
  const list = Array.isArray(catalog?.stations) ? catalog.stations : Array.isArray(catalog) ? catalog : [];
  for (const entry of list) {
    if (!entry) continue;
    const hex = entry.station_id
      ? String(entry.station_id).toUpperCase().replace(/^0X/, '0x')
      : Number.isFinite(entry.station_id_dec)
        ? formatStationHex(entry.station_id_dec)
        : null;
    if (hex) map.set(hex, entry);
  }
  return map;
}

export function normalizeV2Stations(snapshots, metadataMap = new Map(), tracker = null, now = Date.now()) {
  const byHex = new Map();

  for (const [hex, meta] of metadataMap) {
    byHex.set(hex, {
      id: hex,
      stationId: meta.station_id_dec ?? Number.parseInt(hex.slice(2), 16),
      name: meta.name || `MK-Net ${hex}`,
      locationLabel: meta.locationLabel || meta.region || '',
      latitude: typeof meta.latitude === 'number' ? meta.latitude : null,
      longitude: typeof meta.longitude === 'number' ? meta.longitude : null,
      sampleRate: meta.sample_rate_hz || meta.sampleRate || 120,
      groundAmplification: meta.groundAmplification ?? null,
      groundAmplificationSource: meta.groundAmplificationSource || '',
      notes: meta.notes || '',
      demo: meta.demo === true,
      installation: meta.install_env || meta.installation || '未登録',
      sensor: {
        model: meta.sensor_model || meta.sensor?.model || 'MK-Net v2',
        rangeG: meta.range_g ?? meta.sensor?.rangeG ?? 2,
        resolutionBits: meta.resolution_bits ?? meta.sensor?.resolutionBits ?? 16,
        noiseDensityUgSqrtHz: meta.sensor?.noiseDensityUgSqrtHz ?? null,
        accuracyMg: meta.sensor?.accuracyMg ?? null,
        specificationNote: meta.sensor?.specificationNote || '',
      },
      status: {
        online: false,
        intensity: null,
        class: null,
        pgaGal: null,
        ready: false,
        clipped: false,
        windowSeconds: 0,
        lastSampleAt: 0,
      },
    });
  }

  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    const hex = snap.station_hex
      ? String(snap.station_hex).toUpperCase().replace(/^0X/, '0x')
      : formatStationHex(snap.station_id);
    const meta = metadataMap.get(hex);
    const lastSeenAgo = Number.isFinite(snap.last_seen_ms_ago) ? snap.last_seen_ms_ago : 999999;
    const online = lastSeenAgo < 10000;
    const lastSampleAt = now - Math.max(0, lastSeenAgo);
    const computed = tracker ? tracker.summary(hex, now) : null;

    const existing = byHex.get(hex) || {
      id: hex,
      stationId: snap.station_id >>> 0,
      name: meta?.name || `MK-Net ${hex}`,
      locationLabel: meta?.locationLabel || meta?.region || '',
      latitude: typeof meta?.latitude === 'number' ? meta.latitude : null,
      longitude: typeof meta?.longitude === 'number' ? meta.longitude : null,
      sampleRate: meta?.sample_rate_hz || meta?.sampleRate || 120,
      groundAmplification: meta?.groundAmplification ?? null,
      groundAmplificationSource: meta?.groundAmplificationSource || '',
      notes: meta?.notes || '',
      demo: false,
      installation: meta?.install_env || meta?.installation || '未登録',
      sensor: {
        model: meta?.sensor_model || meta?.sensor?.model || 'MK-Net v2',
        rangeG: meta?.range_g ?? meta?.sensor?.rangeG ?? 2,
        resolutionBits: meta?.resolution_bits ?? meta?.sensor?.resolutionBits ?? 16,
        noiseDensityUgSqrtHz: meta?.sensor?.noiseDensityUgSqrtHz ?? null,
        accuracyMg: meta?.sensor?.accuracyMg ?? null,
        specificationNote: meta?.sensor?.specificationNote || '',
      },
    };

    existing.status = {
      online: online || Boolean(computed?.online),
      intensity: computed?.intensity ?? null,
      class: computed?.class ?? null,
      pgaGal: computed?.pgaGal ?? null,
      ready: Boolean(computed?.ready),
      clipped: Boolean(computed?.clipped),
      windowSeconds: computed?.windowSeconds ?? 0,
      lastSampleAt: Math.max(lastSampleAt, computed?.lastSampleAt || 0),
      acceptedSamples: snap.accepted_samples ?? 0,
      transport: snap.transport || 'wss',
    };
    byHex.set(hex, existing);
  }

  return [...byHex.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function normalizeV2Waveform(wfJson, sampleRate = 120) {
  const samples = Array.isArray(wfJson?.samples) ? wfJson.samples : [];
  const dtMs = 1000 / (sampleRate > 0 ? sampleRate : 120);
  const out = new Array(samples.length);
  let prevSeq = null;
  let prevEsp = null;
  let prevT = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const seq = typeof s.SeqNo === 'number' ? s.SeqNo >>> 0 : null;
    const esp = typeof s.EspTsUs === 'number' ? s.EspTsUs >>> 0 : null;
    const rawT = (s.ServerUTCUs || 0) / 1000;
    let t = rawT;
    if (prevSeq !== null && seq !== null && ((seq - prevSeq) >>> 0) === 1) {
      const step =
        prevEsp !== null && esp !== null && ((esp - prevEsp) >>> 0) > 0 && ((esp - prevEsp) >>> 0) < 1_000_000
          ? ((esp - prevEsp) >>> 0) / 1000
          : dtMs;
      t = prevT + step;
    } else if (i > 0 && t <= prevT) {
      t = prevT + dtMs;
    }
    prevSeq = seq;
    prevEsp = esp;
    prevT = t;
    out[i] = {
      seq,
      esp,
      t,
      p: [
        (s.AccelXUg || 0) * UG_TO_GAL,
        (s.AccelYUg || 0) * UG_TO_GAL,
        (s.AccelZUg || 0) * UG_TO_GAL,
      ],
    };
  }
  return out;
}

/**
 * Zero-GC O(1) Float32Array ring-buffered JMA seismic intensity & gravity-removed PGA tracker.
 */
export class ClientIntensityTracker {
  constructor() {
    this.states = new Map();
  }

  _getState(stationHex, sampleRate = 120, rangeG = 2) {
    const rate = sampleRate > 0 ? sampleRate : 120;
    const cap = Math.round(rate * 60);
    let st = this.states.get(stationHex);
    if (!st || st.cap !== cap) {
      st = {
        sampleRate: rate,
        rangeG: rangeG || 2,
        cap,
        x: new Float32Array(cap),
        y: new Float32Array(cap),
        z: new Float32Array(cap),
        head: 0,
        count: 0,
        sumX: 0,
        sumY: 0,
        sumZ: 0,
        lastSampleAt: 0,
        lastCalculatedAt: 0,
        result: null,
        pgaGal: null,
        clipped: false,
      };
      this.states.set(stationHex, st);
    } else {
      st.rangeG = rangeG || st.rangeG;
    }
    return st;
  }

  _append(st, ax, ay, az) {
    if (st.count === st.cap) {
      st.sumX -= st.x[st.head];
      st.sumY -= st.y[st.head];
      st.sumZ -= st.z[st.head];
    } else {
      st.count++;
    }
    st.x[st.head] = ax;
    st.y[st.head] = ay;
    st.z[st.head] = az;
    st.sumX += ax;
    st.sumY += ay;
    st.sumZ += az;
    st.head = (st.head + 1) % st.cap;
  }

  seedFromWaveform(stationHex, points, sampleRate = 120, rangeG = 2) {
    if (!Array.isArray(points) || points.length === 0) return;
    const st = this._getState(stationHex, sampleRate, rangeG);
    st.head = 0;
    st.count = 0;
    st.sumX = 0;
    st.sumY = 0;
    st.sumZ = 0;
    const start = Math.max(0, points.length - st.cap);
    for (let i = start; i < points.length; i++) {
      const p = points[i].p;
      this._append(st, p[0], p[1], p[2]);
    }
    st.lastSampleAt = points[points.length - 1].t;
    this._recompute(st, Date.now(), true);
  }

  pushSample(stationHex, accelGal, timestampMs = Date.now(), sampleRate = 120, rangeG = 2) {
    const st = this._getState(stationHex, sampleRate, rangeG);
    this._append(st, accelGal[0], accelGal[1], accelGal[2]);
    st.lastSampleAt = timestampMs;
    const clipLimit = st.rangeG * 980.665 * 0.98;
    if (
      Math.abs(accelGal[0]) >= clipLimit ||
      Math.abs(accelGal[1]) >= clipLimit ||
      Math.abs(accelGal[2]) >= clipLimit
    ) {
      st.clipped = true;
    }
    if (timestampMs - st.lastCalculatedAt >= 1000) {
      this._recompute(st, timestampMs, false);
    }
  }

  _recompute(st, now, force) {
    if (!force && now - st.lastCalculatedAt < 900) return;
    const n = st.count;
    if (n === 0) return;

    const mx = st.sumX / n;
    const my = st.sumY / n;
    const mz = st.sumZ / n;

    const recentN = Math.min(n, Math.round(st.sampleRate));
    let maxPga = 0;
    const clipLimit = st.rangeG * 980.665 * 0.98;
    let clipped = false;
    for (let k = 1; k <= recentN; k++) {
      const idx = (st.head - k + st.cap) % st.cap;
      const vx = st.x[idx];
      const vy = st.y[idx];
      const vz = st.z[idx];
      if (Math.abs(vx) >= clipLimit || Math.abs(vy) >= clipLimit || Math.abs(vz) >= clipLimit) {
        clipped = true;
      }
      const mag = Math.hypot(vx - mx, vy - my, vz - mz);
      if (mag > maxPga) maxPga = mag;
    }
    st.pgaGal = maxPga;
    st.clipped = clipped;

    if (n >= st.sampleRate * 5) {
      const ordered = new Array(n);
      const start = (st.head - n + st.cap) % st.cap;
      for (let i = 0; i < n; i++) {
        const idx = (start + i) % st.cap;
        ordered[i] = [st.x[idx], st.y[idx], st.z[idx]];
      }
      try {
        st.result = calculateIntensity(ordered, st.sampleRate);
      } catch {
        // insufficient samples
      }
    }
    st.lastCalculatedAt = now;
  }

  summary(stationHex, now = Date.now()) {
    const st = this.states.get(stationHex);
    if (!st) return null;
    const online = now - st.lastSampleAt < 10000;
    const windowSeconds = st.count / st.sampleRate;
    return {
      online,
      intensity: st.result?.intensity ?? null,
      class: st.result?.class ?? null,
      pgaGal: st.pgaGal,
      ready: st.count >= st.cap,
      clipped: st.clipped,
      windowSeconds,
      lastSampleAt: st.lastSampleAt,
    };
  }
}
