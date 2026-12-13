/**
 * Minimal, zero-external-dependency RFC 6455 WebSocket server & client
 * optimized for low-latency binary MK-Net frames (TCP_NODELAY enabled).
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

export const OP_CONT = 0x0;
export const OP_TEXT = 0x1;
export const OP_BINARY = 0x2;
export const OP_CLOSE = 0x8;
export const OP_PING = 0x9;
export const OP_PONG = 0xa;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function computeAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

export class WSConn extends EventEmitter {
  constructor(socket, isClient, initialBuf = null, maxFrameSize = 65536) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.maxFrameSize = maxFrameSize;
    this.closed = false;
    this._buf = initialBuf && initialBuf.length > 0 ? Buffer.from(initialBuf) : Buffer.alloc(0);

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.emit('close');
      }
    });

    this.on('newListener', (event) => {
      if (event === 'message' && this._buf.length > 0) {
        queueMicrotask(() => this._drain());
      }
    });
  }

  get remoteAddress() {
    return `${this.socket.remoteAddress || ''}:${this.socket.remotePort || ''}`;
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  _onData(chunk) {
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);
    if (this.listenerCount('message') > 0) {
      this._drain();
    }
  }

  _drain() {
    while (!this.closed && this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let plen = b1 & 0x7f;
      let offset = 2;

      if (plen === 126) {
        if (this._buf.length < 4) return;
        plen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (plen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxFrameSize)) {
          this.close();
          return;
        }
        plen = Number(bigLen);
        offset = 10;
      }

      if (plen > this.maxFrameSize) {
        this.close();
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + plen;
      if (this._buf.length < frameEnd) return;

      let payload = Buffer.allocUnsafe(plen);
      if (plen > 0) {
        this._buf.copy(payload, 0, offset + maskLen, frameEnd);
        if (masked) {
          const m0 = this._buf[offset];
          const m1 = this._buf[offset + 1];
          const m2 = this._buf[offset + 2];
          const m3 = this._buf[offset + 3];
          for (let i = 0; i < plen; i++) {
            const k = i & 3;
            payload[i] ^= k === 0 ? m0 : k === 1 ? m1 : k === 2 ? m2 : m3;
          }
        }
      }

      this._buf = frameEnd === this._buf.length ? Buffer.alloc(0) : this._buf.subarray(frameEnd);

      if (opcode === OP_PING) {
        this.sendFrame(OP_PONG, payload);
      } else if (opcode === OP_PONG) {
        this.emit('pong', payload);
      } else if (opcode === OP_CLOSE) {
        this.sendFrame(OP_CLOSE);
        this.close();
        return;
      } else {
        this.emit('message', payload, opcode);
      }
    }
  }

  sendBinary(payload) {
    return this.sendFrame(OP_BINARY, payload);
  }

  ping() {
    return this.sendFrame(OP_PING);
  }

  sendFrame(opcode, payload = null) {
    if (this.closed || this.socket.destroyed) return false;
    const body = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)) : Buffer.alloc(0);
    const n = body.length;

    let hdrLen = 2;
    if (n >= 126 && n <= 65535) hdrLen = 4;
    else if (n > 65535) hdrLen = 10;

    const maskBit = this.isClient ? 0x80 : 0x00;
    const maskLen = this.isClient ? 4 : 0;
    const frame = Buffer.allocUnsafe(hdrLen + maskLen + n);

    frame[0] = 0x80 | (opcode & 0x0f);
    if (n < 126) {
      frame[1] = maskBit | n;
    } else if (n <= 65535) {
      frame[1] = maskBit | 126;
      frame.writeUInt16BE(n, 2);
    } else {
      frame[1] = maskBit | 127;
      frame.writeBigUInt64BE(BigInt(n), 2);
    }

    if (this.isClient) {
      const mask = crypto.randomBytes(4);
      mask.copy(frame, hdrLen);
      for (let i = 0; i < n; i++) {
        frame[hdrLen + 4 + i] = body[i] ^ mask[i & 3];
      }
    } else if (n > 0) {
      body.copy(frame, hdrLen);
    }

    return this.socket.write(frame);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.emit('close');
  }
}

/**
 * Upgrade an HTTP/1.1 Upgrade request to an RFC 6455 WSConn.
 */
export function upgradeWebSocket(req, socket, head) {
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  const key = (req.headers['sec-websocket-key'] || '').trim();
  if (upgrade !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = computeAcceptKey(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new WSConn(socket, false, head);
}

/**
 * Dial an outbound ws:// or wss:// WebSocket connection (for peer mesh & tests).
 */
export function dialWebSocket(rawUrl, extraHeaders = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(rawUrl);
    } catch (err) {
      reject(err);
      return;
    }

    const useTLS = u.protocol === 'wss:';
    if (!useTLS && u.protocol !== 'ws:') {
      reject(new Error(`unsupported scheme: ${u.protocol}`));
      return;
    }

    const host = u.hostname;
    const port = u.port ? Number(u.port) : useTLS ? 443 : 80;
    const path = `${u.pathname || '/'}${u.search || ''}`;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeAcceptKey(key);

    let settled = false;
    const done = (err, conn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(conn);
      }
    };

    const sock = useTLS
      ? tls.connect({ host, port, servername: host, minVersion: 'TLSv1.2' })
      : net.connect({ host, port });

    const timer = setTimeout(() => done(new Error('websocket dial timeout')), timeoutMs);

    sock.once('error', (err) => done(err));
    sock.once(useTLS ? 'secureConnect' : 'connect', () => {
      sock.setNoDelay(true);
      let reqStr =
        `GET ${path} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n';
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== '') reqStr += `${k}: ${v}\r\n`;
      }
      reqStr += '\r\n';
      sock.write(reqStr);
    });

    let headerBuf = Buffer.alloc(0);
    const onHandshakeData = (chunk) => {
      headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) {
        if (headerBuf.length > 8192) done(new Error('handshake header too large'));
        return;
      }
      sock.removeListener('data', onHandshakeData);

      const headerStr = headerBuf.subarray(0, sepIdx).toString('latin1');
      const rest = headerBuf.subarray(sepIdx + 4);
      const lines = headerStr.split('\r\n');
      if (!lines[0] || !lines[0].includes(' 101 ')) {
        done(new Error(`websocket handshake failed: ${lines[0] || 'unknown'}`));
        return;
      }

      let accept = '';
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon > 0 && lines[i].slice(0, colon).trim().toLowerCase() === 'sec-websocket-accept') {
          accept = lines[i].slice(colon + 1).trim();
        }
      }
      if (accept !== expectedAccept) {
        done(new Error('invalid Sec-WebSocket-Accept'));
        return;
      }

      done(null, new WSConn(sock, true, rest));
    };

    sock.on('data', onHandshakeData);
  });
}
