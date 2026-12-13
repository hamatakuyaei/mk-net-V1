package proto

import (
	"bytes"
	"testing"
)

func TestCRC16Vector(t *testing.T) {
	if got := CRC16CCITT([]byte("123456789")); got != 0x29B1 {
		t.Fatalf("CRC16 mismatch: got 0x%04X, want 0x29B1", got)
	}
}

func TestMKNetRoundTrip(t *testing.T) {
	in := MKNetFrame{
		MsgType:     MsgSample,
		Flags:       FlagAckReq | FlagTriggered,
		StationID:   0x4D4B0001,
		SessionID:   0x1234,
		StatusFlags: 0x0001,
		SeqNo:       98765,
		EspTsUs:     12345678,
		AccelXUg:    -123456,
		AccelYUg:    456789,
		AccelZUg:    1000000,
		Extra:       []byte{0xDE, 0xAD, 0xBE, 0xEF},
	}
	var buf [MKNetMaxFrameSize]byte
	n, err := EncodeMKNet(buf[:], &in)
	if err != nil || n != MKNetHeaderSize+4 {
		t.Fatalf("encode failed: n=%d err=%v", n, err)
	}

	var out MKNetFrame
	if err := DecodeMKNet(buf[:n], &out); err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	if out.StationID != in.StationID || out.SeqNo != in.SeqNo ||
		out.AccelXUg != in.AccelXUg || out.AccelZUg != in.AccelZUg ||
		!bytes.Equal(out.Extra, in.Extra) {
		t.Fatalf("decoded mismatch: %+v vs %+v", out, in)
	}
}

func TestULDPRoundTripAndCRC(t *testing.T) {
	payload := []byte("MK-Net seismic sample")
	hdr := ULDPHeader{
		Type:      ULDPPktData,
		Flags:     ULDPFlagAck | ULDPFlagFast,
		Rwnd:      16,
		SessionID: 0xBEEF,
		Seq:       42,
		Ack:       7,
		SackMask:  0x00000005,
	}
	var wire [128]byte
	n := EncodeULDP(wire[:], &hdr, payload)

	var dec ULDPHeader
	gotPayload, err := DecodeULDP(wire[:n], &dec)
	if err != nil {
		t.Fatalf("DecodeULDP failed: %v", err)
	}
	if dec.SessionID != 0xBEEF || dec.Seq != 42 || dec.SackMask != 5 || !bytes.Equal(gotPayload, payload) {
		t.Fatalf("unexpected decoded ULDP: %+v", dec)
	}

	// Flip 1 bit and verify CRC rejects it
	wire[n-1] ^= 0x01
	if _, err := DecodeULDP(wire[:n], &dec); err != ErrBadCRC {
		t.Fatalf("expected ErrBadCRC, got %v", err)
	}
}
