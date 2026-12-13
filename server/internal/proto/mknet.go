// Package proto implements the zero-allocation binary wire codecs for
// MK-Net strong-motion telemetry frames and ULDP/UDP frames.
package proto

import (
	"encoding/binary"
	"errors"
)

const (
	MKNetMagic        = 0x4D // 'M'
	MKNetVersion      = 1
	MKNetHeaderSize   = 32
	MKNetMaxExtra     = 224
	MKNetMaxFrameSize = MKNetHeaderSize + MKNetMaxExtra

	MsgSample       uint8 = 1
	MsgTimeSyncReq  uint8 = 2
	MsgTimeSyncResp uint8 = 3
	MsgCmd          uint8 = 4
	MsgAck          uint8 = 5
	MsgPeerFrame    uint8 = 6
	MsgPeerGossip   uint8 = 7
	MsgClusterList  uint8 = 8

	FlagReplay    uint8 = 0x01
	FlagAckReq    uint8 = 0x02
	FlagTriggered uint8 = 0x04
)

var (
	ErrShortFrame  = errors.New("frame too short")
	ErrBadMagic    = errors.New("invalid magic or version")
	ErrLengthCheck = errors.New("extra length mismatch")
	ErrBadCRC      = errors.New("CRC-16 mismatch")
)

// MKNetFrame is a decoded 32-byte MK-Net binary frame plus optional trailing bytes.
type MKNetFrame struct {
	MsgType     uint8
	Flags       uint8
	ExtraLen    uint8
	StationID   uint32
	SessionID   uint16
	StatusFlags uint16
	SeqNo       uint32
	EspTsUs     uint32
	AccelXUg    int32 // micro-g (1,000,000 ug = 1 G = 980.665 Gal)
	AccelYUg    int32
	AccelZUg    int32
	Extra       []byte // slice referencing source buffer (zero-copy)
}

// DecodeMKNet parses a binary MK-Net frame in-place with zero heap allocations.
func DecodeMKNet(raw []byte, out *MKNetFrame) error {
	if len(raw) < MKNetHeaderSize {
		return ErrShortFrame
	}
	if raw[0] != MKNetMagic || (raw[1]>>4) != MKNetVersion {
		return ErrBadMagic
	}
	extraLen := raw[3]
	if MKNetHeaderSize+int(extraLen) != len(raw) {
		return ErrLengthCheck
	}

	out.MsgType = raw[1] & 0x0F
	out.Flags = raw[2]
	out.ExtraLen = extraLen
	out.StationID = binary.BigEndian.Uint32(raw[4:8])
	out.SessionID = binary.BigEndian.Uint16(raw[8:10])
	out.StatusFlags = binary.BigEndian.Uint16(raw[10:12])
	out.SeqNo = binary.BigEndian.Uint32(raw[12:16])
	out.EspTsUs = binary.BigEndian.Uint32(raw[16:20])
	out.AccelXUg = int32(binary.BigEndian.Uint32(raw[20:24]))
	out.AccelYUg = int32(binary.BigEndian.Uint32(raw[24:28]))
	out.AccelZUg = int32(binary.BigEndian.Uint32(raw[28:32]))
	if extraLen > 0 {
		out.Extra = raw[MKNetHeaderSize:]
	} else {
		out.Extra = nil
	}
	return nil
}

