import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import {
  MKNET_MSG,
  MKNET_FLAG,
  encodeMknetFrame,
  decodeMknetFrame,
  decodeMknetFrames,
  encodeClusterListFrame,
  decodeClusterListFrame,
  SeqDeduplicator,
} from '../server/mknet-v2.js';

const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123456789';

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

test('MK-Net v2 32-byte binary codec and cluster list round-trip', () => {
  const raw = encodeMknetFrame(
    {
      msgType: MKNET_MSG.SAMPLE,
      flags: MKNET_FLAG.REPLAY | MKNET_FLAG.ACK_REQ,
      stationId: 0x4d4b0001,
      sessionId: 0x1234,
      statusFlags: 0x0001,
      seqNo: 42,
      espTsUs: 12345678,
      accelUg: [-250000, 125000, 1000000],
    },
    Buffer.from([0xaa, 0xbb]),
  );
  assert.equal(raw.length, 34);
  const decoded = decodeMknetFrame(raw);
  assert.ok(decoded);
  assert.equal(decoded.msgType, MKNET_MSG.SAMPLE);
  assert.equal(decoded.flags, MKNET_FLAG.REPLAY | MKNET_FLAG.ACK_REQ);
  assert.equal(decoded.stationId, 0x4d4b0001);
  assert.equal(decoded.sessionId, 0x1234);
  assert.equal(decoded.seqNo, 42);
  assert.deepEqual(decoded.accelUg, [-250000, 125000, 1000000]);
  assert.deepEqual([...decoded.extra], [0xaa, 0xbb]);

  // Corrupted magic or length must fail cleanly
  const bad = Buffer.from(raw);
  bad[0] = 0x00;
  assert.equal(decodeMknetFrame(bad), null);
  assert.equal(decodeMknetFrame(raw.subarray(0, 20)), null);

  const urls = ['wss://node1.example.com/v1/mknet', 'wss://node2.example.com/v1/mknet'];
  const listRaw = encodeClusterListFrame(urls);
  assert.deepEqual(decodeClusterListFrame(listRaw), urls);

  // Coalesced multi-frame binary message (12 x 32 B = 384 B = 100 ms @ 120 Hz)
  const chunks = [];
  for (let i = 1; i <= 12; i++) {
    chunks.push(encodeMknetFrame({ msgType: MKNET_MSG.SAMPLE, stationId: 1, sessionId: 2, seqNo: i, accelUg: [i, -i, 1000000] }));
  }
  const coalesced = Buffer.concat(chunks);
  assert.equal(coalesced.length, 384);
  const decodedList = decodeMknetFrames(coalesced);
  assert.equal(decodedList.length, 12);
  assert.equal(decodedList[0].frame.seqNo, 1);
  assert.equal(decodedList[11].frame.seqNo, 12);
});

test('SeqDeduplicator enforces O(1) 64-bit replay dedup and session resets', () => {
  const d = new SeqDeduplicator();
  assert.equal(d.accept(1, 1), true);
  assert.equal(d.accept(1, 2), true);
  assert.equal(d.accept(1, 2), false); // duplicate
  assert.equal(d.accept(1, 5), true);  // skip 3, 4
  assert.equal(d.accept(1, 3), true);  // late replay accepted
  assert.equal(d.accept(1, 3), false); // second replay rejected
  assert.equal(d.accept(1, 70), true); // advance beyond 64 window
  assert.equal(d.accept(1, 4), false); // too old (>=64)
  assert.equal(d.accept(2, 1), true);  // new session resets window
});

