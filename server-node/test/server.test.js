import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Hub } from '../src/hub.js';
import {
  FLAG_ACK_REQ,
  FLAG_REPLAY,
  MSG_ACK,
  MSG_CLUSTER_LIST,
  MSG_SAMPLE,
  ULDP_FLAG_FAST,
  ULDP_PKT_DATA,
  crc16CCITT,
  decodeControlBlob,
  decodeMKNet,
  decodeMKNetFrames,
  decodeULDP,
  encodeMKNet,
  encodeULDP,
} from '../src/proto.js';
import { createMKNetServer } from '../src/server.js';
import { dialWebSocket } from '../src/ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function waitMsg(conn, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws message timeout')), timeoutMs);
    conn.once('message', (payload, op) => {
      clearTimeout(t);
      resolve({ payload, op });
    });
  });
}

async function waitUntil(fn, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

test('MK-Net 32B & ULDP 16B codecs + CRC-16-CCITT', () => {
  assert.equal(crc16CCITT(Buffer.from('123456789')), 0x29b1);

  const wire = encodeMKNet({
    msgType: MSG_SAMPLE,
    flags: FLAG_ACK_REQ,
    stationID: 0x4d4b0001,
    sessionID: 0x1234,
    statusFlags: 1,
    seqNo: 777,
    espTsUs: 123456,
    accelXUg: -5000,
    accelYUg: 12000,
    accelZUg: 1000000,
    extra: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  });
  assert.equal(wire.length, 36);
  const dec = decodeMKNet(wire);
  assert.equal(dec.stationID, 0x4d4b0001);
  assert.equal(dec.seqNo, 777);
  assert.equal(dec.accelXUg, -5000);
  assert.equal(dec.accelZUg, 1000000);
  assert.deepEqual(dec.extra, Buffer.from([0xde, 0xad, 0xbe, 0xef]));

  const uWire = encodeULDP(
    { type: ULDP_PKT_DATA, flags: ULDP_FLAG_FAST, rwnd: 16, sessionID: 0xbeef, seq: 42, ack: 7, sackMask: 5 },
    wire
  );
  const uDec = decodeULDP(uWire);
  assert.equal(uDec.header.sessionID, 0xbeef);
  assert.equal(uDec.header.seq, 42);
  assert.equal(uDec.header.sackMask, 5);
  assert.deepEqual(uDec.payload, wire);

  // Flip 1 bit -> CRC must reject
  uWire[uWire.length - 1] ^= 0x01;
  assert.equal(decodeULDP(uWire), null);

  // Coalesced multi-frame binary message (12 x 32 B = 384 B)
  const batch = Buffer.concat(
    Array.from({ length: 12 }, (_, i) =>
      encodeMKNet({ msgType: MSG_SAMPLE, stationID: 0x4d4b0001, sessionID: 1, seqNo: i + 1, accelZUg: 1000000 })
    )
  );
  const parsed = decodeMKNetFrames(batch);
  assert.equal(parsed.length, 12);
  assert.equal(parsed[0].frame.seqNo, 1);
  assert.equal(parsed[11].frame.seqNo, 12);
});

test('O(1) 64-bit deduplication & session reboot reset', () => {
  const h = new Hub({ nodeID: 'dedup-test' });
  const push = (sid, seq) => {
    const raw = encodeMKNet({ msgType: MSG_SAMPLE, stationID: 0x4d4b0001, sessionID: sid, seqNo: seq, accelZUg: 1000000 });
    return h.ingest(decodeMKNet(raw), raw, 'wss', 0, 4);
  };
  assert.equal(push(1, 10), true);
  assert.equal(push(1, 11), true);
  assert.equal(push(1, 13), true);
  assert.equal(push(1, 11), false);
  assert.equal(push(1, 12), true);  // Out-of-order fill
  assert.equal(push(1, 12), false); // Duplicate
  assert.equal(push(2, 1), true);   // New session after ESP32 reboot
  const st = h.stats();
  assert.equal(st.accepted, 5);
  assert.equal(st.duped, 2);

  // Burst arrival of 600 samples in <2ms must keep strictly monotonic ServerUTCUs
  // and never overshoot into the future (>5ms ahead of Date.now()).
  const h2 = new Hub({ nodeID: 'burst-clock-test' });
  const batchLastEspUs = 1_000_000 + 600 * 8333;
  for (let i = 1; i <= 600; i++) {
    const raw = encodeMKNet({
      msgType: MSG_SAMPLE,
      stationID: 0x4d4b0099,
      sessionID: 9,
      seqNo: i,
      espTsUs: 1_000_000 + i * 8333,
      accelZUg: 1000000,
    });
    h2.ingest(decodeMKNet(raw), raw, 'wss', 0, 4, { batchLastEspUs });
  }
  const wf = h2.recentWaveform(0x4d4b0099, 600);
  assert.equal(wf.length, 600);
  for (let i = 1; i < wf.length; i++) {
    assert.ok(wf[i].ServerUTCUs > wf[i - 1].ServerUTCUs, `sample ${i} timestamp went backwards or equal`);
  }
  assert.ok(
    wf[wf.length - 1].ServerUTCUs <= Date.now() * 1000 + 5000,
    `burst clock overshot future: ${wf[wf.length - 1].ServerUTCUs} > ${Date.now() * 1000}`
  );
  // Multi-chunk catch-up burst (50 chunks x 12 samples arriving in 1ms) also must not drift >5ms into future
  const h3 = new Hub({ nodeID: 'multi-chunk-burst-test' });
  for (let c = 0; c < 50; c++) {
    const chunkLastEsp = 2_000_000 + ((c + 1) * 12) * 8333;
    for (let j = 1; j <= 12; j++) {
      const seq = c * 12 + j;
      const raw = encodeMKNet({
        msgType: MSG_SAMPLE,
        stationID: 0x4d4b009a,
        sessionID: 1,
        seqNo: seq,
        espTsUs: 2_000_000 + seq * 8333,
        accelZUg: 1000000,
      });
      h3.ingest(decodeMKNet(raw), raw, 'wss', 0, 4, { batchLastEspUs: chunkLastEsp });
    }
  }
  const wf3 = h3.recentWaveform(0x4d4b009a, 600);
  assert.equal(wf3.length, 600);
  for (let i = 1; i < wf3.length; i++) {
    assert.ok(wf3[i].ServerUTCUs > wf3[i - 1].ServerUTCUs, `chunk burst sample ${i} not strictly monotonic`);
  }
  assert.ok(
    wf3[wf3.length - 1].ServerUTCUs <= Date.now() * 1000 + 5000,
    `multi-chunk burst overshot future by ${(wf3[wf3.length - 1].ServerUTCUs - Date.now() * 1000) / 1000} ms`
  );
});

test('3-node Node.js Method-B gossip mesh, live push, /v1/waveform, and seed outage failover', async () => {
  const startNode = async (id) => {
    let hub;
    const srv = createMKNetServer(
      new Proxy(
        {},
        {
          get: (_, prop) => (typeof hub[prop] === 'function' ? hub[prop].bind(hub) : hub[prop]),
        }
      ),
      { ackEveryN: 1, peerToken: 'node-secret' }
    );
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const wsUrl = `ws://127.0.0.1:${port}/v1/mknet`;
    hub = new Hub({
      nodeID: id,
      advertisePeerURL: wsUrl,
      advertiseIngestURL: wsUrl,
      peerToken: 'node-secret',
      maxPeers: 4,
      defaultTTL: 4,
      gossipIntervalMs: 80,
    });
    hub.startCluster();
    return { hub, srv, wsUrl, httpBase: `http://127.0.0.1:${port}` };
  };

  const n1 = await startNode('js-node-1');
  const n2 = await startNode('js-node-2');
  const n3 = await startNode('js-node-3');

  try {
    n2.hub.addSeed(n1.wsUrl);
    n3.hub.addSeed(n1.wsUrl);

    const discovered = await waitUntil(
      () => n1.hub.clusterNodes().length === 3 && n2.hub.clusterNodes().length === 3 && n3.hub.clusterNodes().length === 3,
      3000
    );
    assert.equal(discovered, true, 'all 3 Node.js servers should discover each other via gossip');

    // ESP32 connects to Node 1 and receives 3-node cluster list
    const esp = await dialWebSocket(n1.wsUrl);
    const { payload: initListRaw } = await waitMsg(esp);
    const listBlob = decodeControlBlob(initListRaw);
    assert.equal(listBlob.msgType, MSG_CLUSTER_LIST);
    const urls = listBlob.payload.toString('utf8').trim().split('\n');
    assert.equal(urls.length, 3);

    // Send samples #1..20 to Node 1
    for (let seq = 1; seq <= 20; seq++) {
      const raw = encodeMKNet({
        msgType: MSG_SAMPLE,
        flags: FLAG_ACK_REQ,
        stationID: 0x4d4b0011,
        sessionID: 0x5555,
        seqNo: seq,
        espTsUs: seq * 10000,
        accelZUg: 1000000,
      });
      esp.sendBinary(raw);
      const { payload: ackRaw } = await waitMsg(esp);
      const ack = decodeMKNet(ackRaw);
      assert.equal(ack.msgType, MSG_ACK);
      assert.equal(ack.seqNo, seq);
    }
    esp.close();

    // Verify all 3 nodes received #1..20 via multi-hop peer replication
    const synced20 = await waitUntil(
      () => n1.hub.stats().accepted === 20 && n2.hub.stats().accepted === 20 && n3.hub.stats().accepted === 20
    );
    assert.equal(synced20, true);

    // Verify live public /v1/waveform API on Node 3
    const wfResp = await fetch(`${n3.httpBase}/v1/waveform?station=0x4D4B0011&seconds=10`);
    assert.equal(wfResp.status, 200);
    const wf = await wfResp.json();
    assert.equal(wf.sample_count, 20);
    assert.equal(wf.samples[0].SeqNo, 1);
    assert.equal(wf.samples[19].SeqNo, 20);

    // Kill Seed Node 1! ESP32 fails over to Node 2, replaying #17..20 + #21..30
    n1.hub.stop();
    n1.srv.close();

    const esp2 = await dialWebSocket(n2.wsUrl);
    await waitMsg(esp2); // drain initial cluster list
    for (let seq = 17; seq <= 30; seq++) {
      const raw = encodeMKNet({
        msgType: MSG_SAMPLE,
        flags: seq <= 20 ? FLAG_REPLAY : 0,
        stationID: 0x4d4b0011,
        sessionID: 0x5555,
        seqNo: seq,
        espTsUs: seq * 10000,
        accelZUg: 1000000,
      });
      esp2.sendBinary(raw);
    }
    const converged = await waitUntil(() => n2.hub.stats().accepted === 30 && n3.hub.stats().accepted === 30);
    assert.equal(converged, true, 'surviving nodes must converge to exact 30 samples');
    esp2.close();
  } finally {
    n1.hub.stop();
    n2.hub.stop();
    n3.hub.stop();
    n1.srv.closeAllConnections?.();
    n2.srv.closeAllConnections?.();
    n3.srv.closeAllConnections?.();
    n1.srv.close();
    n2.srv.close();
    n3.srv.close();
  }
});

test('Mixed Go mknet-ingest <-> Node.js mknet-ingest-node Active-Active cluster interop', async (t) => {
  const goBin = path.join(repoRoot, 'build', 'mknet-ingest');
  if (!fs.existsSync(goBin)) {
    t.skip('build/mknet-ingest not built');
    return;
  }

  const goPort = 18921;
  const goWsUrl = `ws://127.0.0.1:${goPort}/v1/mknet`;
  const goProc = spawn(
    goBin,
    [
      '--node',
      'go-seed-1',
      '--http',
      `127.0.0.1:${goPort}`,
      '--advertise-peer',
      goWsUrl,
      '--advertise-ingest',
      goWsUrl,
      '--peer-token',
      'mixed-secret',
    ],
    { stdio: 'ignore' }
  );

  // Wait for Go server /healthz
  const goReady = await waitUntil(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${goPort}/healthz`);
      return r.status === 200;
    } catch {
      return false;
    }
  }, 3000);
  assert.equal(goReady, true, 'Go mknet-ingest failed to start');

  let nodeHub;
  const nodeSrv = createMKNetServer(
    new Proxy(
      {},
      { get: (_, p) => (typeof nodeHub[p] === 'function' ? nodeHub[p].bind(nodeHub) : nodeHub[p]) }
    ),
    { ackEveryN: 1, peerToken: 'mixed-secret' }
  );
  await new Promise((r) => nodeSrv.listen(0, '127.0.0.1', r));
  const nodePort = nodeSrv.address().port;
  const nodeWsUrl = `ws://127.0.0.1:${nodePort}/v1/mknet`;

  nodeHub = new Hub({
    nodeID: 'node-replica-2',
    advertisePeerURL: nodeWsUrl,
    advertiseIngestURL: nodeWsUrl,
    peerToken: 'mixed-secret',
    gossipIntervalMs: 100,
  });
  nodeHub.startCluster();
  nodeHub.addSeed(goWsUrl);

  try {
    // Wait for Go <-> Node.js gossip discovery to see both nodes!
    const bothDiscovered = await waitUntil(async () => {
      if (nodeHub.clusterNodes().length < 2) return false;
      const r = await fetch(`http://127.0.0.1:${goPort}/v1/cluster`);
      const list = await r.json();
      return list.length === 2;
    }, 3000);
    assert.equal(bothDiscovered, true, 'Go and Node.js nodes must discover each other');

    // Send 10 samples to Go node -> verify Node.js node receives all 10!
    const espToGo = await dialWebSocket(goWsUrl);
    await waitMsg(espToGo); // initial cluster list
    for (let seq = 1; seq <= 10; seq++) {
      espToGo.sendBinary(
        encodeMKNet({
          msgType: MSG_SAMPLE,
          stationID: 0x4d4b00aa,
          sessionID: 0x0001,
          seqNo: seq,
          espTsUs: seq * 10000,
          accelZUg: 1000000,
        })
      );
    }
    const syncedToNode = await waitUntil(() => nodeHub.stats().accepted === 10);
    assert.equal(syncedToNode, true, 'Node.js replica must receive all 10 samples from Go server');
    espToGo.close();

    // Send 10 more samples (#11..20) to Node.js node -> verify Go node receives all 20!
    const espToNode = await dialWebSocket(nodeWsUrl);
    await waitMsg(espToNode);
    for (let seq = 11; seq <= 20; seq++) {
      espToNode.sendBinary(
        encodeMKNet({
          msgType: MSG_SAMPLE,
          stationID: 0x4d4b00aa,
          sessionID: 0x0001,
          seqNo: seq,
          espTsUs: seq * 10000,
          accelZUg: 1000000,
        })
      );
    }
    const syncedToGo = await waitUntil(async () => {
      const r = await fetch(`http://127.0.0.1:${goPort}/v1/stations`);
      const list = await r.json();
      return list.length === 1 && list[0].accepted_samples === 20;
    });
    assert.equal(syncedToGo, true, 'Go server must receive samples #11..20 back from Node.js server');
    espToNode.close();
  } finally {
    nodeHub.stop();
    nodeSrv.closeAllConnections?.();
    nodeSrv.close();
    goProc.kill('SIGTERM');
  }
});
