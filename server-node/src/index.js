#!/usr/bin/env node
/**
 * mknet-ingest-node CLI entry point.
 * Accepts the exact same flags & environment variables as Go mknet-ingest.
 */

import { Hub } from './hub.js';
import { createMKNetServer, createULDPUDPServer } from './server.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args[a.slice(2)] = argv[++i];
    } else {
      args[a.slice(2)] = 'true';
    }
  }
  return args;
}

function splitHostPort(addr, defHost = '127.0.0.1', defPort = 8080) {
  if (!addr) return { host: defHost, port: defPort };
  const idx = addr.lastIndexOf(':');
  if (idx === -1) return { host: defHost, port: Number(addr) || defPort };
  return {
    host: addr.slice(0, idx) || '0.0.0.0',
    port: Number(addr.slice(idx + 1)) || defPort,
  };
}

const cli = parseArgs(process.argv.slice(2));
const env = process.env;

const nodeID = cli.node || env.MKNET_NODE_ID || 'mknet-node-1';
const httpAddr = cli.http || env.MKNET_HTTP_ADDR || '127.0.0.1:8080';
const udpAddr = cli.udp || env.MKNET_UDP_ADDR || '';
const seedsCSV = cli.seeds ?? env.MKNET_SEEDS ?? '';
const advertisePeer = cli['advertise-peer'] ?? env.MKNET_PUBLIC_URL ?? '';
const advertiseIngest = cli['advertise-ingest'] ?? env.MKNET_PUBLIC_URL ?? '';
const peerToken = cli['peer-token'] ?? env.MKNET_PEER_TOKEN ?? '';
const maxPeers = Number(cli['max-peers'] || env.MKNET_MAX_PEERS || 4);
const ttl = Number(cli.ttl || env.MKNET_TTL || 4);
const ackEvery = Number(cli['ack-every'] || env.MKNET_ACK_EVERY || 10);

const hub = new Hub({
  nodeID,
  advertisePeerURL: advertisePeer,
  advertiseIngestURL: advertiseIngest,
  peerToken,
  maxPeers,
  defaultTTL: ttl,
});
hub.startCluster();

for (const seed of seedsCSV.split(',').map((s) => s.trim()).filter(Boolean)) {
  console.log(`[Main] Joining MK-Net cluster via seed -> ${seed}`);
  hub.addSeed(seed);
}

let udpSock = null;
if (udpAddr) {
  const { host, port } = splitHostPort(udpAddr, '0.0.0.0', 9000);
  udpSock = createULDPUDPServer(hub, port, host);
  console.log(`[Main] ULDP/UDP listener active on ${host}:${port}`);
}

const server = createMKNetServer(hub, { ackEveryN: ackEvery, peerToken });
const { host, port } = splitHostPort(httpAddr);
server.listen(port, host, () => {
  console.log(`[Main] MK-Net Node.js Ingest (${nodeID}) listening on http://${host}:${port} (max-peers=${maxPeers}, ttl=${ttl})`);
  console.log('[Main] Unified WS: /v1/mknet | Live API: /v1/waveform, /v1/stations, /v1/cluster, /v1/bootstrap, /healthz, /metrics');
});

const shutdown = () => {
  console.log('[Main] Shutting down gracefully...');
  hub.stop();
  if (udpSock) udpSock.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
