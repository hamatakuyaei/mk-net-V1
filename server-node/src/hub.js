/**
 * MK-Net v2 N-Server Distributed Hub (Node.js):
 *   - O(1) 64-bit BigInt sliding sequence deduplication per (station_id, session_id, seq_no)
 *   - 60-second circular waveform ring buffer per station (6,000 samples @ 100 Hz)
 *   - Multi-hop split-horizon replication with TTL (0 infinite loops in arbitrary meshes)
 *   - Method-B full-duplex Gossip discovery + live MKNET_MSG_CLUSTER_LIST push + load rotation
 *   - 100% wire-compatible with Go mknet-ingest (can form mixed Go <-> Node.js clusters!)
 */

import {
  MSG_CLUSTER_LIST,
  MSG_PEER_FRAME,
  MSG_PEER_GOSSIP,
  MSG_SAMPLE,
  decodeControlBlob,
  decodeMKNet,
  decodePeerFrame,
  encodeControlBlob,
  encodePeerFrame,
} from './proto.js';
import { OP_BINARY, dialWebSocket } from './ws.js';

export const RING_BUFFER_SAMPLES = 7200; // 60 seconds @ 120 Hz (72s @ 100 Hz)
const PGA_WINDOW_SAMPLES = 1200;         // 10 seconds @ 120 Hz
const DEDUP_WINDOW_SIZE = 64;
const NODE_STALE_MS = 20_000;

