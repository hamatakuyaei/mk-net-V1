// mknet-ingest is a low-latency, low-footprint, N-server redundant strong-motion
// telemetry ingest server for MK-Net.
//
// Key features:
//   - Unified single WebSocket endpoint (/v1/mknet) works behind 1 Cloudflare Tunnel URL
//     (supports N cloudflared replicas with ZERO endpoint splitting on ESP32!)
//   - Also supports independent N-server volunteer mesh via --seeds + automatic gossip discovery
//   - Full-duplex Server <-> Server replication with multi-hop TTL & O(1) loop-free dedup
//   - Optional direct ULDP/UDP listener (--udp :9000) feeding the exact same cluster Hub
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"mknet-ingest/internal/hub"
	"mknet-ingest/internal/transport"
)

func main() {
	nodeID := flag.String("node", "mknet-node-1", "Unique node identifier in the MK-Net cluster")
	httpAddr := flag.String("http", "127.0.0.1:8080", "HTTP/WebSocket listen address (bind 127.0.0.1 for Cloudflare Tunnel)")
	udpAddr := flag.String("udp", "", "Optional direct ULDP/UDP listen address (e.g. :9000)")
	seedsCSV := flag.String("seeds", "", "Comma-separated seed/peer ws:// or wss:// /v1/mknet URLs for N-server gossip mesh")
	advertisePeer := flag.String("advertise-peer", "", "This node's reachable /v1/mknet URL for peer gossip (leave empty if behind NAT)")
	advertiseIngest := flag.String("advertise-ingest", "", "Public wss://.../v1/mknet URL pushed to ESP32 clients for zero-reflash failover")
	peerToken := flag.String("peer-token", "", "Shared bearer token for Server <-> Server peer links")
	maxPeers := flag.Int("max-peers", 4, "Maximum peer links per node (bounded-degree mesh for scaling to 10+ servers)")
	ttl := flag.Uint("ttl", 4, "Max replication hops across the server mesh")
	ackEveryN := flag.Uint("ack-every", 10, "Send app-level ACK every N samples on WS/WSS (10 = 100ms @ 100Hz)")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	h := hub.NewWithConfig(hub.Config{
		NodeID:             *nodeID,
		AdvertisePeerURL:   *advertisePeer,
		AdvertiseIngestURL: *advertiseIngest,
		PeerToken:          *peerToken,
		MaxPeers:           *maxPeers,
		DefaultTTL:         uint8(*ttl),
	})
	h.StartCluster(ctx)

	for _, seedURL := range transport.ParsePeerList(*seedsCSV) {
		log.Printf("[Main] Joining MK-Net cluster via seed -> %s", seedURL)
		h.AddSeed(ctx, seedURL)
	}

	if *udpAddr != "" {
		udpSrv := &transport.UDPServer{Hub: h, Addr: *udpAddr}
		go func() {
			log.Printf("[Main] ULDP/UDP listener active on %s", *udpAddr)
			if err := udpSrv.ListenAndServe(ctx); err != nil {
				log.Printf("[UDP] Error: %v", err)
			}
		}()
	}

	httpIngest := &transport.HTTPServer{
		Hub:       h,
		PeerToken: *peerToken,
		AckEveryN: uint32(*ackEveryN),
	}

	srv := &http.Server{
		Addr:              *httpAddr,
		Handler:           httpIngest.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		log.Printf("[Main] MK-Net Ingest (%s) listening on http://%s (max-peers=%d, ttl=%d)",
			*nodeID, *httpAddr, *maxPeers, *ttl)
		log.Printf("[Main] Unified WS endpoint: /v1/mknet | Status APIs: /v1/cluster, /v1/stations, /healthz, /metrics")
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[HTTP] ListenAndServe failed: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("[Main] Shutting down gracefully...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
}
