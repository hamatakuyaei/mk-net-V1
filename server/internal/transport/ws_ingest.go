// Package transport implements unified single-endpoint WebSocket ingest
// (/v1/mknet multiplexing ESP32 stations, N-server peer sync, and subscribers),
// direct ULDP/UDP ingest, and cluster health/status HTTP APIs.
package transport

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"mknet-ingest/internal/hub"
	"mknet-ingest/internal/proto"
	"mknet-ingest/internal/ws"
)

// HTTPServer serves Cloudflare-Tunnel-friendly unified WebSocket + REST endpoints.
type HTTPServer struct {
	Hub       *hub.Hub
	PeerToken string // Optional shared secret for peer role authentication
	AckEveryN uint32 // Send app-level ACK every N samples on WSS (default 10 = 100 ms)
}

func (s *HTTPServer) Handler() http.Handler {
	mux := http.NewServeMux()
	// Health, metrics, live public waveform & cluster topology APIs
	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.HandleFunc("/v1/stations", s.handleStations)
	mux.HandleFunc("/v1/waveform", s.handleWaveform)
	mux.HandleFunc("/v1/cluster", s.handleCluster)
	mux.HandleFunc("/v1/bootstrap", s.handleBootstrap)
	mux.HandleFunc("/metrics", s.handleMetrics)

	// Single unified WebSocket endpoint (dispatches by X-MKNet-Role or ?role=)
	// Default role is "station" so ESP32 only needs ONE URL: wss://<host>/v1/mknet
	mux.HandleFunc("/v1/mknet", s.handleUnifiedWS)

	// Convenient role-specific aliases pointing to the exact same handlers
	mux.HandleFunc("/v1/stream", s.handleESPStream)
	mux.HandleFunc("/v1/peer", s.handlePeerIngest)
	mux.HandleFunc("/v1/subscribe", s.handleSubscribe)
	return mux
}

func (s *HTTPServer) handleUnifiedWS(w http.ResponseWriter, r *http.Request) {
	role := strings.ToLower(strings.TrimSpace(r.Header.Get("X-MKNet-Role")))
	if role == "" {
		role = strings.ToLower(strings.TrimSpace(r.URL.Query().Get("role")))
	}
	switch role {
	case "peer":
		s.handlePeerIngest(w, r)
	case "subscriber", "sub":
		s.handleSubscribe(w, r)
	default:
		s.handleESPStream(w, r)
	}
}

func setPublicReadHeaders(w http.ResponseWriter, contentType string) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Access-Control-Allow-Origin", "*")
}

func (s *HTTPServer) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	setPublicReadHeaders(w, "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, `{"status":"ok","node":%q,"peers":%d}`,
		s.Hub.NodeID(), s.Hub.PeerCount())
}

func (s *HTTPServer) handleStations(w http.ResponseWriter, _ *http.Request) {
	setPublicReadHeaders(w, "application/json")
	_ = json.NewEncoder(w).Encode(s.Hub.Snapshots())
}

// handleWaveform serves up to 60 seconds of live in-memory 100 Hz waveform data
// for instant public display before hourly Hugging Face uploads.
// Query params: ?station=0x4D4B0001 (or decimal) &seconds=60 (1..60)
func (s *HTTPServer) handleWaveform(w http.ResponseWriter, r *http.Request) {
	setPublicReadHeaders(w, "application/json")
	stParam := strings.TrimSpace(r.URL.Query().Get("station"))
	if stParam == "" {
		http.Error(w, `{"error":"station query parameter required"}`, http.StatusBadRequest)
		return
	}
	id64, err := strconv.ParseUint(stParam, 0, 32)
	if err != nil {
		http.Error(w, `{"error":"invalid station id"}`, http.StatusBadRequest)
		return
	}

	seconds := 60
	if secStr := strings.TrimSpace(r.URL.Query().Get("seconds")); secStr != "" {
		if v, err := strconv.Atoi(secStr); err == nil && v >= 1 && v <= 60 {
			seconds = v
		}
	}

	samples, ok := s.Hub.RecentWaveform(uint32(id64), seconds*100)
	if !ok {
		http.Error(w, `{"error":"station not found"}`, http.StatusNotFound)
		return
	}

	type waveformResp struct {
		StationID   uint32             `json:"station_id"`
		Unit        string             `json:"unit"`
		SampleCount int                `json:"sample_count"`
		Samples     []hub.SampleRecord `json:"samples"`
	}
	_ = json.NewEncoder(w).Encode(waveformResp{
		StationID:   uint32(id64),
		Unit:        "micro_g",
		SampleCount: len(samples),
		Samples:     samples,
	})
}

func (s *HTTPServer) handleCluster(w http.ResponseWriter, _ *http.Request) {
	setPublicReadHeaders(w, "application/json")
	_ = json.NewEncoder(w).Encode(s.Hub.ClusterNodes())
}

// handleBootstrap returns newline-separated healthy ingest URLs (plain text) for
// lightweight HTTPS bootstrap or curl diagnostics.
func (s *HTTPServer) handleBootstrap(w http.ResponseWriter, _ *http.Request) {
	setPublicReadHeaders(w, "text/plain; charset=utf-8")
	urls := s.Hub.HealthyIngestURLs(0)
	_, _ = fmt.Fprintln(w, strings.Join(urls, "\n"))
}

