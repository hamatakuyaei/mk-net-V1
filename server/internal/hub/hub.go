// Package hub implements the MK-Net N-server distributed station hub:
//   - O(1) 64-bit sliding sequence deduplication per (station_id, session_id, seq_no)
//   - Multi-hop split-horizon replication with TTL (supports arbitrary N-node meshes/rings/stars with zero loops)
//   - Full-duplex Server <-> Server WebSocket links (works even if volunteer nodes are behind NAT!)
//   - Bounded-degree self-healing gossip peer discovery (--seeds + --max-peers)
//   - Live cluster endpoint list generation for zero-reflash ESP32 failover
package hub

import (
	"context"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"mknet-ingest/internal/proto"
	"mknet-ingest/internal/ws"
)

const (
	RingBufferSamples = 6000 // 60 seconds @ 100 Hz per station (~240 KB)
	pgaWindowSamples  = 1000 // 10 seconds @ 100 Hz for MaxPGAGal10s summary
	dedupWindowSize   = 64
	nodeStaleAfter    = 20 * time.Second
)

// Config configures a Hub instance inside an N-server MK-Net cluster.
type Config struct {
	NodeID             string
	AdvertisePeerURL   string        // Reachable ws:// or wss:// /v1/mknet URL for peer sync (optional if behind NAT)
	AdvertiseIngestURL string        // Reachable wss://.../v1/mknet URL for ESP32 clients (optional)
	PeerToken          string        // Shared secret for peer-to-peer links
	MaxPeers           int           // Bounded mesh degree (default 4; keeps bandwidth O(1) as N grows!)
	DefaultTTL         uint8         // Max replication hops (default 4; reaches 50+ node meshes)
	GossipInterval     time.Duration // Membership gossip period (default 2s)
}

// SampleRecord is a timestamped 3-axis strong-motion observation stored in the ring buffer.
type SampleRecord struct {
	ServerUTCUs int64
	SeqNo       uint32
	EspTsUs     uint32
	AccelXUg    int32
	AccelYUg    int32
	AccelZUg    int32
	StatusFlags uint16
	Flags       uint8
}

// StationSnapshot is a JSON-serializable summary for /v1/stations monitoring.
type StationSnapshot struct {
	StationID    uint32  `json:"station_id"`
	StationHex   string  `json:"station_hex"`
	SessionID    uint16  `json:"session_id"`
	LastSeqNo    uint32  `json:"last_seq_no"`
	Transport    string  `json:"transport"`
	Accepted     uint64  `json:"accepted_samples"`
	Duplicates   uint64  `json:"deduped_samples"`
	LastPGAGal   float64 `json:"last_pga_gal"`
	MaxPGAGal10s float64 `json:"max_pga_gal_10s"`
	LastSeenMs   int64   `json:"last_seen_ms_ago"`
}

// ClusterNode describes one server node discovered via gossip across the N-node cluster.
type ClusterNode struct {
	NodeID        string `json:"node_id"`
	PeerURL       string `json:"peer_url,omitempty"`
	IngestURL     string `json:"ingest_url,omitempty"`
	Stations      int    `json:"stations"`
	ConnectedPeer bool   `json:"connected_peer"`
	UpdatedMs     int64  `json:"updated_ms"`
}

type stationState struct {
	mu           sync.Mutex
	stationID    uint32
	sessionID    uint16
	hasSeq       bool
	maxSeq       uint32
	dedupBitmap  uint64
	transport    string
	accepted     uint64
	duplicates   uint64
	lastSeenUnix int64
	lastPGAGal   float64
	ringIdx      int
	ringCount    int
	ring         [RingBufferSamples]SampleRecord
}

func (s *stationState) checkAndMarkDedup(sessionID uint16, seqNo uint32) bool {
	if !s.hasSeq || s.sessionID != sessionID {
		s.sessionID = sessionID
		s.hasSeq = true
		s.maxSeq = seqNo
		s.dedupBitmap = 1
		return true
	}

	diff := int32(seqNo - s.maxSeq)
	if diff == 0 {
		return false
	}
	if diff > 0 {
		shift := uint32(diff)
		if shift >= dedupWindowSize {
			s.dedupBitmap = 1
		} else {
			s.dedupBitmap = (s.dedupBitmap << shift) | 1
		}
		s.maxSeq = seqNo
		return true
	}

	age := uint32(-diff)
	if age >= dedupWindowSize {
		return false
	}
	bit := uint64(1) << age
	if (s.dedupBitmap & bit) != 0 {
		return false
	}
	s.dedupBitmap |= bit
	return true
}

