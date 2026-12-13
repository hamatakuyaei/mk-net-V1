package hub_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mknet-ingest/internal/hub"
	"mknet-ingest/internal/proto"
	"mknet-ingest/internal/transport"
	"mknet-ingest/internal/ws"
)

func TestDeduplicationAndSessionReset(t *testing.T) {
	h := hub.New("node-test")
	var raw [proto.MKNetHeaderSize]byte

	send := func(sid uint16, seq uint32) bool {
		f := proto.MKNetFrame{
			MsgType:   proto.MsgSample,
			StationID: 0x4D4B0001,
			SessionID: sid,
			SeqNo:     seq,
			AccelZUg:  1000000,
		}
		n, _ := proto.EncodeMKNet(raw[:], &f)
		return h.Ingest(&f, raw[:n], "wss", 0, 4)
	}

	if !send(1, 10) || !send(1, 11) || !send(1, 13) {
		t.Fatal("new samples must be accepted")
	}
	if send(1, 11) || send(1, 13) {
		t.Fatal("duplicate samples must be rejected")
	}
	if !send(1, 12) {
		t.Fatal("missing out-of-order sample #12 must be accepted")
	}
	if send(1, 12) {
		t.Fatal("second copy of #12 must be rejected")
	}
	if !send(2, 1) {
		t.Fatal("new session after reboot must be accepted")
	}

	acc, dup, _, _, stCnt := h.Stats()
	if acc != 5 || dup != 3 || stCnt != 1 {
		t.Fatalf("unexpected stats: acc=%d dup=%d stations=%d", acc, dup, stCnt)
	}
}

