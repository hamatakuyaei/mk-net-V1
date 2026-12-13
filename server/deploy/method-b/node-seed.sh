#!/usr/bin/env bash
# Method B — Launch Seed Node #1 (independent Cloudflare Tunnel per server)
set -euo pipefail

NODE_ID="${NODE_ID:-mknet-tokyo-1}"
PUBLIC_URL="${PUBLIC_URL:-wss://node1.mk-net.example.com/v1/mknet}"
PEER_TOKEN="${PEER_TOKEN:-CHANGE_ME_STRONG_SECRET}"
HTTP_ADDR="${HTTP_ADDR:-127.0.0.1:8080}"

exec ./build/mknet-ingest \
  --node "${NODE_ID}" \
  --http "${HTTP_ADDR}" \
  --advertise-peer "${PUBLIC_URL}" \
  --advertise-ingest "${PUBLIC_URL}" \
  --peer-token "${PEER_TOKEN}" \
  --max-peers 4 \
  --ttl 4