type peerSession struct {
	id       uint64
	remoteID string
	peerURL  string
	ch       chan []byte
}

// Hub coordinates stations, downstream subscribers, and the N-server gossip mesh.
type Hub struct {
	cfg Config

	mu       sync.RWMutex
	stations map[uint32]*stationState

	subMu       sync.RWMutex
	subscribers map[chan []byte]struct{}

	peerMu        sync.RWMutex
	peers         map[uint64]*peerSession
	dialingURLs   map[string]bool
	knownNodes    map[string]ClusterNode
	nextPeerSeqID atomic.Uint64
	topoVersion   atomic.Uint64
	clusterCtx    context.Context

	totalAccepted atomic.Uint64
	totalDuped    atomic.Uint64
	totalPeerSent atomic.Uint64
	totalPeerDrop atomic.Uint64
}

// New creates a new Hub with sensible N-server cluster defaults.
func New(nodeID string) *Hub {
	return NewWithConfig(Config{NodeID: nodeID})
}

// NewWithConfig creates a configured N-server Hub.
func NewWithConfig(cfg Config) *Hub {
	if cfg.NodeID == "" {
		cfg.NodeID = "mknet-node"
	}
	if cfg.MaxPeers <= 0 {
		cfg.MaxPeers = 4
	}
	if cfg.DefaultTTL == 0 {
		cfg.DefaultTTL = 4
	}
	if cfg.GossipInterval <= 0 {
		cfg.GossipInterval = 2 * time.Second
	}
	h := &Hub{
		cfg:         cfg,
		stations:    make(map[uint32]*stationState, 64),
		subscribers: make(map[chan []byte]struct{}),
		peers:       make(map[uint64]*peerSession),
		dialingURLs: make(map[string]bool),
		knownNodes:  make(map[string]ClusterNode),
		clusterCtx:  context.Background(),
	}
	h.topoVersion.Store(1)
	return h
}

func (h *Hub) NodeID() string          { return h.cfg.NodeID }
func (h *Hub) DefaultTTL() uint8       { return h.cfg.DefaultTTL }
func (h *Hub) PeerToken() string       { return h.cfg.PeerToken }
func (h *Hub) TopologyVersion() uint64 { return h.topoVersion.Load() }

// StartCluster attaches a lifecycle context for background auto-discovery, dialing, and stale-node pruning.
func (h *Hub) StartCluster(ctx context.Context) {
	h.peerMu.Lock()
	h.clusterCtx = ctx
	h.peerMu.Unlock()

	go func() {
		ticker := time.NewTicker(h.cfg.GossipInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				h.pruneStaleNodes()
			}
		}
	}()
}

func (h *Hub) pruneStaleNodes() {
	nowMs := time.Now().UTC().UnixMilli()
	pruned := false
	h.peerMu.Lock()
	for id, n := range h.knownNodes {
		if nowMs-n.UpdatedMs > nodeStaleAfter.Milliseconds() {
			delete(h.knownNodes, id)
			pruned = true
		}
	}
	h.peerMu.Unlock()
	if pruned {
		h.topoVersion.Add(1)
	}
}

