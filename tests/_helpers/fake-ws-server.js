'use strict';

// A minimal WebSocket server (RFC 6455 text frames only) for tests that
// drive a real client over a real socket without a `ws` dependency. Each
// connection gets `onConnection({ req, send, close, messages, onMessage })`.

const crypto = require('node:crypto');
const http = require('node:http');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

/** Parse complete frames from `buf`; returns { frames, rest }. Handles masking and fragmentation-free frames. */
function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const opcode = buf[off] & 0x0f;
    const masked = (buf[off + 1] & 0x80) !== 0;
    let len = buf[off + 1] & 0x7f;
    let pos = off + 2;
    if (len === 126) { if (buf.length < pos + 2) break; len = buf.readUInt16BE(pos); pos += 2; }
    else if (len === 127) { if (buf.length < pos + 8) break; len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + len) break;
    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const payload = Buffer.from(buf.subarray(pos, pos + len));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    frames.push({ opcode, payload });
    off = pos + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function startFakeWsServer(onConnection, { rejectStatus = null } = {}) {
  const connections = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (rejectStatus) {
      socket.end(`HTTP/1.1 ${rejectStatus} Rejected\r\nContent-Length: 0\r\n\r\n`);
      connections.push({ req, messages: [] });
      return;
    }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const listeners = [];
    let open = true;
    const conn = {
      req,
      messages: [],
      send: (obj) => { if (open) socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj)))); },
      close: (code = 1000) => {
        if (!open) return;
        open = false;
        const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
        socket.end(encodeFrame(0x8, p));
      },
      onMessage: (fn) => listeners.push(fn),
    };
    connections.push(conn);
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const { frames, rest } = decodeFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const f of frames) {
        if (f.opcode === 0x8) { conn.close(1000); continue; }
        if (f.opcode === 0x9) { socket.write(encodeFrame(0xa, f.payload)); continue; }
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.payload.toString('utf8'));
        conn.messages.push(msg);
        for (const fn of listeners) fn(msg);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { open = false; });
    onConnection(conn);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: (pathAndQuery = '/') => `ws://127.0.0.1:${server.address().port}${pathAndQuery}`,
    connections,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}

module.exports = { startFakeWsServer };