test('MK-Net v2 WSS Binary ingest integrates with Engine, OLED ACK, Method B, UI /ws and subscribers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mknet-v2-test-'));
  const app = createApp({
    ADMIN_TOKEN,
    DATA_DIR: dir,
    DIRECT_PUBLIC: 'true',
    REALTIME_BASE_URL: 'https://node1.example.test',
    CLUSTER_INGEST_URLS: 'wss://node1.example.test/v1/mknet,wss://node2.example.test/v1/mknet',
    MKNET_ACK_EVERY: '10',
  });
  await app.ready;

  // Verify Cloudflare Tunnel keep-alive mismatch fix
  assert.equal(app.server.keepAliveTimeout, 95000);
  assert.equal(app.server.headersTimeout, 96000);

  const port = await listen(app.server);
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}`;

  try {
    // Register station mk-001 (120 Hz LSM6DSV16XTR)
    const regRes = await fetch(`${baseHttp}/api/v1/stations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'mk-001',
        name: 'Test Station',
        latitude: 35.64,
        longitude: 139.3,
        sampleRate: 120,
        sensor: { model: 'LSM6DSV16XTR', rangeG: 2, resolutionBits: 16, noiseDensityUgSqrtHz: null },
        installation: 'test bench',
      }),
    });
    assert.equal(regRes.status, 201);
    const { token: stationToken } = await regRes.json();

    // Check /v1/bootstrap
    const bootRes = await fetch(`${baseHttp}/v1/bootstrap`);
    assert.equal(bootRes.status, 200);
    const bootText = (await bootRes.text()).trim().split('\n');
    assert.deepEqual(bootText, [
      'wss://node1.example.test/v1/mknet',
      'wss://node2.example.test/v1/mknet',
    ]);

    // Unauthorized station must be rejected with 401
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`${baseWs}/v1/mknet?station=mk-001`, {
            headers: { Authorization: 'Bearer wrong-token' },
          });
          ws.on('open', () => { ws.close(); resolve(); });
          ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
          ws.on('error', reject);
        }),
      /HTTP 401/,
    );

    // Mismatched sensor model must be rejected with 409
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`${baseWs}/v1/mknet?station=mk-001&sensor=ADXL335`, {
            headers: { Authorization: `Bearer ${stationToken}` },
          });
          ws.on('open', () => { ws.close(); resolve(); });
          ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
          ws.on('error', reject);
        }),
      /HTTP 409/,
    );

    // Connect UI /ws client and v2 binary subscriber
    const uiSamples = [];
    const uiWs = new WebSocket(`${baseWs}/ws?station=mk-001`);
    await new Promise(resolve => uiWs.once('open', resolve));
    uiWs.on('message', msg => {
      const parsed = JSON.parse(msg.toString());
      if (parsed.type === 'samples') uiSamples.push(parsed);
    });

    const subFrames = [];
    const subWs = new WebSocket(`${baseWs}/v1/mknet?role=subscriber`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    await new Promise(resolve => subWs.once('open', resolve));
    subWs.on('message', (data, isBinary) => {
      if (isBinary) subFrames.push(decodeMknetFrame(data));
    });

    // Connect ESP32 station over MK-Net v2 WSS Binary
    let clusterUrls = null;
    const acks = [];
    const espWs = new WebSocket(`${baseWs}/v1/mknet?station=mk-001&sensor=LSM6DSV16XTR`, {
      headers: { Authorization: `Bearer ${stationToken}` },
    });
    await new Promise(resolve => espWs.once('open', resolve));
    espWs.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const list = decodeClusterListFrame(data);
      if (list) {
        clusterUrls = list;
        return;
      }
      const f = decodeMknetFrame(data);
      if (f && f.msgType === MKNET_MSG.ACK) acks.push(f);
    });

    // Stream 6 seconds @ 120 Hz (720 samples) with a 1 Hz 100 gal sine wave + 5 duplicate replays
    const totalSamples = 720;
    for (let seq = 1; seq <= totalSamples; seq++) {
      const t = seq / 120;
      const axUg = Math.round(Math.sin(2 * Math.PI * 1.0 * t) * 100000); // ~0.1 g (~98 gal)
      const frame = encodeMknetFrame({
        msgType: MKNET_MSG.SAMPLE,
        flags: seq === totalSamples ? MKNET_FLAG.ACK_REQ : MKNET_FLAG.NONE,
        stationId: 0x4d4b0001,
        sessionId: 77,
        statusFlags: 0x0001,
        seqNo: seq,
        espTsUs: Math.round(t * 1e6),
        accelUg: [axUg, 0, 1000000],
      });
      espWs.send(frame);
      // Inject 5 duplicate replays to verify dedup
      if (seq >= 10 && seq < 15) {
        const dup = Buffer.from(frame);
        dup[2] |= MKNET_FLAG.REPLAY;
        espWs.send(dup);
      }
    }

    // Wait briefly for server to process all frames and emit ACKs
    await new Promise(resolve => setTimeout(resolve, 250));

    assert.ok(Array.isArray(clusterUrls) && clusterUrls.length === 2, 'Method B cluster list pushed');
    assert.ok(acks.length >= 70, `expected >=70 ACKs, got ${acks.length}`);
    const lastAck = acks.at(-1);
    assert.equal(lastAck.seqNo, totalSamples);
    assert.ok(lastAck.extra && lastAck.extra.length === 10, 'ACK carries 10-byte OLED shindo extra');
    assert.equal(lastAck.extra[0], 0x53); // 'S'
    assert.equal(lastAck.extra[1], 0x48); // 'H'
    assert.equal((lastAck.extra[2] & 0x01) !== 0, true, 'OLED status online=true');

    // Verify dedup and health endpoint
    const healthRes = await fetch(`${baseHttp}/v1/mknet/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.stats.accepted, totalSamples);
    assert.equal(health.stats.deduped, 5);
    assert.equal(subFrames.length, totalSamples, 'subscriber received exact deduplicated stream');
    assert.ok(uiSamples.length >= 10, 'UI /ws received live micro-batches');

    // Verify existing /api/v1/stations shows mk-001 online with computed seismic intensity
    const stRes = await fetch(`${baseHttp}/api/v1/stations`);
    const { stations } = await stRes.json();
    const mk001 = stations.find(s => s.id === 'mk-001');
    assert.ok(mk001);
    assert.equal(mk001.status.online, true);
    assert.equal(typeof mk001.status.intensity, 'number');
    assert.ok(mk001.status.intensity > 2.0, `expected non-trivial intensity for 0.1g sine, got ${mk001.status.intensity}`);

    espWs.close();
    uiWs.close();
    subWs.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