func (h *Hub) getOrCreateStation(stationID uint32) *stationState {
	h.mu.RLock()
	st, ok := h.stations[stationID]
	h.mu.RUnlock()
	if ok {
		return st
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if st, ok = h.stations[stationID]; ok {
		return st
	}
	st = &stationState{stationID: stationID}
	h.stations[stationID] = st
	return st
}

// Ingest processes one MK-Net binary SAMPLE frame with O(1) deduplication and
// multi-hop split-horizon replication across arbitrary N-server topologies.
//   - sourcePeerID == 0 for locally ingested ESP32 frames (WSS or ULDP/UDP)
//   - sourcePeerID != 0 for frames received from a peer session (excluded from re-forward)
//   - ttl controls remaining replication hops (0 disables forwarding)
func (h *Hub) Ingest(f *proto.MKNetFrame, raw []byte, transport string, sourcePeerID uint64, ttl uint8) bool {
	if f.MsgType != proto.MsgSample {
		return false
	}

	nowUs := time.Now().UTC().UnixMicro()
	st := h.getOrCreateStation(f.StationID)

	gx := float64(f.AccelXUg) * 9.80665e-4
	gy := float64(f.AccelYUg) * 9.80665e-4
	gz := float64(f.AccelZUg) * 9.80665e-4
	pgaGal := math.Sqrt(gx*gx + gy*gy + gz*gz)

	st.mu.Lock()
	if !st.checkAndMarkDedup(f.SessionID, f.SeqNo) {
		st.duplicates++
		st.mu.Unlock()
		h.totalDuped.Add(1)
		return false
	}

	st.transport = transport
	st.accepted++
	st.lastSeenUnix = nowUs
	st.lastPGAGal = pgaGal
	st.ring[st.ringIdx] = SampleRecord{
		ServerUTCUs: nowUs,
		SeqNo:       f.SeqNo,
		EspTsUs:     f.EspTsUs,
		AccelXUg:    f.AccelXUg,
		AccelYUg:    f.AccelYUg,
		AccelZUg:    f.AccelZUg,
		StatusFlags: f.StatusFlags,
		Flags:       f.Flags,
	}
	st.ringIdx = (st.ringIdx + 1) % RingBufferSamples
	if st.ringCount < RingBufferSamples {
		st.ringCount++
	}
	st.mu.Unlock()

	h.totalAccepted.Add(1)

	if len(raw) > 0 {
		h.fanoutAndReplicate(raw, sourcePeerID, ttl)
	}
	return true
}

func (h *Hub) fanoutAndReplicate(raw []byte, sourcePeerID uint64, ttl uint8) {
	// 1. Downstream real-time subscribers (/v1/subscribe)
	h.subMu.RLock()
	hasSubs := len(h.subscribers) > 0
	if hasSubs {
		cp := make([]byte, len(raw))
		copy(cp, raw)
		for ch := range h.subscribers {
			select {
			case ch <- cp:
			default:
			}
		}
	}
	h.subMu.RUnlock()

	// 2. Multi-hop split-horizon replication to all peers except sourcePeerID
	if ttl == 0 {
		return
	}

	h.peerMu.RLock()
	if len(h.peers) > 0 {
		var env []byte
		for id, ps := range h.peers {
			if id == sourcePeerID {
				continue // Split-horizon: never bounce back to sender
			}
			if env == nil {
				env = proto.EncodePeerFrame(ttl-1, raw)
			}
			select {
			case ps.ch <- env:
				h.totalPeerSent.Add(1)
			default:
				h.totalPeerDrop.Add(1)
			}
		}
	}
	h.peerMu.RUnlock()
}

// Subscribe registers a non-blocking real-time binary feed channel.
func (h *Hub) Subscribe(bufSize int) (chan []byte, func()) {
	if bufSize < 16 {
		bufSize = 16
	}
	ch := make(chan []byte, bufSize)
	h.subMu.Lock()
	h.subscribers[ch] = struct{}{}
	h.subMu.Unlock()

	return ch, func() {
		h.subMu.Lock()
		delete(h.subscribers, ch)
		h.subMu.Unlock()
	}
}

// Stats returns aggregate counters for metrics/monitoring.
func (h *Hub) Stats() (accepted, duped, peerSent, peerDrop uint64, stationCount int) {
	h.mu.RLock()
	stationCount = len(h.stations)
	h.mu.RUnlock()
	return h.totalAccepted.Load(), h.totalDuped.Load(),
		h.totalPeerSent.Load(), h.totalPeerDrop.Load(), stationCount
}

// PeerCount returns the number of currently active full-duplex peer links.
func (h *Hub) PeerCount() int {
	h.peerMu.RLock()
	defer h.peerMu.RUnlock()
	return len(h.peers)
}

// Snapshots returns sorted station status summaries.
func (h *Hub) Snapshots() []StationSnapshot {
	nowUs := time.Now().UTC().UnixMicro()
	h.mu.RLock()
	list := make([]*stationState, 0, len(h.stations))
	for _, st := range h.stations {
		list = append(list, st)
	}
	h.mu.RUnlock()

	out := make([]StationSnapshot, 0, len(list))
	for _, st := range list {
		st.mu.Lock()
		maxPGA := st.lastPGAGal
		scan := st.ringCount
		if scan > pgaWindowSamples {
			scan = pgaWindowSamples
		}
		for i := 0; i < scan; i++ {
			idx := (st.ringIdx - 1 - i + RingBufferSamples) % RingBufferSamples
			r := &st.ring[idx]
			gx := float64(r.AccelXUg) * 9.80665e-4
			gy := float64(r.AccelYUg) * 9.80665e-4
			gz := float64(r.AccelZUg) * 9.80665e-4
			g := math.Sqrt(gx*gx + gy*gy + gz*gz)
			if g > maxPGA {
				maxPGA = g
			}
		}
		out = append(out, StationSnapshot{
			StationID:    st.stationID,
			StationHex:   formatHex32(st.stationID),
			SessionID:    st.sessionID,
			LastSeqNo:    st.maxSeq,
			Transport:    st.transport,
			Accepted:     st.accepted,
			Duplicates:   st.duplicates,
			LastPGAGal:   math.Round(st.lastPGAGal*100) / 100,
			MaxPGAGal10s: math.Round(maxPGA*100) / 100,
			LastSeenMs:   (nowUs - st.lastSeenUnix) / 1000,
		})
		st.mu.Unlock()
	}

	sort.Slice(out, func(i, j int) bool { return out[i].StationID < out[j].StationID })
	return out
}

// RecentWaveform returns up to maxSamples most recent samples for stationID in chronological order.
// Used by /v1/waveform to serve instant live waveforms before Hugging Face hourly uploads.
func (h *Hub) RecentWaveform(stationID uint32, maxSamples int) ([]SampleRecord, bool) {
	if maxSamples <= 0 || maxSamples > RingBufferSamples {
		maxSamples = RingBufferSamples
	}

	h.mu.RLock()
	st, ok := h.stations[stationID]
	h.mu.RUnlock()
	if !ok {
		return nil, false
	}

	st.mu.Lock()
	defer st.mu.Unlock()

	n := st.ringCount
	if n > maxSamples {
		n = maxSamples
	}
	out := make([]SampleRecord, n)
	start := (st.ringIdx - n + RingBufferSamples) % RingBufferSamples
	for i := 0; i < n; i++ {
		out[i] = st.ring[(start+i)%RingBufferSamples]
	}
	return out, true
}

func formatHex32(v uint32) string {
	const hex = "0123456789ABCDEF"
	var b [10]byte
	b[0], b[1] = '0', 'x'
	for i := 0; i < 8; i++ {
		b[9-i] = hex[v&0xF]
		v >>= 4
	}
	return string(b[:])
}

// --------------------------------------------------------------------------
// N-Server Full-Duplex Peer Mesh & Dynamic Gossip Discovery
// --------------------------------------------------------------------------

// AddSeed connects outbound to a seed/peer node (ws:// or wss://) with automatic
// reconnection and full-duplex replication + gossip membership discovery.
func (h *Hub) AddSeed(ctx context.Context, peerURL string) {
	peerURL = strings.TrimSpace(peerURL)
	if peerURL == "" || peerURL == h.cfg.AdvertisePeerURL {
		return
	}

	h.peerMu.Lock()
	if h.dialingURLs[peerURL] {
		h.peerMu.Unlock()
		return
	}
	h.dialingURLs[peerURL] = true
	h.peerMu.Unlock()

	go h.runOutboundPeerLoop(ctx, peerURL)
}

func (h *Hub) runOutboundPeerLoop(ctx context.Context, peerURL string) {
	backoff := 150 * time.Millisecond
	for {
		if ctx.Err() != nil {
			return
		}

		hdr := make(http.Header)
		if h.cfg.PeerToken != "" {
			hdr.Set("Authorization", "Bearer "+h.cfg.PeerToken)
		}
		hdr.Set("X-MKNet-Role", "peer")
		hdr.Set("X-MKNet-Node", h.cfg.NodeID)
		if h.cfg.AdvertisePeerURL != "" {
			hdr.Set("X-MKNet-Peer-URL", h.cfg.AdvertisePeerURL)
		}

		conn, err := ws.Dial(ctx, peerURL, hdr)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff < 5*time.Second {
				backoff *= 2
			}
			continue
		}

		log.Printf("[Mesh:%s] Outbound full-duplex peer connected -> %s", h.cfg.NodeID, peerURL)
		backoff = 150 * time.Millisecond

		h.ServePeerConn(ctx, "", peerURL, conn)
		_ = conn.Close()

		select {
		case <-ctx.Done():
			return
		case <-time.After(300 * time.Millisecond):
		}
	}
}