function formatHex32(v) {
  return '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

class StationState {
  constructor(stationID) {
    this.stationID = stationID >>> 0;
    this.sessionID = 0;
    this.hasSeq = false;
    this.maxSeq = 0;
    this.dedupBitmap = 0n;
    this.transport = '';
    this.accepted = 0;
    this.duplicates = 0;
    this.lastSeenUs = 0;
    this.lastEspTsUs = 0;
    this.unwrappedEspUs = 0;
    this.clockOffsetUs = 0;
    this.hasClock = false;
    this.lastSampleUtcUs = 0;
    this.lastPGAGal = 0;
    this.ringIdx = 0;
    this.ringCount = 0;
    this.ring = new Array(RING_BUFFER_SAMPLES);
  }

  checkAndMarkDedup(sessionID, seqNo) {
    if (!this.hasSeq || this.sessionID !== sessionID) {
      this.sessionID = sessionID;
      this.hasSeq = true;
      this.maxSeq = seqNo >>> 0;
      this.dedupBitmap = 1n;
      return true;
    }

    const diff = ((seqNo >>> 0) - (this.maxSeq >>> 0)) | 0; // signed 32-bit wrapping diff
    if (diff === 0) return false;

    if (diff > 0) {
      if (diff >= DEDUP_WINDOW_SIZE) {
        this.dedupBitmap = 1n;
      } else {
        this.dedupBitmap = ((this.dedupBitmap << BigInt(diff)) | 1n) & 0xffffffffffffffffn;
      }
      this.maxSeq = seqNo >>> 0;
      return true;
    }

    const age = -diff;
    if (age >= DEDUP_WINDOW_SIZE) return false;
    const bit = 1n << BigInt(age);
    if ((this.dedupBitmap & bit) !== 0n) return false;
    this.dedupBitmap |= bit;
    return true;
  }
}

export class Hub {
  constructor(cfg = {}) {
    this.cfg = {
      nodeID: cfg.nodeID || 'mknet-node-1',
      advertisePeerURL: (cfg.advertisePeerURL || '').trim(),
      advertiseIngestURL: (cfg.advertiseIngestURL || '').trim(),
      peerToken: (cfg.peerToken || '').trim(),
      maxPeers: cfg.maxPeers > 0 ? cfg.maxPeers : 4,
      defaultTTL: cfg.defaultTTL > 0 ? cfg.defaultTTL : 4,
      gossipIntervalMs: cfg.gossipIntervalMs > 0 ? cfg.gossipIntervalMs : 2000,
    };

    this.stations = new Map();
    this.subscribers = new Set(); // Set<WSConn>
    this.peers = new Map();       // Map<peerId, peerSession>
    this.dialingURLs = new Set();
    this.knownNodes = new Map();  // Map<nodeID, ClusterNode>

    this._nextPeerID = 1;
    this._topoVersion = 1;
    this._stopped = false;
    this._pruneTimer = null;

    this.totalAccepted = 0;
    this.totalDuped = 0;
    this.totalPeerSent = 0;
    this.totalPeerDrop = 0;
  }

  get nodeID() { return this.cfg.nodeID; }
  get defaultTTL() { return this.cfg.defaultTTL; }
  get peerToken() { return this.cfg.peerToken; }
  get topologyVersion() { return this._topoVersion; }

  startCluster() {
    if (this._pruneTimer) return;
    this._pruneTimer = setInterval(() => this._pruneStaleNodes(), this.cfg.gossipIntervalMs);
    this._pruneTimer.unref();
  }

  stop() {
    this._stopped = true;
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    for (const ps of this.peers.values()) {
      ps.conn.close();
    }
    this.peers.clear();
    for (const sub of this.subscribers) {
      sub.close();
    }
    this.subscribers.clear();
  }

  _pruneStaleNodes() {
    const nowMs = Date.now();
    let pruned = false;
    for (const [id, n] of this.knownNodes) {
      if (nowMs - n.updated_ms > NODE_STALE_MS) {
        this.knownNodes.delete(id);
        pruned = true;
      }
    }
    if (pruned) this._topoVersion++;
  }

  ingest(frame, rawBuf, transport, sourcePeerID = 0, ttl = this.cfg.defaultTTL, opts = null) {
    if (!frame || frame.msgType !== MSG_SAMPLE) return false;

    const nowUs = Date.now() * 1000;
    let st = this.stations.get(frame.stationID);
    if (!st) {
      st = new StationState(frame.stationID);
      this.stations.set(frame.stationID, st);
    }

    const sessionChanged = st.hasSeq && st.sessionID !== frame.sessionID;
    if (!st.checkAndMarkDedup(frame.sessionID, frame.seqNo)) {
      st.duplicates++;
      this.totalDuped++;
      return false;
    }

    // Batch-aware causal minimum-delay PLL clock anchor based on ESP32 hardware esp_ts_us:
    //   - Uses effectiveNowUs = nowUs - batchRemainUs so all frames in a coalesced chunk
    //     share the exact same arrival reference (the newest frame in the chunk).
    //   - Strictly monotonic (never backwards or duplicate timestamps)
    //   - Never drifts into the future even across 500+ sample catch-up bursts (+1 us tie-breaker).
    const espU32 = frame.espTsUs >>> 0;
    let batchRemainUs = 0;
    if (opts && opts.batchLastEspUs != null) {
      const rem = ((opts.batchLastEspUs >>> 0) - espU32) >>> 0;
      if (rem < 60_000_000) batchRemainUs = rem;
    }
    const effectiveNowUs = nowUs - batchRemainUs;
    let sampleUtcUs;
    if (!st.hasClock || sessionChanged) {
      st.hasClock = true;
      st.lastEspTsUs = espU32;
      st.unwrappedEspUs = espU32;
      st.clockOffsetUs = effectiveNowUs - st.unwrappedEspUs;
      sampleUtcUs = effectiveNowUs;
      st.lastSampleUtcUs = sampleUtcUs;
    } else {
      const dEspUs = (espU32 - st.lastEspTsUs) >>> 0;
      if (dEspUs > 0 && dEspUs < 300_000_000) {
        st.unwrappedEspUs += dEspUs;
        st.lastEspTsUs = espU32;
        const observedOffset = effectiveNowUs - st.unwrappedEspUs;
        if (observedOffset < st.clockOffsetUs) {
          // Lower-latency packet arrived -> tighten offset immediately (prevents future drift)
          st.clockOffsetUs = observedOffset;
        } else if (observedOffset - st.clockOffsetUs > 30_000_000) {
          // Extreme >30s wall clock jump -> re-anchor
          st.clockOffsetUs = observedOffset;
        } else {
          // Gentle crystal drift tracking (+2 us/sample max)
          st.clockOffsetUs += Math.min(2, observedOffset - st.clockOffsetUs);
        }
        const candidate = st.unwrappedEspUs + st.clockOffsetUs;
        sampleUtcUs = candidate > st.lastSampleUtcUs ? candidate : st.lastSampleUtcUs + 1;
      } else {
        st.lastEspTsUs = espU32;
        st.unwrappedEspUs = espU32;
        st.clockOffsetUs = effectiveNowUs - st.unwrappedEspUs;
        sampleUtcUs = Math.max(st.lastSampleUtcUs + 1, effectiveNowUs);
      }
      st.lastSampleUtcUs = sampleUtcUs;
    }

    const gx = frame.accelXUg * 9.80665e-4;
    const gy = frame.accelYUg * 9.80665e-4;
    const gz = frame.accelZUg * 9.80665e-4;
    const pgaGal = Math.sqrt(gx * gx + gy * gy + gz * gz);

    st.transport = transport;
    st.accepted++;
    st.lastSeenUs = nowUs;
    st.lastPGAGal = pgaGal;
    st.ring[st.ringIdx] = {
      ServerUTCUs: sampleUtcUs,
      SeqNo: frame.seqNo,
      EspTsUs: frame.espTsUs,
      AccelXUg: frame.accelXUg,
      AccelYUg: frame.accelYUg,
      AccelZUg: frame.accelZUg,
      StatusFlags: frame.statusFlags,
      Flags: frame.flags,
    };
    st.ringIdx = (st.ringIdx + 1) % RING_BUFFER_SAMPLES;
    if (st.ringCount < RING_BUFFER_SAMPLES) st.ringCount++;

    this.totalAccepted++;

    if (rawBuf && rawBuf.length > 0) {
      this._fanoutAndReplicate(rawBuf, sourcePeerID, ttl, opts?.skipCoalescedSubs === true);
    }
    return true;
  }

  _fanoutAndReplicate(rawBuf, sourcePeerID, ttl, skipCoalescedSubs = false) {
    // 1. Downstream real-time subscribers (/v1/mknet?role=subscriber)
    for (const sub of this.subscribers) {
      if (sub.closed) {
        this.subscribers.delete(sub);
        continue;
      }
      if (skipCoalescedSubs && sub._mknetCoalesce) continue;
      // Drop frame if slow subscriber backs up (never block 100-120 Hz ingest!)
      if (sub.bufferedAmount > 512 * 1024) continue;
      sub.sendBinary(rawBuf);
    }

    // 2. Multi-hop split-horizon peer replication
    if (ttl <= 0 || this.peers.size === 0) return;

    let env = null;
    for (const [id, ps] of this.peers) {
      if (id === sourcePeerID || ps.conn.closed) continue;
      if (ps.conn.bufferedAmount > 1024 * 1024) {
        this.totalPeerDrop++;
        continue;
      }
      if (!env) env = encodePeerFrame(ttl - 1, rawBuf);
      ps.conn.sendBinary(env);
      this.totalPeerSent++;
    }
  }

  /** Deliver a coalesced multi-frame binary chunk in 1 WS frame to ?coalesce=1 subscribers. */
  fanoutCoalescedChunk(buffers) {
    if (!buffers || buffers.length === 0 || this.subscribers.size === 0) return;
    let chunk = null;
    for (const sub of this.subscribers) {
      if (sub.closed) {
        this.subscribers.delete(sub);
        continue;
      }
      if (!sub._mknetCoalesce) continue;
      if (sub.bufferedAmount > 512 * 1024) continue;
      if (!chunk) chunk = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
      sub.sendBinary(chunk);
    }
  }

  addSubscriber(conn, { coalesce = false } = {}) {
    conn._mknetCoalesce = Boolean(coalesce);
    this.subscribers.add(conn);
    conn.once('close', () => this.subscribers.delete(conn));
  }

  stats() {
    return {
      accepted: this.totalAccepted,
      duped: this.totalDuped,
      peerSent: this.totalPeerSent,
      peerDrop: this.totalPeerDrop,
      stationCount: this.stations.size,
      peerCount: this.peers.size,
    };
  }

  snapshots() {
    const nowUs = Date.now() * 1000;
    const out = [];
    for (const st of this.stations.values()) {
      let maxPGA = st.lastPGAGal;
      const scan = Math.min(st.ringCount, PGA_WINDOW_SAMPLES);
      for (let i = 0; i < scan; i++) {
        const idx = (st.ringIdx - 1 - i + RING_BUFFER_SAMPLES) % RING_BUFFER_SAMPLES;
        const r = st.ring[idx];
        const gx = r.AccelXUg * 9.80665e-4;
        const gy = r.AccelYUg * 9.80665e-4;
        const gz = r.AccelZUg * 9.80665e-4;
        const g = Math.sqrt(gx * gx + gy * gy + gz * gz);
        if (g > maxPGA) maxPGA = g;
      }
      out.push({
        station_id: st.stationID,
        station_hex: formatHex32(st.stationID),
        session_id: st.sessionID,
        last_seq_no: st.maxSeq,
        transport: st.transport,
        accepted_samples: st.accepted,
        deduped_samples: st.duplicates,
        last_pga_gal: Math.round(st.lastPGAGal * 100) / 100,
        max_pga_gal_10s: Math.round(maxPGA * 100) / 100,
        last_seen_ms_ago: Math.trunc((nowUs - st.lastSeenUs) / 1000),
      });
    }
    out.sort((a, b) => a.station_id - b.station_id);
    return out;
  }

  recentWaveform(stationID, maxSamples = RING_BUFFER_SAMPLES) {
    const st = this.stations.get(stationID >>> 0);
    if (!st) return null;
    const limit = Math.max(1, Math.min(maxSamples, RING_BUFFER_SAMPLES));
    const n = Math.min(st.ringCount, limit);
    const out = new Array(n);
    const start = (st.ringIdx - n + RING_BUFFER_SAMPLES) % RING_BUFFER_SAMPLES;
    for (let i = 0; i < n; i++) {
      out[i] = st.ring[(start + i) % RING_BUFFER_SAMPLES];
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // N-Server Full-Duplex Peer Mesh & Method-B Gossip Discovery
  // --------------------------------------------------------------------------

  addSeed(peerURL) {
    const url = (peerURL || '').trim();
    if (!url || url === this.cfg.advertisePeerURL || this.dialingURLs.has(url)) return;
    this.dialingURLs.add(url);
    void this._runOutboundPeerLoop(url);
  }

  async _runOutboundPeerLoop(peerURL) {
    let backoffMs = 150;
    while (!this._stopped) {
      const headers = {
        'X-MKNet-Role': 'peer',
        'X-MKNet-Node': this.cfg.nodeID,
      };
      if (this.cfg.peerToken) headers.Authorization = `Bearer ${this.cfg.peerToken}`;
      if (this.cfg.advertisePeerURL) headers['X-MKNet-Peer-URL'] = this.cfg.advertisePeerURL;

      try {
        const conn = await dialWebSocket(peerURL, headers, 5000);
        if (this._stopped) {
          conn.close();
          return;
        }
        backoffMs = 150;
        await new Promise((resolve) => {
          this.servePeerConn('', peerURL, conn, resolve);
        });
      } catch {
        // retry with exponential backoff
      }

      if (this._stopped) return;
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 5000);
    }
  }

  servePeerConn(remoteNodeID, peerURL, conn, onDone = null) {
    const id = this._nextPeerID++;
    const ps = { id, remoteID: remoteNodeID || '', peerURL: peerURL || '', conn };
    this.peers.set(id, ps);

    const sendGossip = () => {
      if (conn.closed) return;
      const gf = this._buildGossipFrame();
      if (gf) conn.sendBinary(gf);
    };

    // Immediate initial gossip so both sides learn cluster topology right away
    sendGossip();

    const gossipTimer = setInterval(sendGossip, this.cfg.gossipIntervalMs);
    gossipTimer.unref();
    const pingTimer = setInterval(() => {
      if (!conn.closed) conn.ping();
    }, 10_000);
    pingTimer.unref();

    conn.on('message', (payload, opcode) => {
      if (opcode !== OP_BINARY || payload.length < 4) return;
      const msgType = payload[1] & 0x0f;

      if (msgType === MSG_PEER_FRAME) {
        const pf = decodePeerFrame(payload);
        if (!pf) return;
        const f = decodeMKNet(pf.rawSample);
        if (f) this.ingest(f, pf.rawSample, 'peer', id, pf.ttl);
      } else if (msgType === MSG_SAMPLE) {
        const f = decodeMKNet(payload);
        if (f) this.ingest(f, payload, 'peer', id, Math.max(0, this.cfg.defaultTTL - 1));
      } else if (msgType === MSG_PEER_GOSSIP) {
        const cb = decodeControlBlob(payload);
        if (cb) this._mergeGossip(ps, cb.payload);
      }
    });

    conn.once('close', () => {
      clearInterval(gossipTimer);
      clearInterval(pingTimer);
      this.peers.delete(id);
      if (onDone) onDone();
    });
  }

  _selfNode() {
    return {
      node_id: this.cfg.nodeID,
      peer_url: this.cfg.advertisePeerURL || undefined,
      ingest_url: this.cfg.advertiseIngestURL || undefined,
      stations: this.stations.size,
      connected_peer: true,
      updated_ms: Date.now(),
    };
  }

  _buildGossipFrame() {
    const json = Buffer.from(JSON.stringify(this.clusterNodes()), 'utf8');
    if (json.length > 7500) return null;
    return encodeControlBlob(MSG_PEER_GOSSIP, json);
  }

  _mergeGossip(fromPeer, blob) {
    let incoming;
    try {
      incoming = JSON.parse(blob.toString('utf8'));
      if (!Array.isArray(incoming)) return;
    } catch {
      return;
    }

    const nowMs = Date.now();
    let topoChanged = false;

    for (const n of incoming) {
      if (!n || !n.node_id || n.node_id === this.cfg.nodeID) continue;
      if (nowMs - n.updated_ms > NODE_STALE_MS) continue;
      const cur = this.knownNodes.get(n.node_id);
      if (!cur || n.updated_ms > cur.updated_ms) {
        if (!cur || cur.ingest_url !== n.ingest_url || cur.peer_url !== n.peer_url) {
          topoChanged = true;
        }
        this.knownNodes.set(n.node_id, n);
      }
      if (!fromPeer.remoteID && fromPeer.peerURL && n.peer_url === fromPeer.peerURL) {
        fromPeer.remoteID = n.node_id;
      }
    }

    if (topoChanged) this._topoVersion++;

    // Self-healing bounded-degree auto-dial
    if (this.peers.size < this.cfg.maxPeers) {
      const connIDs = new Set();
      const connURLs = new Set();
      for (const p of this.peers.values()) {
        if (p.remoteID) connIDs.add(p.remoteID);
        if (p.peerURL) connURLs.add(p.peerURL);
      }

      let pendingDials = 0;
      for (const n of this.knownNodes.values()) {
        if (this.peers.size + pendingDials >= this.cfg.maxPeers) break;
        if (!n.peer_url || n.peer_url === this.cfg.advertisePeerURL) continue;
        if (connIDs.has(n.node_id) || connURLs.has(n.peer_url) || this.dialingURLs.has(n.peer_url)) continue;
        if (this.cfg.nodeID < n.node_id || this.peers.size < 2) {
          this.dialingURLs.add(n.peer_url);
          pendingDials++;
          void this._runOutboundPeerLoop(n.peer_url);
        }
      }
    }
  }

  clusterNodes() {
    const nowMs = Date.now();
    const connIDs = new Set();
    for (const p of this.peers.values()) {
      if (p.remoteID) connIDs.add(p.remoteID);
    }

    const out = [this._selfNode()];
    let pruned = false;
    for (const [id, n] of this.knownNodes) {
      if (nowMs - n.updated_ms > NODE_STALE_MS) {
        this.knownNodes.delete(id);
        pruned = true;
        continue;
      }
      out.push({ ...n, connected_peer: connIDs.has(id) });
    }
    if (pruned) this._topoVersion++;

    out.sort((a, b) => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0));
    return out;
  }

  healthyIngestURLs(stationID = 0) {
    const nodes = this.clusterNodes();
    nodes.sort((a, b) => (a.stations !== b.stations ? a.stations - b.stations : a.node_id.localeCompare(b.node_id)));

    const seen = new Set();
    const urls = [];
    for (const n of nodes) {
      if (n.ingest_url && !seen.has(n.ingest_url)) {
        seen.add(n.ingest_url);
        urls.push(n.ingest_url);
      }
    }

    if (urls.length > 1 && stationID !== 0) {
      const shift = (stationID >>> 0) % urls.length;
      if (shift > 0) {
        return [...urls.slice(shift), ...urls.slice(0, shift)];
      }
    }
    return urls;
  }

  clusterIngestListFrame(stationID = 0) {
    const urls = this.healthyIngestURLs(stationID);
    if (urls.length === 0) return null;
    return encodeControlBlob(MSG_CLUSTER_LIST, Buffer.from(urls.join('\n'), 'utf8'));
  }
}