func TestFiveNodeGossipMeshAndFailover(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	const numNodes = 5
	hubs := make([]*hub.Hub, numNodes)
	srvs := make([]*httptest.Server, numNodes)
	wsURLs := make([]string, numNodes)

	// Start 5 independent mknet-ingest servers on unified endpoint /v1/mknet
	for i := 0; i < numNodes; i++ {
		nodeID := fmt.Sprintf("mknet-node-%d", i+1)
		// Start HTTP listener first so we know each node's real URL
		muxHolder := &transport.HTTPServer{PeerToken: "mknet-cluster-secret", AckEveryN: 10}
		srvs[i] = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			muxHolder.Handler().ServeHTTP(w, r)
		}))
		defer srvs[i].Close()

		wsURLs[i] = "ws" + strings.TrimPrefix(srvs[i].URL, "http") + "/v1/mknet"
		hubs[i] = hub.NewWithConfig(hub.Config{
			NodeID:             nodeID,
			AdvertisePeerURL:   wsURLs[i],
			AdvertiseIngestURL: wsURLs[i],
			PeerToken:          "mknet-cluster-secret",
			MaxPeers:           3, // Bounded degree < N-1 to prove multi-hop + gossip mesh!
			DefaultTTL:         4,
			GossipInterval:     120 * time.Millisecond,
		})
		hubs[i].StartCluster(ctx)
		muxHolder.Hub = hubs[i]
	}

	// Nodes 2..5 ONLY know Node 1 as their single seed!
	// Gossip discovery automatically spreads membership across all 5 nodes.
	for i := 1; i < numNodes; i++ {
		hubs[i].AddSeed(ctx, wsURLs[0])
	}

	// Wait until all 5 nodes discover the full 5-node cluster via gossip
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		allDiscovered := true
		for i := 0; i < numNodes; i++ {
			if len(hubs[i].ClusterNodes()) < numNodes {
				allDiscovered = false
				break
			}
		}
		if allDiscovered {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	for i := 0; i < numNodes; i++ {
		if got := len(hubs[i].ClusterNodes()); got != numNodes {
			t.Fatalf("node %d discovered %d nodes, want %d", i+1, got, numNodes)
		}
	}

	// Connect downstream subscriber to Node 5 via unified endpoint (/v1/mknet?role=subscriber)
	subConn, err := ws.Dial(ctx, wsURLs[4]+"?role=subscriber", nil)
	if err != nil {
		t.Fatalf("subscriber dial node-5 failed: %v", err)
	}
	defer subConn.Close()

	// Phase 1: ESP32 connects to Node 2 on unified /v1/mknet (default role = station)
	espConn, err := ws.Dial(ctx, wsURLs[1], nil)
	if err != nil {
		t.Fatalf("ESP32 dial node-2 failed: %v", err)
	}

	// Verify Server pushes dynamic MKNET_MSG_CLUSTER_LIST containing all 5 healthy URLs!
	var rxBuf [4096]byte
	_ = espConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, listRaw, err := espConn.ReadFrame(rxBuf[:])
	if err != nil {
		t.Fatalf("expected initial cluster list frame, got err=%v", err)
	}
	mtype, listBlob, err := proto.DecodeControlBlob(listRaw)
	if err != nil || mtype != proto.MsgClusterList {
		t.Fatalf("unexpected initial control frame: type=%d err=%v", mtype, err)
	}
	advertised := strings.Split(strings.TrimSpace(string(listBlob)), "\n")
	if len(advertised) != numNodes {
		t.Fatalf("expected %d cluster ingest URLs pushed to ESP32, got %d (%v)", numNodes, len(advertised), advertised)
	}

	// Stream samples #1..40 into Node 2 -> multi-hop replicates to ALL 5 nodes!
	var txBuf [proto.MKNetMaxFrameSize]byte
	for seq := uint32(1); seq <= 40; seq++ {
		f := proto.MKNetFrame{
			MsgType:   proto.MsgSample,
			Flags:     proto.FlagAckReq,
			StationID: 0x4D4B0505,
			SessionID: 0x2026,
			SeqNo:     seq,
			EspTsUs:   seq * 10000,
			AccelZUg:  1000000,
			Extra:     []byte{0xAA, 0xBB},
		}
		n, _ := proto.EncodeMKNet(txBuf[:], &f)
		if err := espConn.WriteBinary(txBuf[:n]); err != nil {
			t.Fatalf("ESP32 write to node-2 failed: %v", err)
		}
		_, ackRaw, err := espConn.ReadFrame(rxBuf[:])
		if err != nil {
			t.Fatalf("ESP32 read ACK from node-2 failed: %v", err)
		}
		var af proto.MKNetFrame
		if err := proto.DecodeMKNet(ackRaw, &af); err != nil || af.MsgType != proto.MsgAck || af.SeqNo != seq {
			t.Fatalf("bad ACK: %+v err=%v", af, err)
		}
	}
	_ = espConn.Close()

	// Wait for multi-hop replication to reach all 5 nodes
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ok := true
		for i := 0; i < numNodes; i++ {
			acc, _, _, _, _ := hubs[i].Stats()
			if acc < 40 {
				ok = false
				break
			}
		}
		if ok {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for i := 0; i < numNodes; i++ {
		acc, _, _, _, _ := hubs[i].Stats()
		if acc != 40 {
			t.Fatalf("node %d has %d samples after multi-hop replication, want 40", i+1, acc)
		}
	}

	// Phase 2: Fail over ESP32 to dynamically discovered Node 5, replaying #36..40 + new #41..80!
	espFailover, err := ws.Dial(ctx, advertised[4], nil)
	if err != nil {
		t.Fatalf("ESP32 failover dial failed: %v", err)
	}
	defer espFailover.Close()
	// Drain initial cluster list push
	_, _, _ = espFailover.ReadFrame(rxBuf[:])

	for seq := uint32(36); seq <= 80; seq++ {
		fl := uint8(0)
		if seq <= 40 {
			fl = proto.FlagReplay
		}
		f := proto.MKNetFrame{
			MsgType:   proto.MsgSample,
			Flags:     fl,
			StationID: 0x4D4B0505,
			SessionID: 0x2026,
			SeqNo:     seq,
			EspTsUs:   seq * 10000,
			AccelZUg:  1000000,
		}
		n, _ := proto.EncodeMKNet(txBuf[:], &f)
		if err := espFailover.WriteBinary(txBuf[:n]); err != nil {
			t.Fatalf("failover write failed: %v", err)
		}
	}

	// Verify ALL 5 nodes converge to exactly 80 unique samples with zero loss!
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ok := true
		for i := 0; i < numNodes; i++ {
			acc, _, _, _, _ := hubs[i].Stats()
			if acc < 80 {
				ok = false
				break
			}
		}
		if ok {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for i := 0; i < numNodes; i++ {
		acc, _, _, _, _ := hubs[i].Stats()
		if acc != 80 {
			t.Fatalf("node %d converged to %d samples, want 80", i+1, acc)
		}
	}

	// Verify /v1/cluster HTTP JSON endpoint on Node 3
	resp, err := http.Get(srvs[2].URL + "/v1/cluster")
	if err != nil {
		t.Fatalf("GET /v1/cluster failed: %v", err)
	}
	defer resp.Body.Close()
	var cnodes []hub.ClusterNode
	if err := json.NewDecoder(resp.Body).Decode(&cnodes); err != nil || len(cnodes) != numNodes {
		t.Fatalf("unexpected /v1/cluster output: len=%d err=%v", len(cnodes), err)
	}

	// Verify subscriber on Node 5 received binary sample frames
	_ = subConn.SetReadDeadline(time.Now().Add(time.Second))
	op, subRaw, err := subConn.ReadFrame(rxBuf[:])
	if err != nil || op != ws.OpBinary {
		t.Fatalf("subscriber read failed: op=%d err=%v", op, err)
	}
	var sf proto.MKNetFrame
	if err := proto.DecodeMKNet(subRaw, &sf); err != nil || sf.StationID != 0x4D4B0505 {
		t.Fatalf("subscriber frame mismatch: %+v err=%v", sf, err)
	}
}

func TestMethodBLiveClusterPushAndSeedOutage(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	makeNode := func(id string) (*hub.Hub, *httptest.Server, string) {
		holder := &transport.HTTPServer{PeerToken: "sec", AckEveryN: 1}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			holder.Handler().ServeHTTP(w, r)
		}))
		u := "ws" + strings.TrimPrefix(srv.URL, "http") + "/v1/mknet"
		h := hub.NewWithConfig(hub.Config{
			NodeID:             id,
			AdvertisePeerURL:   u,
			AdvertiseIngestURL: u,
			PeerToken:          "sec",
			MaxPeers:           4,
			DefaultTTL:         4,
			GossipInterval:     80 * time.Millisecond,
		})
		h.StartCluster(ctx)
		holder.Hub = h
		return h, srv, u
	}

	// Step 1: Start ONLY Seed Node 1 and Node 2
	h1, s1, u1 := makeNode("node-1")
	h2, s2, _ := makeNode("node-2")
	defer s2.Close()
	h2.AddSeed(ctx, u1)

	// Wait for 2-node cluster
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && len(h1.ClusterNodes()) < 2 {
		time.Sleep(20 * time.Millisecond)
	}
	if len(h1.ClusterNodes()) != 2 {
		t.Fatalf("expected 2 nodes initially, got %d", len(h1.ClusterNodes()))
	}

	// Step 2: ESP32 connects ONLY to Seed Node 1 and receives initial 2-node list
	esp, err := ws.Dial(ctx, u1, nil)
	if err != nil {
		t.Fatalf("ESP dial seed node-1 failed: %v", err)
	}
	var rxBuf [4096]byte
	var txBuf [proto.MKNetMaxFrameSize]byte

	_ = esp.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, initRaw, err := esp.ReadFrame(rxBuf[:])
	if err != nil {
		t.Fatalf("initial cluster list read failed: %v", err)
	}
	mt, initBlob, err := proto.DecodeControlBlob(initRaw)
	if err != nil || mt != proto.MsgClusterList {
		t.Fatalf("expected MsgClusterList, got %d err=%v", mt, err)
	}
	if got := len(strings.Split(strings.TrimSpace(string(initBlob)), "\n")); got != 2 {
		t.Fatalf("expected 2 URLs initially, got %d", got)
	}

	// Step 3: While ESP32 stays connected, Node 3 and Node 4 dynamically join the cluster!
	h3, s3, _ := makeNode("node-3")
	h4, s4, _ := makeNode("node-4")
	defer s3.Close()
	defer s4.Close()
	h3.AddSeed(ctx, u1)
	h4.AddSeed(ctx, u1)

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && len(h1.ClusterNodes()) < 4 {
		time.Sleep(20 * time.Millisecond)
	}
	if len(h1.ClusterNodes()) != 4 {
		t.Fatalf("expected 4 nodes after dynamic join, got %d", len(h1.ClusterNodes()))
	}

	// Step 4: ESP32 sends samples #1..5 on EXISTING connection -> Node 1 LIVE-PUSHES updated 4-node list!
	var discoveredURLs []string
	for seq := uint32(1); seq <= 5; seq++ {
		f := proto.MKNetFrame{
			MsgType:   proto.MsgSample,
			Flags:     proto.FlagAckReq,
			StationID: 0x4D4B0042,
			SessionID: 0x9999,
			SeqNo:     seq,
			AccelZUg:  1000000,
		}
		n, _ := proto.EncodeMKNet(txBuf[:], &f)
		if err := esp.WriteBinary(txBuf[:n]); err != nil {
			t.Fatalf("write sample failed: %v", err)
		}
		// Read ACK (and check for live-pushed MsgClusterList right after!)
		for {
			_ = esp.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, raw, err := esp.ReadFrame(rxBuf[:])
			if err != nil {
				t.Fatalf("read failed: %v", err)
			}
			mtype := raw[1] & 0x0F
			if mtype == proto.MsgClusterList {
				_, blob, err := proto.DecodeControlBlob(raw)
				if err == nil {
					discoveredURLs = strings.Split(strings.TrimSpace(string(blob)), "\n")
				}
				break
			}
			if mtype == proto.MsgAck {
				// On first ACK after topology change, server immediately writes MsgClusterList next
				if seq == 1 {
					continue
				}
				break
			}
		}
	}
	if len(discoveredURLs) != 4 {
		t.Fatalf("expected live-pushed 4-node cluster list on active WS, got %d (%v)", len(discoveredURLs), discoveredURLs)
	}

	// Verify deterministic stationID rotation prevents thundering-herd failover
	uSt1 := h1.HealthyIngestURLs(0x4D4B0001)
	uSt2 := h1.HealthyIngestURLs(0x4D4B0002)
	if len(uSt1) != 4 || len(uSt2) != 4 || uSt1[0] == uSt2[0] {
		t.Fatalf("expected different primary failover order across stations: %v vs %v", uSt1, uSt2)
	}

	// Verify /v1/bootstrap plain-text endpoint
	resp, err := http.Get(s3.URL + "/v1/bootstrap")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/bootstrap failed: err=%v", err)
	}
	_ = resp.Body.Close()

	// Step 5: KILL Seed Node 1 completely! ESP32 fails over to a dynamically learned backup URL!
	_ = esp.Close()
	s1.Close()

	var backupURL string
	for _, u := range discoveredURLs {
		if u != u1 {
			backupURL = u
			break
		}
	}
	if backupURL == "" {
		t.Fatal("no backup URL discovered")
	}

	espBackup, err := ws.Dial(ctx, backupURL, nil)
	if err != nil {
		t.Fatalf("ESP32 failover to dynamically discovered %s failed: %v", backupURL, err)
	}
	defer espBackup.Close()
	_, _, _ = espBackup.ReadFrame(rxBuf[:]) // drain initial cluster list

	// Replay #4..5 + send #6..15 after seed outage
	for seq := uint32(4); seq <= 15; seq++ {
		f := proto.MKNetFrame{
			MsgType:   proto.MsgSample,
			StationID: 0x4D4B0042,
			SessionID: 0x9999,
			SeqNo:     seq,
			AccelZUg:  1000000,
		}
		n, _ := proto.EncodeMKNet(txBuf[:], &f)
		if err := espBackup.WriteBinary(txBuf[:n]); err != nil {
			t.Fatalf("backup write failed: %v", err)
		}
	}

	// Verify all 3 surviving nodes (Node 2, 3, 4) converge to exact 15 samples with ZERO loss!
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		a2, _, _, _, _ := h2.Stats()
		a3, _, _, _, _ := h3.Stats()
		a4, _, _, _, _ := h4.Stats()
		if a2 == 15 && a3 == 15 && a4 == 15 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for idx, h := range []*hub.Hub{h2, h3, h4} {
		acc, _, _, _, _ := h.Stats()
		if acc != 15 {
			t.Fatalf("surviving node %d has %d samples after seed outage, want 15", idx+2, acc)
		}
	}
}