func (s *HTTPServer) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	acc, dup, psent, pdrop, stCnt := s.Hub.Stats()
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	_, _ = fmt.Fprintf(w,
		"mknet_samples_accepted_total %d\n"+
			"mknet_samples_deduped_total %d\n"+
			"mknet_peer_replicated_total %d\n"+
			"mknet_peer_dropped_total %d\n"+
			"mknet_active_stations %d\n"+
			"mknet_connected_peers %d\n",
		acc, dup, psent, pdrop, stCnt, s.Hub.PeerCount())
}

// handleESPStream handles persistent WSS/WS binary streams from ESP32 stations.
// Method B: pushes MKNET_MSG_CLUSTER_LIST on connect AND live whenever servers join/leave!
func (s *HTTPServer) handleESPStream(w http.ResponseWriter, r *http.Request) {
	conn, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}
	defer conn.Close()

	// Push initial live healthy cluster ingest URLs immediately upon connect
	lastTopoVer := s.Hub.TopologyVersion()
	if listFrame := s.Hub.ClusterIngestListFrame(); listFrame != nil {
		_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_ = conn.WriteBinary(listFrame)
	}

	ackEvery := s.AckEveryN
	if ackEvery == 0 {
		ackEvery = 10
	}

	var rxBuf [4096]byte
	var ackBuf [proto.MKNetHeaderSize]byte
	var frame proto.MKNetFrame
	var sinceAck uint32

	for {
		_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
		op, payload, err := conn.ReadFrame(rxBuf[:])
		if err != nil {
			return
		}
		if op != ws.OpBinary {
			continue
		}

		// Support both single 32-byte frames and coalesced multi-frame batches (e.g. 12 x 32 B = 384 B)
		for off := 0; off+proto.MKNetHeaderSize <= len(payload); {
			extraLen := int(payload[off+3])
			frameLen := proto.MKNetHeaderSize + extraLen
			if off+frameLen > len(payload) {
				break
			}
			slice := payload[off : off+frameLen]
			off += frameLen

			if err := proto.DecodeMKNet(slice, &frame); err != nil {
				break
			}

			switch frame.MsgType {
			case proto.MsgSample:
				s.Hub.Ingest(&frame, slice, "wss", 0, s.Hub.DefaultTTL())
				sinceAck++
				if sinceAck >= ackEvery || (frame.Flags&proto.FlagAckReq) != 0 {
					n := proto.EncodeAck(ackBuf[:], proto.MsgAck, frame.StationID,
						frame.SessionID, frame.SeqNo, frame.EspTsUs, time.Now().UTC().UnixMicro())
					_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
					if err := conn.WriteBinary(ackBuf[:n]); err != nil {
						return
					}
					sinceAck = 0

					// Live push updated cluster directory if any server joined or left!
					if curVer := s.Hub.TopologyVersion(); curVer != lastTopoVer {
						lastTopoVer = curVer
						if lf := s.Hub.ClusterIngestListFrameForStation(frame.StationID); lf != nil {
							_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
							if err := conn.WriteBinary(lf); err != nil {
								return
							}
						}
					}
				}

			case proto.MsgTimeSyncReq:
				n := proto.EncodeAck(ackBuf[:], proto.MsgTimeSyncResp, frame.StationID,
					frame.SessionID, frame.SeqNo, frame.EspTsUs, time.Now().UTC().UnixMicro())
				_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
				if err := conn.WriteBinary(ackBuf[:n]); err != nil {
					return
				}
			}
		}
	}
}

// handlePeerIngest accepts full-duplex Server <-> Server replication & gossip links.
func (s *HTTPServer) handlePeerIngest(w http.ResponseWriter, r *http.Request) {
	if s.PeerToken != "" {
		if r.Header.Get("Authorization") != "Bearer "+s.PeerToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
	}

	peerNode := r.Header.Get("X-MKNet-Node")
	peerURL := r.Header.Get("X-MKNet-Peer-URL")
	conn, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}
	defer conn.Close()

	log.Printf("[Mesh:%s] Inbound full-duplex peer connected <- node=%s (%s)",
		s.Hub.NodeID(), peerNode, conn.RemoteAddr())

	s.Hub.ServePeerConn(context.Background(), peerNode, peerURL, conn)
}

// handleSubscribe streams live deduplicated MK-Net binary frames to downstream apps.
func (s *HTTPServer) handleSubscribe(w http.ResponseWriter, r *http.Request) {
	conn, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}
	defer conn.Close()

	ch, unsub := s.Hub.Subscribe(1024)
	defer unsub()

	done := make(chan struct{})
	go func() {
		defer close(done)
		var tmp [64]byte
		for {
			if _, _, err := conn.ReadFrame(tmp[:]); err != nil {
				return
			}
		}
	}()

	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-done:
			return
		case <-keepalive.C:
			_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if err := conn.WriteFrame(ws.OpPing, nil); err != nil {
				return
			}
		case raw := <-ch:
			_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if err := conn.WriteBinary(raw); err != nil {
				return
			}
		}
	}
}

// ParsePeerList splits comma-separated seed/peer URLs cleanly.
func ParsePeerList(csv string) []string {
	if strings.TrimSpace(csv) == "" {
		return nil
	}
	parts := strings.Split(csv, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}
