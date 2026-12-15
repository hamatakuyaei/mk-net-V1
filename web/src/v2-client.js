import { calculateIntensity } from './intensity.js';

export const MKNET_MAGIC = 0x4d;
export const MKNET_VERSION = 1;
export const MKNET_HDR_SIZE = 32;
export const MSG_SAMPLE = 1;
export const UG_TO_GAL = 9.80665e-4;

export function formatStationHex(stationId) {
  return '0x' + (Number(stationId) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

/**
 * Decode a single 32+N byte Big-Endian MK-Net v2 MSG_SAMPLE binary frame.
 * Works with ArrayBuffer, Uint8Array, or Node Buffer.
 */
export function decodeMknetBinaryFrame(input) {
  let bytes;
  if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength < MKNET_HDR_SIZE) return null;
  if (bytes[0] !== MKNET_MAGIC || (bytes[1] >> 4) !== MKNET_VERSION) return null;
  const msgType = bytes[1] & 0x0f;
  const extraLen = bytes[3];
  if (MKNET_HDR_SIZE + extraLen !== bytes.byteLength) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stationId = view.getUint32(4, false);
  const axUg = view.getInt32(20, false);
  const ayUg = view.getInt32(24, false);
  const azUg = view.getInt32(28, false);

  return {
    msgType,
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
 * Build a Map keyed by uppercase station_hex (e.g. "0x4F20FA87") from stations-metadata.json.
 */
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

/**
 * Convert MK-Net v2 GET /v1/stations snapshot array + optional metadata catalog
 * into the UI station list format.
 */
export function normalizeV2Stations(snapshots, metadataMap = new Map(), tracker = null, now = Date.now()) {
  const byHex = new Map();

  // Include catalog stations first so registered stations still show as offline if disconnected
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

/**
 * Convert MK-Net v2 GET /v1/waveform response into [{ seq, t: epochMs, p: [xGal, yGal, zGal] }].
 * Reconstructs monotonic sub-batch timestamps when multiple samples share the same ServerUTCUs.
 */
export function normalizeV2Waveform(wfJson, sampleRate = 120) {
  const samples = Array.isArray(wfJson?.samples) ? wfJson.samples : [];
  const dtMs = 1000 / (sampleRate > 0 ? sampleRate : 120);
  const out = [];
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
    out.push({
      seq,
      esp,
      t,
      p: [
        (s.AccelXUg || 0) * UG_TO_GAL,
        (s.AccelYUg || 0) * UG_TO_GAL,
        (s.AccelZUg || 0) * UG_TO_GAL,
      ],
    });
  }
  return out;
}

/**
 * Client-side rolling 60-second JMA seismic intensity & gravity-removed PGA tracker
 * fed by MK-Net v2 /v1/waveform history and live /v1/mknet?role=subscriber binary frames.
 */
export class ClientIntensityTracker {
  constructor() {
    this.states = new Map();
  }

  _getState(stationHex, sampleRate = 120, rangeG = 2) {
    let st = this.states.get(stationHex);
    if (!st) {
      st = {
        sampleRate,
        rangeG,
        samples: [],
        lastSampleAt: 0,
        lastCalculatedAt: 0,
        result: null,
        pgaGal: null,
        clipped: false,
      };
      this.states.set(stationHex, st);
    } else {
      st.sampleRate = sampleRate || st.sampleRate;
      st.rangeG = rangeG || st.rangeG;
    }
    return st;
  }

  seedFromWaveform(stationHex, points, sampleRate = 120, rangeG = 2) {
    if (!Array.isArray(points) || points.length === 0) return;
    const st = this._getState(stationHex, sampleRate, rangeG);
    const maxLen = Math.round(st.sampleRate * 60);
    st.samples = points.slice(-maxLen).map((pt) => pt.p);
    st.lastSampleAt = points[points.length - 1].t;
    this._recompute(st, Date.now(), true);
  }

  pushSample(stationHex, accelGal, timestampMs = Date.now(), sampleRate = 120, rangeG = 2) {
    const st = this._getState(stationHex, sampleRate, rangeG);
    const maxLen = Math.round(st.sampleRate * 60);
    st.samples.push(accelGal);
    if (st.samples.length > maxLen) {
      st.samples.splice(0, st.samples.length - maxLen);
    }
    st.lastSampleAt = timestampMs;
    const clipLimit = st.rangeG * 980.665 * 0.98;
    if (accelGal.some((v) => Math.abs(v) >= clipLimit)) st.clipped = true;

    if (timestampMs - st.lastCalculatedAt >= 1000) {
      this._recompute(st, timestampMs, false);
    }
  }

  _recompute(st, now, force) {
    if (!force && now - st.lastCalculatedAt < 900) return;
    const n = st.samples.length;
    if (n === 0) return;
    const means = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      means[0] += st.samples[i][0];
      means[1] += st.samples[i][1];
      means[2] += st.samples[i][2];
    }
    means[0] /= n;
    means[1] /= n;
    means[2] /= n;

    // Gravity-removed PGA over the most recent ~1 second
    const recentStart = Math.max(0, n - Math.round(st.sampleRate));
    let maxPga = 0;
    const clipLimit = st.rangeG * 980.665 * 0.98;
    let clipped = false;
    for (let i = recentStart; i < n; i++) {
      const p = st.samples[i];
      if (Math.abs(p[0]) >= clipLimit || Math.abs(p[1]) >= clipLimit || Math.abs(p[2]) >= clipLimit) {
        clipped = true;
      }
      const mag = Math.hypot(p[0] - means[0], p[1] - means[1], p[2] - means[2]);
      if (mag > maxPga) maxPga = mag;
    }
    st.pgaGal = maxPga;
    st.clipped = clipped;

    if (n >= st.sampleRate * 5) {
      try {
        st.result = calculateIntensity(st.samples, st.sampleRate);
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
    const windowSeconds = st.samples.length / st.sampleRate;
    return {
      online,
      intensity: st.result?.intensity ?? null,
      class: st.result?.class ?? null,
      pgaGal: st.pgaGal,
      ready: st.samples.length >= st.sampleRate * 60,
      clipped: st.clipped,
      windowSeconds,
      lastSampleAt: st.lastSampleAt,
    };
  }
}