// ServePeerConn runs a full-duplex Server <-> Server replication + gossip session
// over an already-upgraded or dialed WebSocket connection (inbound or outbound).
func (h *Hub) ServePeerConn(ctx context.Context, remoteNodeID, peerURL string, conn *ws.Conn) {
	ps := &peerSession{
		id:       h.nextPeerSeqID.Add(1),
		remoteID: remoteNodeID,
		peerURL:  peerURL,
		ch:       make(chan []byte, 4096),
	}

	h.peerMu.Lock()
	h.peers[ps.id] = ps
	h.peerMu.Unlock()

	defer func() {
		h.peerMu.Lock()
		delete(h.peers, ps.id)
		h.peerMu.Unlock()
	}()

	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Enqueue immediate initial gossip frame so both sides learn cluster topology right away
	if gFrame := h.buildGossipFrame(); gFrame != nil {
		select {
		case ps.ch <- gFrame:
		default:
		}
	}

	// Writer goroutine: pumps replicated frames + periodic membership gossip + pings
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		gossipTicker := time.NewTicker(h.cfg.GossipInterval)
		pingTicker := time.NewTicker(10 * time.Second)
		defer gossipTicker.Stop()
		defer pingTicker.Stop()

		for {
			select {
			case <-sessCtx.Done():
				return
			case <-gossipTicker.C:
				if gf := h.buildGossipFrame(); gf != nil {
					_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
					if err := conn.WriteBinary(gf); err != nil {
						cancel()
						return
					}
				}
			case <-pingTicker.C:
				_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
				if err := conn.WriteFrame(ws.OpPing, nil); err != nil {
					cancel()
					return
				}
			case msg := <-ps.ch:
				_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
				if err := conn.WriteBinary(msg); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// Reader loop: processes incoming multi-hop peer samples + gossip membership updates
	var rxBuf [8192]byte
	var frame proto.MKNetFrame
	for {
		_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
		op, payload, err := conn.ReadFrame(rxBuf[:])
		if err != nil {
			cancel()
			break
		}
		if op != ws.OpBinary || len(payload) < 4 {
			continue
		}

		msgType := payload[1] & 0x0F
		switch msgType {
		case proto.MsgPeerFrame:
			ttl, rawSample, err := proto.DecodePeerFrame(payload)
			if err != nil {
				continue
			}
			if err := proto.DecodeMKNet(rawSample, &frame); err != nil {
				continue
			}
			h.Ingest(&frame, rawSample, "peer", ps.id, ttl)

		case proto.MsgSample:
			// Backward-compatible direct raw sample over peer link
			if err := proto.DecodeMKNet(payload, &frame); err == nil {
				h.Ingest(&frame, payload, "peer", ps.id, h.cfg.DefaultTTL-1)
			}

		case proto.MsgPeerGossip:
			_, blob, err := proto.DecodeControlBlob(payload)
			if err == nil {
				h.mergeGossip(ps, blob)
			}
		}
	}

	_ = conn.Close()
	wg.Wait()
}

func (h *Hub) selfNode() ClusterNode {
	h.mu.RLock()
	stCnt := len(h.stations)
	h.mu.RUnlock()
	return ClusterNode{
		NodeID:        h.cfg.NodeID,
		PeerURL:       h.cfg.AdvertisePeerURL,
		IngestURL:     h.cfg.AdvertiseIngestURL,
		Stations:      stCnt,
		ConnectedPeer: true,
		UpdatedMs:     time.Now().UTC().UnixMilli(),
	}
}

func (h *Hub) buildGossipFrame() []byte {
	nodes := h.ClusterNodes()
	b, err := json.Marshal(nodes)
	if err != nil || len(b) > 7500 {
		return nil
	}
	return proto.EncodeControlBlob(proto.MsgPeerGossip, b)
}

func (h *Hub) mergeGossip(from *peerSession, blob []byte) {
	var incoming []ClusterNode
	if err := json.Unmarshal(blob, &incoming); err != nil {
		return
	}

	nowMs := time.Now().UTC().UnixMilli()
	var toDial []string
	topoChanged := false

	h.peerMu.Lock()
	for _, n := range incoming {
		if n.NodeID == "" || n.NodeID == h.cfg.NodeID {
			continue
		}
		if nowMs-n.UpdatedMs > nodeStaleAfter.Milliseconds() {
			continue
		}
		cur, exists := h.knownNodes[n.NodeID]
		if !exists || n.UpdatedMs > cur.UpdatedMs {
			if !exists || cur.IngestURL != n.IngestURL || cur.PeerURL != n.PeerURL {
				topoChanged = true
			}
			h.knownNodes[n.NodeID] = n
		}
		// Record remote ID if this peer link was dialed anonymously via seed URL
		if from.remoteID == "" && from.peerURL != "" && n.PeerURL == from.peerURL {
			from.remoteID = n.NodeID
		}
	}

	// Self-healing bounded-degree auto-dial: connect to newly discovered peers if under MaxPeers
	if len(h.peers) < h.cfg.MaxPeers {
		connectedIDs := make(map[string]bool, len(h.peers))
		connectedURLs := make(map[string]bool, len(h.peers))
		for _, p := range h.peers {
			if p.remoteID != "" {
				connectedIDs[p.remoteID] = true
			}
			if p.peerURL != "" {
				connectedURLs[p.peerURL] = true
			}
		}

		for _, n := range h.knownNodes {
			if len(h.peers)+len(toDial) >= h.cfg.MaxPeers {
				break
			}
			if n.PeerURL == "" || n.PeerURL == h.cfg.AdvertisePeerURL {
				continue
			}
			if connectedIDs[n.NodeID] || connectedURLs[n.PeerURL] || h.dialingURLs[n.PeerURL] {
				continue
			}
			// Lexicographic tie-break prevents duplicate simultaneous dials while ensuring mesh connectivity
			if h.cfg.NodeID < n.NodeID || len(h.peers) < 2 {
				h.dialingURLs[n.PeerURL] = true
				toDial = append(toDial, n.PeerURL)
			}
		}
	}
	ctx := h.clusterCtx
	h.peerMu.Unlock()

	if topoChanged {
		h.topoVersion.Add(1)
	}

	for _, u := range toDial {
		log.Printf("[Mesh:%s] Gossip discovered peer -> auto-dialing %s", h.cfg.NodeID, u)
		go h.runOutboundPeerLoop(ctx, u)
	}
}

// ClusterNodes returns all healthy nodes in the N-server MK-Net cluster (including self).
func (h *Hub) ClusterNodes() []ClusterNode {
	nowMs := time.Now().UTC().UnixMilli()
	self := h.selfNode()
	pruned := false

	h.peerMu.Lock()
	connectedIDs := make(map[string]bool, len(h.peers))
	for _, p := range h.peers {
		if p.remoteID != "" {
			connectedIDs[p.remoteID] = true
		}
	}
	out := make([]ClusterNode, 0, len(h.knownNodes)+1)
	out = append(out, self)
	for id, n := range h.knownNodes {
		if nowMs-n.UpdatedMs > nodeStaleAfter.Milliseconds() {
			delete(h.knownNodes, id)
			pruned = true
			continue
		}
		n.ConnectedPeer = connectedIDs[id]
		out = append(out, n)
	}
	h.peerMu.Unlock()

	if pruned {
		h.topoVersion.Add(1)
	}

	sort.Slice(out, func(i, j int) bool { return out[i].NodeID < out[j].NodeID })
	return out
}

// HealthyIngestURLs returns unique healthy server ingest URLs sorted by lightest station load,
// with deterministic stationID rotation among peer backups to prevent failover thundering herds.
func (h *Hub) HealthyIngestURLs(stationID uint32) []string {
	nodes := h.ClusterNodes()
	// Sort by ascending station load first, then NodeID for deterministic ordering
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].Stations != nodes[j].Stations {
			return nodes[i].Stations < nodes[j].Stations
		}
		return nodes[i].NodeID < nodes[j].NodeID
	})

	seen := make(map[string]bool, len(nodes))
	urls := make([]string, 0, len(nodes))
	for _, n := range nodes {
		if n.IngestURL != "" && !seen[n.IngestURL] {
			seen[n.IngestURL] = true
			urls = append(urls, n.IngestURL)
		}
	}

	// Deterministic rotation by stationID spreads ESP32 failover evenly across N servers
	if len(urls) > 1 && stationID != 0 {
		shift := int(stationID % uint32(len(urls)))
		if shift > 0 {
			rotated := make([]string, len(urls))
			copy(rotated, urls[shift:])
			copy(rotated[len(urls)-shift:], urls[:shift])
			urls = rotated
		}
	}
	return urls
}

// ClusterIngestListFrame builds a compact binary MKNET_MSG_CLUSTER_LIST frame
// containing newline-separated healthy ingest URLs (optionally rotated by stationID).
func (h *Hub) ClusterIngestListFrame() []byte {
	return h.ClusterIngestListFrameForStation(0)
}

func (h *Hub) ClusterIngestListFrameForStation(stationID uint32) []byte {
	urls := h.HealthyIngestURLs(stationID)
	if len(urls) == 0 {
		return nil
	}
	return proto.EncodeControlBlob(proto.MsgClusterList, []byte(strings.Join(urls, "\n")))
}
