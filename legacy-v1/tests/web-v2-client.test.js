import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MSG_SAMPLE,
  buildMetadataMap,
  decodeMknetBinaryFrame,
  normalizeV2Stations,
  normalizeV2Waveform,
  ClientIntensityTracker,
} from '../web/v2-client.js';

function makeFrame({ stationId = 0x4f20fa87, sessionId = 1, seqNo = 1, espTsUs = 1000, ax = 0, ay = 0, az = 1000000 } = {}) {
  const buf = new ArrayBuffer(32);
  const view = new DataView(buf);
  view.setUint8(0, 0x4d);
  view.setUint8(1, (1 << 4) | MSG_SAMPLE);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  view.setUint32(4, stationId, false);
  view.setUint16(8, sessionId, false);
  view.setUint16(10, 1, false);
  view.setUint32(12, seqNo, false);
  view.setUint32(16, espTsUs, false);
  view.setInt32(20, ax, false);
  view.setInt32(24, ay, false);
  view.setInt32(28, az, false);
  return buf;
}

test('Web v2 client decodes 32-byte binary frame into gal', () => {
  const buf = makeFrame({ ax: -100000, ay: 50000, az: 1000000, seqNo: 42 });
  const frame = decodeMknetBinaryFrame(buf);
  assert.ok(frame);
  assert.equal(frame.stationHex, '0x4F20FA87');
  assert.equal(frame.seqNo, 42);
  assert.ok(Math.abs(frame.accelGal[2] - 980.665) < 0.001);
  assert.ok(Math.abs(frame.accelGal[0] + 98.0665) < 0.001);
});

test('Web v2 client merges /v1/stations snapshots with stations-metadata.json and unknown stations', () => {
  const metaMap = buildMetadataMap({
    stations: [
      {
        station_id: '0x4F20FA87',
        station_id_dec: 1327561351,
        name: '東京高専電子科フロア',
        latitude: 35.6393414,
        longitude: 139.2980431,
        sensor_model: 'LSM6DSV16XTR',
        sample_rate_hz: 120,
      },
    ],
  });
  const list = normalizeV2Stations(
    [
      { station_id: 1327561351, station_hex: '0x4F20FA87', accepted_samples: 500, last_seen_ms_ago: 50 },
      { station_id: 0x4d4b0002, station_hex: '0x4D4B0002', accepted_samples: 100, last_seen_ms_ago: 200 },
    ],
    metaMap,
  );
  assert.equal(list.length, 2);
  const known = list.find((s) => s.id === '0x4F20FA87');
  const unknown = list.find((s) => s.id === '0x4D4B0002');
  assert.equal(known.name, '東京高専電子科フロア');
  assert.equal(known.status.online, true);
  assert.equal(known.latitude, 35.6393414);
  assert.equal(unknown.name, 'MK-Net 0x4D4B0002');
  assert.equal(unknown.latitude, null);
  assert.equal(unknown.status.online, true);
});

test('Web v2 client normalizes /v1/waveform and computes client-side JMA intensity', () => {
  const wf = normalizeV2Waveform({
    station_id: 1327561351,
    unit: 'micro_g',
    samples: Array.from({ length: 720 }, (_, i) => ({
      ServerUTCUs: (1700000000000 + Math.round((i * 1000) / 120)) * 1000,
      AccelXUg: Math.round(Math.sin((2 * Math.PI * 1.0 * i) / 120) * 100000),
      AccelYUg: 0,
      AccelZUg: 1000000,
    })),
  });
  assert.equal(wf.length, 720);
  const tracker = new ClientIntensityTracker();
  tracker.seedFromWaveform('0x4F20FA87', wf, 120, 2);
  const summary = tracker.summary('0x4F20FA87', wf[wf.length - 1].t + 100);
  assert.ok(summary);
  assert.equal(summary.online, true);
  assert.ok(typeof summary.intensity === 'number' && summary.intensity > 2.0);
  assert.ok(summary.pgaGal > 90 && summary.pgaGal < 105, `expected ~98 gal gravity-removed PGA, got ${summary.pgaGal}`);
});
