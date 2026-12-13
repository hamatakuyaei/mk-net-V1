package transport

import (
	"context"
	"encoding/binary"
	"net"
	"sync"
	"time"

	"mknet-ingest/internal/hub"
	"mknet-ingest/internal/proto"
)

const (
	udpRxWindow     = 16
	udpRxWindowMask = udpRxWindow - 1
	udpRxMaxPayload = 256
)

type udpSlot struct {
	seq      uint16
	occupied bool
	payload  [udpRxMaxPayload]byte
	plen     int
}

type udpPeerState struct {
	addr      *net.UDPAddr
	sessionID uint16
	rcvNxt    uint16
	lastRx    time.Time
	slots     [udpRxWindow]udpSlot
}

// UDPServer listens for direct ULDP/UDP frames (for future VPS / WireGuard / LAN
// deployment without Cloudflare Tunnel) and feeds the exact same MK-Net Hub.
type UDPServer struct {
	Hub  *hub.Hub
	Addr string

	mu    sync.Mutex
	peers map[string]*udpPeerState
}

func (u *UDPServer) ListenAndServe(ctx context.Context) error {
	laddr, err := net.ResolveUDPAddr("udp", u.Addr)
	if err != nil {
		return err
	}
	conn, err := net.ListenUDP("udp", laddr)
	if err != nil {
		return err
	}
	defer conn.Close()

	_ = conn.SetReadBuffer(2 * 1024 * 1024)
	u.peers = make(map[string]*udpPeerState, 64)

	go func() {
		<-ctx.Done()
		_ = conn.Close()
	}()

	var rxBuf [proto.ULDPHeaderSize + udpRxMaxPayload]byte
	var txBuf [proto.ULDPHeaderSize + 4]byte
	var uhdr proto.ULDPHeader
	var mframe proto.MKNetFrame

	for {
		n, src, err := conn.ReadFromUDP(rxBuf[:])
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			continue
		}

		payload, err := proto.DecodeULDP(rxBuf[:n], &uhdr)
		if err != nil {
			continue
		}

		key := src.String()
		u.mu.Lock()
		ps := u.peers[key]

		switch uhdr.Type {
		case proto.ULDPPktSyn:
			ps = &udpPeerState{
				addr:      src,
				sessionID: uhdr.SessionID,
				rcvNxt:    uhdr.Seq + 1,
				lastRx:    time.Now(),
			}
			u.peers[key] = ps

			var capPayload [4]byte
			binary.BigEndian.PutUint16(capPayload[0:2], udpRxMaxPayload)
			capPayload[2] = udpRxWindow
			ackHdr := proto.ULDPHeader{
				Type:      proto.ULDPPktSynAck,
				Flags:     proto.ULDPFlagAck | proto.ULDPFlagFast,
				Rwnd:      udpRxWindow,
				SessionID: ps.sessionID,
				Seq:       100,
				Ack:       ps.rcvNxt,
			}
			wn := proto.EncodeULDP(txBuf[:], &ackHdr, capPayload[:])
			u.mu.Unlock()
			_, _ = conn.WriteToUDP(txBuf[:wn], src)
			continue

		case proto.ULDPPktPing:
			if ps != nil && ps.sessionID == uhdr.SessionID {
				ps.lastRx = time.Now()
				pongHdr := proto.ULDPHeader{
					Type:      proto.ULDPPktPong,
					Flags:     proto.ULDPFlagAck,
					Rwnd:      udpRxWindow,
					SessionID: ps.sessionID,
					Seq:       uhdr.Seq,
					Ack:       ps.rcvNxt,
					SackMask:  buildUDPSackMask(ps),
				}
				wn := proto.EncodeULDP(txBuf[:], &pongHdr, nil)
				u.mu.Unlock()
				_, _ = conn.WriteToUDP(txBuf[:wn], src)
				continue
			}

		case proto.ULDPPktData:
			if ps == nil || ps.sessionID != uhdr.SessionID {
				// Support 0-RTT static ULDP peers cleanly as well
				ps = &udpPeerState{
					addr:      src,
					sessionID: uhdr.SessionID,
					rcvNxt:    uhdr.Seq,
					lastRx:    time.Now(),
				}
				u.peers[key] = ps
			}
			ps.lastRx = time.Now()

			diff := int16(uhdr.Seq - ps.rcvNxt)
			if diff >= 0 && int(diff) < udpRxWindow && len(payload) <= udpRxMaxPayload {
				slot := &ps.slots[uhdr.Seq&udpRxWindowMask]
				if !slot.occupied || slot.seq != uhdr.Seq {
					copy(slot.payload[:len(payload)], payload)
					slot.seq = uhdr.Seq
					slot.plen = len(payload)
					slot.occupied = true
				}
				// Deliver all contiguous in-order frames to Hub immediately
				for {
					cur := &ps.slots[ps.rcvNxt&udpRxWindowMask]
					if !cur.occupied || cur.seq != ps.rcvNxt {
						break
					}
					raw := cur.payload[:cur.plen]
					if err := proto.DecodeMKNet(raw, &mframe); err == nil {
						u.Hub.Ingest(&mframe, raw, "uldp-udp", 0, u.Hub.DefaultTTL())
					}
					cur.occupied = false
					ps.rcvNxt++
				}
			}

			ackHdr := proto.ULDPHeader{
				Type:      proto.ULDPPktAck,
				Flags:     proto.ULDPFlagAck,
				Rwnd:      udpRxWindow,
				SessionID: ps.sessionID,
				Seq:       101,
				Ack:       ps.rcvNxt,
				SackMask:  buildUDPSackMask(ps),
			}
			wn := proto.EncodeULDP(txBuf[:], &ackHdr, nil)
			u.mu.Unlock()
			_, _ = conn.WriteToUDP(txBuf[:wn], src)
			continue
		}

		u.mu.Unlock()
	}
}

func buildUDPSackMask(ps *udpPeerState) uint32 {
	var mask uint32
	for off := uint16(1); off < udpRxWindow; off++ {
		s := ps.rcvNxt + off
		slot := &ps.slots[s&udpRxWindowMask]
		if slot.occupied && slot.seq == s {
			mask |= uint32(1) << (off - 1)
		}
	}
	return mask
}
