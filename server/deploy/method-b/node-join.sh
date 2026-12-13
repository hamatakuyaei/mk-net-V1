#!/usr/bin/env bash
# Method B — Join Node #2, #3, ..., #N into an existing MK-Net cluster!
# Simply run this on each new server; Gossip auto-discovers all peers and
# live-pushes this server's URL to all connected ESP32 stations (zero re-flashing!).
set -euo pipefail

NODE_ID="${NODE_ID:-mknet-osaka-2}"
SEED_URL="${SEED_URL:-wss://node1.mk-net.example.com/v1/mknet}"
PUBLIC_URL="${PUBLIC_URL:-wss://node2.mk-net.example.com/v1/mknet}"
PEER_TOKEN="${PEER_TOKEN:-CHANGE_ME_STRONG_SECRET}"
HTTP_ADDR="${HTTP_ADDR:-127.0.0.1:8080}"

exec ./build/mknet-ingest \
  --node "${NODE_ID}" \
  --http "${HTTP_ADDR}" \
  --seeds "${SEED_URL}" \
  --advertise-peer "${PUBLIC_URL}" \
  --advertise-ingest "${PUBLIC_URL}" \
  --peer-token "${PEER_TOKEN}" \
  --max-peers 4 \
  --ttl 4
