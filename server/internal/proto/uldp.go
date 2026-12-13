package proto

import "encoding/binary"

// ULDP wire protocol constants matching C99 include/uldp_config.h & src/uldp_wire.h.
const (
	ULDPVersion    = 1
	ULDPHeaderSize = 16

	ULDPPktData   uint8 = 0
	ULDPPktAck    uint8 = 1
	ULDPPktSyn    uint8 = 2
	ULDPPktSynAck uint8 = 3
	ULDPPktFin    uint8 = 4
	ULDPPktPing   uint8 = 5
	ULDPPktPong   uint8 = 6
	ULDPPktRst    uint8 = 7

	ULDPFlagAck  uint8 = 0x01
	ULDPFlagFast uint8 = 0x02
	ULDPFlagMore uint8 = 0x04
)

// ULDPHeader is a decoded 16-byte ULDP wire header.
type ULDPHeader struct {
	Version    uint8
	Type       uint8
	Flags      uint8
	Rwnd       uint8
	SessionID  uint16
	Seq        uint16
	Ack        uint16
	SackMask   uint32
	PayloadLen uint16
	CRC16      uint16
}

var crc16Table [256]uint16

func init() {
	for i := 0; i < 256; i++ {
		crc := uint16(i) << 8
		for b := 0; b < 8; b++ {
			if (crc & 0x8000) != 0 {
				crc = (crc << 1) ^ 0x1021
			} else {
				crc <<= 1
			}
		}
		crc16Table[i] = crc
	}
}

// CRC16CCITT computes CRC-16-CCITT (poly 0x1021, init 0xFFFF), matching C99 uldp_crc16().
func CRC16CCITT(data []byte) uint16 {
	return crc16Update(0xFFFF, data)
}

func crc16Update(crc uint16, data []byte) uint16 {
	for _, b := range data {
		idx := byte(crc>>8) ^ b
		crc = (crc << 8) ^ crc16Table[idx]
	}
	return crc
}

// DecodeULDP validates and decodes a 16-byte ULDP wire frame + payload slice.
func DecodeULDP(raw []byte, out *ULDPHeader) ([]byte, error) {
	if len(raw) < ULDPHeaderSize {
		return nil, ErrShortFrame
	}
	b0 := raw[0]
	ver := (b0 >> 6) & 0x03
	if ver != ULDPVersion {
		return nil, ErrBadMagic
	}
	plen := binary.BigEndian.Uint16(raw[12:14])
	if ULDPHeaderSize+int(plen) != len(raw) {
		return nil, ErrLengthCheck
	}
	wireCRC := binary.BigEndian.Uint16(raw[14:16])
	calcCRC := crc16Update(0xFFFF, raw[0:14])
	if plen > 0 {
		calcCRC = crc16Update(calcCRC, raw[ULDPHeaderSize:])
	}
	if wireCRC != calcCRC {
		return nil, ErrBadCRC
	}

	out.Version = ver
	out.Type = (b0 >> 3) & 0x07
	out.Flags = b0 & 0x07
	out.Rwnd = raw[1]
	out.SessionID = binary.BigEndian.Uint16(raw[2:4])
	out.Seq = binary.BigEndian.Uint16(raw[4:6])
	out.Ack = binary.BigEndian.Uint16(raw[6:8])
	out.SackMask = binary.BigEndian.Uint32(raw[8:12])
	out.PayloadLen = plen
	out.CRC16 = wireCRC
	return raw[ULDPHeaderSize:], nil
}

// EncodeULDP writes a 16-byte ULDP header + payload + CRC-16 into dst.
func EncodeULDP(dst []byte, h *ULDPHeader, payload []byte) int {
	total := ULDPHeaderSize + len(payload)
	dst[0] = ((ULDPVersion & 0x03) << 6) | ((h.Type & 0x07) << 3) | (h.Flags & 0x07)
	dst[1] = h.Rwnd
	binary.BigEndian.PutUint16(dst[2:4], h.SessionID)
	binary.BigEndian.PutUint16(dst[4:6], h.Seq)
	binary.BigEndian.PutUint16(dst[6:8], h.Ack)
	binary.BigEndian.PutUint32(dst[8:12], h.SackMask)
	binary.BigEndian.PutUint16(dst[12:14], uint16(len(payload)))
	if len(payload) > 0 {
		copy(dst[ULDPHeaderSize:total], payload)
	}
	crc := crc16Update(0xFFFF, dst[0:14])
	if len(payload) > 0 {
		crc = crc16Update(crc, dst[ULDPHeaderSize:total])
	}
	binary.BigEndian.PutUint16(dst[14:16], crc)
	return total
}