// EncodeMKNet writes f into dst (must be >= 32 + len(f.Extra)) and returns byte count.
func EncodeMKNet(dst []byte, f *MKNetFrame) (int, error) {
	extraLen := len(f.Extra)
	if extraLen > MKNetMaxExtra {
		return 0, ErrLengthCheck
	}
	total := MKNetHeaderSize + extraLen
	if len(dst) < total {
		return 0, ErrShortFrame
	}
	dst[0] = MKNetMagic
	dst[1] = (MKNetVersion << 4) | (f.MsgType & 0x0F)
	dst[2] = f.Flags
	dst[3] = uint8(extraLen)
	binary.BigEndian.PutUint32(dst[4:8], f.StationID)
	binary.BigEndian.PutUint16(dst[8:10], f.SessionID)
	binary.BigEndian.PutUint16(dst[10:12], f.StatusFlags)
	binary.BigEndian.PutUint32(dst[12:16], f.SeqNo)
	binary.BigEndian.PutUint32(dst[16:20], f.EspTsUs)
	binary.BigEndian.PutUint32(dst[20:24], uint32(f.AccelXUg))
	binary.BigEndian.PutUint32(dst[24:28], uint32(f.AccelYUg))
	binary.BigEndian.PutUint32(dst[28:32], uint32(f.AccelZUg))
	if extraLen > 0 {
		copy(dst[MKNetHeaderSize:total], f.Extra)
	}
	return total, nil
}

// EncodeAck builds a 32-byte server ACK or TIME_SYNC_RESP carrying 64-bit Unix UTC us.
func EncodeAck(dst []byte, msgType uint8, stationID uint32, sessionID uint16,
	ackedSeq uint32, echoEspTsUs uint32, serverUTCUs int64) int {
	f := MKNetFrame{
		MsgType:   msgType,
		StationID: stationID,
		SessionID: sessionID,
		SeqNo:     ackedSeq,
		EspTsUs:   echoEspTsUs,
		AccelXUg:  int32(uint32(uint64(serverUTCUs) >> 32)),
		AccelYUg:  int32(uint32(uint64(serverUTCUs) & 0xFFFFFFFF)),
	}
	n, _ := EncodeMKNet(dst, &f)
	return n
}

// EncodeControlBlob wraps an arbitrary payload (MsgPeerGossip or MsgClusterList)
// with a minimal 4-byte envelope: [Magic][Ver|Type][LenHi][LenLo][Payload...].
func EncodeControlBlob(msgType uint8, payload []byte) []byte {
	out := make([]byte, 4+len(payload))
	out[0] = MKNetMagic
	out[1] = (MKNetVersion << 4) | (msgType & 0x0F)
	binary.BigEndian.PutUint16(out[2:4], uint16(len(payload)))
	copy(out[4:], payload)
	return out
}

// DecodeControlBlob extracts msgType and payload from a 4-byte control envelope.
func DecodeControlBlob(raw []byte) (msgType uint8, payload []byte, err error) {
	if len(raw) < 4 {
		return 0, nil, ErrShortFrame
	}
	if raw[0] != MKNetMagic || (raw[1]>>4) != MKNetVersion {
		return 0, nil, ErrBadMagic
	}
	plen := int(binary.BigEndian.Uint16(raw[2:4]))
	if 4+plen != len(raw) {
		return 0, nil, ErrLengthCheck
	}
	return raw[1] & 0x0F, raw[4:], nil
}

// EncodePeerFrame wraps a raw MK-Net sample for multi-hop Server <-> Server replication:
//   [Magic][Ver|MsgPeerFrame][TTL][0][PayloadLen:16][RawSample...]
func EncodePeerFrame(ttl uint8, rawSample []byte) []byte {
	out := make([]byte, 6+len(rawSample))
	out[0] = MKNetMagic
	out[1] = (MKNetVersion << 4) | (MsgPeerFrame & 0x0F)
	out[2] = ttl
	out[3] = 0
	binary.BigEndian.PutUint16(out[4:6], uint16(len(rawSample)))
	copy(out[6:], rawSample)
	return out
}

// DecodePeerFrame unwraps a multi-hop peer replication envelope.
func DecodePeerFrame(raw []byte) (ttl uint8, rawSample []byte, err error) {
	if len(raw) < 6 {
		return 0, nil, ErrShortFrame
	}
	if raw[0] != MKNetMagic || (raw[1]>>4) != MKNetVersion || (raw[1]&0x0F) != MsgPeerFrame {
		return 0, nil, ErrBadMagic
	}
	plen := int(binary.BigEndian.Uint16(raw[4:6]))
	if 6+plen != len(raw) {
		return 0, nil, ErrLengthCheck
	}
	return raw[2], raw[6:], nil
}