func TestDirectULDPUDPIngest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	h := hub.New("node-udp")
	udpSrv := &transport.UDPServer{Hub: h, Addr: "127.0.0.1:19455"}
	go func() { _ = udpSrv.ListenAndServe(ctx) }()
	time.Sleep(50 * time.Millisecond)

	raddr, _ := net.ResolveUDPAddr("udp", "127.0.0.1:19455")
	c, err := net.DialUDP("udp", nil, raddr)
	if err != nil {
		t.Fatalf("DialUDP failed: %v", err)
	}
	defer c.Close()

	var mkBuf [proto.MKNetHeaderSize]byte
	mf := proto.MKNetFrame{
		MsgType:   proto.MsgSample,
		StationID: 0x4D4B0077,
		SessionID: 0x1111,
		SeqNo:     1,
		AccelZUg:  980000,
	}
	mn, _ := proto.EncodeMKNet(mkBuf[:], &mf)

	var wire [128]byte
	uh := proto.ULDPHeader{
		Type:      proto.ULDPPktData,
		Flags:     proto.ULDPFlagFast,
		Rwnd:      4,
		SessionID: 0x1111,
		Seq:       0,
	}
	wn := proto.EncodeULDP(wire[:], &uh, mkBuf[:mn])
	if _, err := c.Write(wire[:wn]); err != nil {
		t.Fatalf("UDP write failed: %v", err)
	}

	var ackWire [64]byte
	_ = c.SetReadDeadline(time.Now().Add(time.Second))
	an, err := c.Read(ackWire[:])
	if err != nil {
		t.Fatalf("UDP read ACK failed: %v", err)
	}
	var ah proto.ULDPHeader
	if _, err := proto.DecodeULDP(ackWire[:an], &ah); err != nil || ah.Type != proto.ULDPPktAck || ah.Ack != 1 {
		t.Fatalf("unexpected ULDP ACK: %+v err=%v", ah, err)
	}

	acc, _, _, _, cnt := h.Stats()
	if acc != 1 || cnt != 1 {
		t.Fatalf("expected 1 UDP sample ingested, got acc=%d cnt=%d", acc, cnt)
	}
}

func BenchmarkHubIngest(b *testing.B) {
	h := hub.New("bench")
	var raw [proto.MKNetHeaderSize + 8]byte
	f := proto.MKNetFrame{
		MsgType:   proto.MsgSample,
		StationID: 0x4D4B0001,
		SessionID: 1,
		AccelZUg:  1000000,
		Extra:     []byte{1, 2, 3, 4, 5, 6, 7, 8},
	}
	n, _ := proto.EncodeMKNet(raw[:], &f)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f.SeqNo = uint32(i + 1)
		h.Ingest(&f, raw[:n], "wss", 0, 4)
	}
}
