/**
 * Unified HTTP / WebSocket (/v1/mknet) + optional ULDP/UDP transport server for Node.js.
 * Mirrors Go server/internal/transport/ws_ingest.go & udp_ingest.go 1:1.
 */

import dgram from 'node:dgram';
import http from 'node:http';

import {
  FLAG_ACK_REQ,
  MSG_ACK,
  MSG_SAMPLE,
  MSG_TIME_SYNC_REQ,
  MSG_TIME_SYNC_RESP,
  ULDP_FLAG_ACK,
  ULDP_FLAG_FAST,
  ULDP_PKT_ACK,
  ULDP_PKT_DATA,
  ULDP_PKT_PING,
  ULDP_PKT_PONG,
  ULDP_PKT_SYN,
  ULDP_PKT_SYN_ACK,
  decodeMKNet,
  decodeMKNetFrames,
  decodeULDP,
  encodeAck,
  encodeULDP,
} from './proto.js';
import { OP_BINARY, upgradeWebSocket } from './ws.js';

function setPublicReadHeaders(res, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
}

export function createMKNetServer(hub, opts = {}) {
  const ackEveryN = opts.ackEveryN > 0 ? opts.ackEveryN : 10;
  const peerToken = opts.peerToken ?? hub.peerToken;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const path = u.pathname;

    if (path === '/healthz') {
      setPublicReadHeaders(res, 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify({ status: 'ok', node: hub.nodeID, peers: hub.peers.size }));
      return;
    }

    if (path === '/v1/stations') {
      setPublicReadHeaders(res, 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify(hub.snapshots()));
      return;
    }

    if (path === '/v1/waveform') {
      setPublicReadHeaders(res, 'application/json');
      const stParam = (u.searchParams.get('station') || '').trim();
      if (!stParam) {
        res.writeHead(400);
        res.end('{"error":"station query parameter required"}');
        return;
      }
      const parsed = stParam.startsWith('0x') || stParam.startsWith('0X')
        ? Number.parseInt(stParam.slice(2), 16)
        : Number.parseInt(stParam, 10);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0xffffffff) {
        res.writeHead(400);
        res.end('{"error":"invalid station id"}');
        return;
      }
      let seconds = Number.parseInt(u.searchParams.get('seconds') || '60', 10);
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) seconds = 60;

      const samples = hub.recentWaveform(parsed >>> 0, seconds * 120);
      if (!samples) {
        res.writeHead(404);
        res.end('{"error":"station not found"}');
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({
          station_id: parsed >>> 0,
          unit: 'micro_g',
          sample_count: samples.length,
          samples,
        })
      );
      return;
    }

    if (path === '/v1/cluster') {
      setPublicReadHeaders(res, 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify(hub.clusterNodes()));
      return;
    }

    if (path === '/v1/bootstrap') {
      setPublicReadHeaders(res, 'text/plain; charset=utf-8');
      res.writeHead(200);
      res.end(hub.healthyIngestURLs(0).join('\n') + '\n');
      return;
    }

    if (path === '/metrics') {
      const st = hub.stats();
      res.setHeader('Content-Type', 'text/plain; version=0.0.4');
      res.writeHead(200);
      res.end(
        `mknet_samples_accepted_total ${st.accepted}\n` +
          `mknet_samples_deduped_total ${st.duped}\n` +
          `mknet_peer_replicated_total ${st.peerSent}\n` +
          `mknet_peer_dropped_total ${st.peerDrop}\n` +
          `mknet_active_stations ${st.stationCount}\n` +
          `mknet_connected_peers ${st.peerCount}\n`
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
  });

  // Prevent Cloudflare Tunnel (90s keepalive) vs Node.js (5s default) 502 races!
  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 96_000;

  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const path = u.pathname;

    let role = '';
    if (path === '/v1/mknet') {
      role = (req.headers['x-mknet-role'] || u.searchParams.get('role') || 'station').toLowerCase().trim();
    } else if (path === '/v1/stream') {
      role = 'station';
    } else if (path === '/v1/peer') {
      role = 'peer';
    } else if (path === '/v1/subscribe') {
      role = 'subscriber';
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (role === 'peer' && peerToken) {
      if ((req.headers.authorization || '') !== `Bearer ${peerToken}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    const conn = upgradeWebSocket(req, socket, head);
    if (!conn) return;

    if (role === 'peer') {
      const peerNode = String(req.headers['x-mknet-node'] || '');
      const peerURL = String(req.headers['x-mknet-peer-url'] || '');
      hub.servePeerConn(peerNode, peerURL, conn);
      return;
    }

    if (role === 'subscriber' || role === 'sub') {
      const coalesce = u.searchParams.get('coalesce') === '1' || u.searchParams.get('coalesce') === 'true';
      hub.addSubscriber(conn, { coalesce });
      const pingTimer = setInterval(() => {
        if (!conn.closed) conn.ping();
      }, 15_000);
      pingTimer.unref();
      conn.once('close', () => clearInterval(pingTimer));
      return;
    }

    // Default role: ESP32 station binary stream (Method B)
    let lastTopoVer = hub.topologyVersion;
    const initList = hub.clusterIngestListFrame(0);
    if (initList) conn.sendBinary(initList);

    // Keep Cloudflare Tunnel & NAT idle timers alive on long-lived station streams
    const stPingTimer = setInterval(() => {
      if (!conn.closed) conn.ping();
    }, 15_000);
    stPingTimer.unref();
    conn.once('close', () => clearInterval(stPingTimer));

    let sinceAck = 0;
    conn.on('message', (payload, opcode) => {
      if (opcode !== OP_BINARY) return;
      const items = decodeMKNetFrames(payload);
      if (items.length === 0) return;

      const lastEspByStation = new Map();
      for (let i = 0; i < items.length; i++) {
        const f = items[i].frame;
        if (f.msgType === MSG_SAMPLE) {
          lastEspByStation.set(f.stationID, f.espTsUs >>> 0);
        }
      }

      const acceptedRaws = [];
      for (let i = 0; i < items.length; i++) {
        const { raw, frame } = items[i];
        if (frame.msgType === MSG_SAMPLE) {
          const batchLastEspUs = lastEspByStation.get(frame.stationID);
          if (hub.ingest(frame, raw, 'wss', 0, hub.defaultTTL, { skipCoalescedSubs: true, batchLastEspUs })) {
            acceptedRaws.push(raw);
          }
          sinceAck++;
          if (sinceAck >= ackEveryN || (frame.flags & FLAG_ACK_REQ) !== 0) {
            const ackBuf = encodeAck(
              MSG_ACK,
              frame.stationID,
              frame.sessionID,
              frame.seqNo,
              frame.espTsUs,
              Date.now() * 1000
            );
            conn.sendBinary(ackBuf);
            sinceAck = 0;

            if (hub.topologyVersion !== lastTopoVer) {
              lastTopoVer = hub.topologyVersion;
              const lf = hub.clusterIngestListFrame(frame.stationID);
              if (lf) conn.sendBinary(lf);
            }
          }
        } else if (frame.msgType === MSG_TIME_SYNC_REQ) {
          const respBuf = encodeAck(
            MSG_TIME_SYNC_RESP,
            frame.stationID,
            frame.sessionID,
            frame.seqNo,
            frame.espTsUs,
            Date.now() * 1000
          );
          conn.sendBinary(respBuf);
        }
      }
      if (acceptedRaws.length > 0) {
        hub.fanoutCoalescedChunk(acceptedRaws);
      }
    });
  });

  return server;
}

/**
 * Optional direct ULDP/UDP listener (for VPS / WireGuard / LAN deployments).
 */
export function createULDPUDPServer(hub, port, host = '0.0.0.0') {
  const WIN = 16;
  const MASK = WIN - 1;
  const MAX_PAYLOAD = 256;
  const peers = new Map();

  const sock = dgram.createSocket('udp4');

  const buildSack = (ps) => {
    let mask = 0;
    for (let off = 1; off < WIN; off++) {
      const s = (ps.rcvNxt + off) & 0xffff;
      const slot = ps.slots[s & MASK];
      if (slot && slot.occupied && slot.seq === s) {
        mask |= 1 << (off - 1);
      }
    }
    return mask >>> 0;
  };

  sock.on('message', (msg, rinfo) => {
    const dec = decodeULDP(msg);
    if (!dec) return;
    const { header: uh, payload } = dec;
    const key = `${rinfo.address}:${rinfo.port}`;
    let ps = peers.get(key);

    if (uh.type === ULDP_PKT_SYN) {
      ps = { sessionID: uh.sessionID, rcvNxt: (uh.seq + 1) & 0xffff, slots: new Array(WIN) };
      peers.set(key, ps);
      const cap = Buffer.alloc(4);
      cap.writeUInt16BE(MAX_PAYLOAD, 0);
      cap[2] = WIN;
      const synAck = encodeULDP(
        {
          type: ULDP_PKT_SYN_ACK,
          flags: ULDP_FLAG_ACK | ULDP_FLAG_FAST,
          rwnd: WIN,
          sessionID: ps.sessionID,
          seq: 100,
          ack: ps.rcvNxt,
          sackMask: 0,
        },
        cap
      );
      sock.send(synAck, rinfo.port, rinfo.address);
      return;
    }

    if (uh.type === ULDP_PKT_PING && ps && ps.sessionID === uh.sessionID) {
      const pong = encodeULDP({
        type: ULDP_PKT_PONG,
        flags: ULDP_FLAG_ACK,
        rwnd: WIN,
        sessionID: ps.sessionID,
        seq: uh.seq,
        ack: ps.rcvNxt,
        sackMask: buildSack(ps),
      });
      sock.send(pong, rinfo.port, rinfo.address);
      return;
    }

    if (uh.type === ULDP_PKT_DATA) {
      if (!ps || ps.sessionID !== uh.sessionID) {
        ps = { sessionID: uh.sessionID, rcvNxt: uh.seq, slots: new Array(WIN) };
        peers.set(key, ps);
      }
      const diff = ((uh.seq - ps.rcvNxt) << 16) >> 16; // signed 16-bit diff
      if (diff >= 0 && diff < WIN && payload.length <= MAX_PAYLOAD) {
        const idx = uh.seq & MASK;
        const cur = ps.slots[idx];
        if (!cur || !cur.occupied || cur.seq !== uh.seq) {
          ps.slots[idx] = { seq: uh.seq, occupied: true, payload: Buffer.from(payload) };
        }
        while (true) {
          const head = ps.slots[ps.rcvNxt & MASK];
          if (!head || !head.occupied || head.seq !== ps.rcvNxt) break;
          const mf = decodeMKNet(head.payload);
          if (mf) hub.ingest(mf, head.payload, 'uldp-udp', 0, hub.defaultTTL);
          head.occupied = false;
          ps.rcvNxt = (ps.rcvNxt + 1) & 0xffff;
        }
      }
      const ack = encodeULDP({
        type: ULDP_PKT_ACK,
        flags: ULDP_FLAG_ACK,
        rwnd: WIN,
        sessionID: ps.sessionID,
        seq: 101,
        ack: ps.rcvNxt,
        sackMask: buildSack(ps),
      });
      sock.send(ack, rinfo.port, rinfo.address);
    }
  });

  sock.bind(port, host);
  return sock;
}
