// Package ws provides a minimal, zero-external-dependency RFC 6455 WebSocket
// server upgrader and client dialer optimized for low-latency binary frames.
package ws

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	OpContinuation = 0x0
	OpText         = 0x1
	OpBinary       = 0x2
	OpClose        = 0x8
	OpPing         = 0x9
	OpPong         = 0xA

	wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

var (
	ErrNotWebSocket  = errors.New("not a valid websocket upgrade request")
	ErrFrameTooLarge = errors.New("websocket frame exceeds max buffer size")
	ErrClosed        = errors.New("websocket connection closed")
)

// Conn is a low-allocation RFC 6455 WebSocket connection.
type Conn struct {
	raw      net.Conn
	br       *bufio.Reader
	isClient bool
	wmu      sync.Mutex
	wbuf     [14]byte
}

// Upgrade hijacks an HTTP/1.1 connection and completes the RFC 6455 server handshake.
// Works seamlessly behind Cloudflare Tunnel (cloudflared) and reverse proxies.
func Upgrade(w http.ResponseWriter, r *http.Request) (*Conn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "Upgrade: websocket required", http.StatusUpgradeRequired)
		return nil, ErrNotWebSocket
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "Missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, ErrNotWebSocket
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "Hijacking not supported", http.StatusInternalServerError)
		return nil, errors.New("http.Hijacker unavailable")
	}

	rawConn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}

	if tc, ok := rawConn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true) // Disable Nagle for minimal 100 Hz latency
	}

	accept := computeAcceptKey(key)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"

	if _, err := rw.WriteString(resp); err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = rawConn.Close()
		return nil, err
	}

	return &Conn{
		raw:      rawConn,
		br:       rw.Reader,
		isClient: false,
	}, nil
}

// Dial connects to a ws:// or wss:// WebSocket endpoint (used for peer replication & tests).
func Dial(ctx context.Context, rawURL string, extraHeaders http.Header) (*Conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	host := u.Host
	useTLS := false
	switch u.Scheme {
	case "ws":
		if !strings.Contains(host, ":") {
			host += ":80"
		}
	case "wss":
		useTLS = true
		if !strings.Contains(host, ":") {
			host += ":443"
		}
	default:
		return nil, fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
	}

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	var rawConn net.Conn
	if useTLS {
		rawConn, err = tls.DialWithDialer(dialer, "tcp", host, &tls.Config{
			ServerName: u.Hostname(),
			MinVersion: tls.VersionTLS12,
		})
	} else {
		rawConn, err = dialer.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, err
	}

	if tc, ok := rawConn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}

	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	key := base64.StdEncoding.EncodeToString(keyBytes[:])

	path := u.RequestURI()
	if path == "" {
		path = "/"
	}

	var sb strings.Builder
	sb.WriteString("GET " + path + " HTTP/1.1\r\n")
	sb.WriteString("Host: " + u.Host + "\r\n")
	sb.WriteString("Upgrade: websocket\r\n")
	sb.WriteString("Connection: Upgrade\r\n")
	sb.WriteString("Sec-WebSocket-Key: " + key + "\r\n")
	sb.WriteString("Sec-WebSocket-Version: 13\r\n")
	for k, vals := range extraHeaders {
		for _, v := range vals {
			sb.WriteString(k + ": " + v + "\r\n")
		}
	}
	sb.WriteString("\r\n")

	if _, err := rawConn.Write([]byte(sb.String())); err != nil {
		_ = rawConn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(rawConn, 4096)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = rawConn.Close()
		return nil, fmt.Errorf("websocket dial failed: HTTP %d", resp.StatusCode)
	}
	if resp.Header.Get("Sec-WebSocket-Accept") != computeAcceptKey(key) {
		_ = rawConn.Close()
		return nil, errors.New("invalid Sec-WebSocket-Accept")
	}

	return &Conn{
		raw:      rawConn,
		br:       br,
		isClient: true,
	}, nil
}

func computeAcceptKey(key string) string {
	h := sha1.New()
	_, _ = io.WriteString(h, key)
	_, _ = io.WriteString(h, wsGUID)
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func (c *Conn) SetReadDeadline(t time.Time) error  { return c.raw.SetReadDeadline(t) }
func (c *Conn) SetWriteDeadline(t time.Time) error { return c.raw.SetWriteDeadline(t) }
func (c *Conn) RemoteAddr() net.Addr               { return c.raw.RemoteAddr() }
func (c *Conn) Close() error                       { return c.raw.Close() }

// ReadFrame reads one WebSocket frame into caller-provided buf (zero heap allocation).
// Control Ping frames are automatically answered with Pong.
func (c *Conn) ReadFrame(buf []byte) (opcode byte, payload []byte, err error) {
	for {
		var hdr [2]byte
		if _, err = io.ReadFull(c.br, hdr[:]); err != nil {
			return 0, nil, err
		}

		opcode = hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		plen := uint64(hdr[1] & 0x7F)

		if plen == 126 {
			var ext [2]byte
			if _, err = io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			plen = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if plen == 127 {
			var ext [8]byte
			if _, err = io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			plen = binary.BigEndian.Uint64(ext[:])
		}

		var maskKey [4]byte
		if masked {
			if _, err = io.ReadFull(c.br, maskKey[:]); err != nil {
				return 0, nil, err
			}
		}

		if plen > uint64(len(buf)) {
			return 0, nil, ErrFrameTooLarge
		}

		p := buf[:plen]
		if plen > 0 {
			if _, err = io.ReadFull(c.br, p); err != nil {
				return 0, nil, err
			}
			if masked {
				for i := range p {
					p[i] ^= maskKey[i&3]
				}
			}
		}

		switch opcode {
		case OpPing:
			_ = c.WriteFrame(OpPong, p)
			continue
		case OpPong:
			continue
		case OpClose:
			_ = c.WriteFrame(OpClose, nil)
			return OpClose, nil, ErrClosed
		default:
			return opcode, p, nil
		}
	}
}

// WriteBinary writes a binary WebSocket frame (FIN=1, opcode=0x02).
func (c *Conn) WriteBinary(payload []byte) error {
	return c.WriteFrame(OpBinary, payload)
}

// WriteFrame writes a single WebSocket frame (masking automatically when isClient=true).
func (c *Conn) WriteFrame(opcode byte, payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()

	hdr := c.wbuf[:0]
	hdr = append(hdr, 0x80|(opcode&0x0F))

	maskBit := byte(0)
	if c.isClient {
		maskBit = 0x80
	}

	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, maskBit|byte(n))
	case n <= 65535:
		hdr = append(hdr, maskBit|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, maskBit|127)
		hdr = append(hdr, ext[:]...)
	}

	if c.isClient {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		hdr = append(hdr, maskKey[:]...)
		if _, err := c.raw.Write(hdr); err != nil {
			return err
		}
		if n > 0 {
			// Stack buffer for small frames (MK-Net frames are <= 256 B)
			var maskedStack [512]byte
			var masked []byte
			if n <= len(maskedStack) {
				masked = maskedStack[:n]
			} else {
				masked = make([]byte, n)
			}
			for i := 0; i < n; i++ {
				masked[i] = payload[i] ^ maskKey[i&3]
			}
			_, err := c.raw.Write(masked)
			return err
		}
		return nil
	}

	// Server -> Client (unmasked): single write for small frames avoids extra syscall
	if n <= 512 {
		var combined [528]byte
		copy(combined[:], hdr)
		copy(combined[len(hdr):], payload)
		_, err := c.raw.Write(combined[:len(hdr)+n])
		return err
	}

	if _, err := c.raw.Write(hdr); err != nil {
		return err
	}
	if n > 0 {
		_, err := c.raw.Write(payload)
		return err
	}
	return nil
}
