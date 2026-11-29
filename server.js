#!/usr/bin/env node
'use strict';

// qrcast: the PC shows a QR code, the phone scans it and shares its
// screen or camera (optionally with microphone audio), the PC browser
// displays it. Media goes phone -> PC directly over the LAN via WebRTC; this server only serves the two pages and passes the
// WebRTC offer/answer between them.
//
//   viewer (PC):  http://localhost:8765        (bound to loopback only)
//   phone:        https://<lan-ip>:8443/s/<token>
//
// The phone side must be HTTPS because browsers only allow screen capture in
// a secure context. The certificate is self-signed, so the phone shows a
// warning once that has to be accepted.

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const QRCode = require('qrcode');

const VIEWER_PORT = Number(process.env.VIEWER_PORT) || 8765;
const PHONE_PORT = Number(process.env.PHONE_PORT) || 8443;
const ANSWER_TIMEOUT_MS = 20_000;
const MAX_BODY = 256 * 1024;

function lanAddress() {
  if (process.env.HOST) return process.env.HOST;
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  throw new Error('No LAN IPv4 address found. Set HOST=<ip> to choose one.');
}

// Minimal DER encoding, just enough to build one self-signed X.509 certificate
// without depending on openssl or an npm package.
const der = {
  len: (n) => {
    if (n < 0x80) return Buffer.from([n]);
    const bytes = [];
    for (; n > 0; n >>= 8) bytes.unshift(n & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  },
  tlv: (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), der.len(body.length), body]); },
  seq: (...parts) => der.tlv(0x30, ...parts),
  oid: (dotted) => {
    const [a, b, ...rest] = dotted.split('.').map(Number);
    const bytes = [a * 40 + b];
    for (let n of rest) {
      const chunk = [n & 0x7f];
      while ((n >>= 7) > 0) chunk.unshift(0x80 | (n & 0x7f));
      bytes.push(...chunk);
    }
    return der.tlv(0x06, Buffer.from(bytes));
  },
  time: (d) => d.getUTCFullYear() < 2050
    ? der.tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)))
    : der.tlv(0x18, Buffer.from(d.toISOString().replace(/[-:T]|\.\d+/g, ''))),
};

function selfSignedCert(host) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaSha256 = der.seq(der.oid('1.2.840.10045.4.3.2'));
  const name = der.seq(der.tlv(0x31, der.seq(der.oid('2.5.4.3'), der.tlv(0x0c, Buffer.from('qrcast')))));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;  // positive, no leading zero byte
  const now = new Date(Date.now() - 60_000);
  const until = new Date(now.getTime() + 365 * 86_400_000);
  const san = net.isIP(host)
    ? der.tlv(0x87, net.isIPv6(host) ? ipv6Bytes(host) : Buffer.from(host.split('.').map(Number)))
    : der.tlv(0x82, Buffer.from(host));
  const ext = (oid, value) => der.seq(der.oid(oid), der.tlv(0x04, value));
  const tbs = der.seq(
    der.tlv(0xa0, der.tlv(0x02, Buffer.from([2]))),            // v3
    der.tlv(0x02, serial),
    ecdsaSha256,
    name,                                                         // issuer
    der.seq(der.time(now), der.time(until)),
    name,                                                         // subject
    publicKey.export({ type: 'spki', format: 'der' }),
    der.tlv(0xa3, der.seq(
      ext('2.5.29.17', der.seq(san)),                             // subjectAltName
      ext('2.5.29.37', der.seq(der.oid('1.3.6.1.5.5.7.3.1'))),    // extendedKeyUsage: serverAuth
    )),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);       // DER-encoded ECDSA
  const cert = der.seq(tbs, ecdsaSha256, der.tlv(0x03, Buffer.from([0]), signature));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

function ipv6Bytes(addr) {
  const [head, tail = ''] = addr.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const groups = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return Buffer.from(groups.map((g) => g.padStart(4, '0')).join(''), 'hex');
}

// Self-signed certificate for the LAN address, regenerated when the address changes.
// Kept in the user's config folder, since the install folder may not be writable.
function certificate(ip) {
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'qrcast', 'cert');
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const ipFile = path.join(dir, 'ip.txt');
  const current = fs.existsSync(ipFile) ? fs.readFileSync(ipFile, 'utf8').trim() : '';
  if (current !== ip || !fs.existsSync(key) || !fs.existsSync(cert)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const made = selfSignedCert(ip);
    fs.writeFileSync(key, made.key, { mode: 0o600 });
    fs.chmodSync(key, 0o600);
    fs.writeFileSync(cert, made.cert);
    fs.writeFileSync(ipFile, ip + '\n');
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

const ip = lanAddress();
const token = crypto.randomBytes(16).toString('hex');
const phoneUrl = `https://${ip}:${PHONE_PORT}/s/${token}`;
const viewerUrl = `http://localhost:${VIEWER_PORT}/`;

const viewers = new Set();   // open SSE responses of viewer pages
const pending = new Map();   // offer id -> { resolve, timer }

const page = (name) => fs.readFileSync(path.join(__dirname, 'public', name));

// The fonts are bundled so that neither page has to load anything from the internet.
const FONTS = new Set(['/fonts/geist.woff2', '/fonts/geist-mono.woff2']);

function serveFont(req, res) {
  if (req.method !== 'GET' || !FONTS.has(req.url)) return false;
  res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' });
  res.end(page(req.url.slice(1)));
  return true;
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json');

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ---- viewer side (loopback only) -------------------------------------------

const viewerServer = http.createServer(async (req, res) => {
  // Only answer requests addressed to localhost, so another website cannot
  // reach this server through a DNS name that points at 127.0.0.1.
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (host !== 'localhost' && host !== '127.0.0.1') return send(res, 403, 'forbidden');

  try {
    if (req.method === 'GET' && req.url === '/') {
      return send(res, 200, page('viewer.html'), 'text/html; charset=utf-8');
    }
    if (serveFont(req, res)) return;
    if (req.method === 'GET' && req.url === '/qr.svg') {
      const svg = await QRCode.toString(phoneUrl, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
      return send(res, 200, svg, 'image/svg+xml');
    }
    if (req.method === 'GET' && req.url === '/info') {
      return sendJson(res, 200, { url: phoneUrl });
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      viewers.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clearInterval(ping); viewers.delete(res); });
      return;
    }
    if (req.method === 'POST' && req.url === '/answer') {
      const { id, sdp } = await readJson(req);
      const p = pending.get(id);
      if (!p || typeof sdp !== 'string') return send(res, 404, 'no such offer');
      pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(sdp);
      return send(res, 204, '');
    }
    send(res, 404, 'not found');
  } catch (e) {
    send(res, 400, 'bad request');
  }
});

// ---- phone side (LAN, HTTPS, needs the token from the QR code) --------------

const phoneServer = https.createServer(certificate(ip), async (req, res) => {
  try {
    if (serveFont(req, res)) return;
    const [, kind, tok] = req.url.split('?')[0].split('/');
    if (kind !== 's' && kind !== 'offer') return send(res, 404, 'not found');
    if (tok !== token) return send(res, 403, 'This QR code is no longer valid. Scan the current one.');

    if (req.method === 'GET' && kind === 's') {
      return send(res, 200, page('phone.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'POST' && kind === 'offer') {
      const { sdp } = await readJson(req);
      if (typeof sdp !== 'string') return send(res, 400, 'bad request');
      if (viewers.size === 0) return send(res, 503, 'The viewer page on the PC is not open.');

      const id = crypto.randomBytes(8).toString('hex');
      const answer = await new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(id); resolve(null); }, ANSWER_TIMEOUT_MS);
        pending.set(id, { resolve, timer });
        // With several viewer tabs open, only the most recently opened one gets
        // the stream; otherwise the others would sit on an empty video.
        [...viewers].at(-1).write(`event: offer\ndata: ${JSON.stringify({ id, sdp })}\n\n`);
      });
      if (!answer) return send(res, 504, 'The viewer page on the PC did not answer.');
      return sendJson(res, 200, { sdp: answer });
    }
    send(res, 405, 'method not allowed');
  } catch (e) {
    send(res, 400, 'bad request');
  }
});

// ---- start ------------------------------------------------------------------

function fail(what) {
  return (e) => {
    console.error(`${what}: ${e.code === 'EADDRINUSE' ? 'port already in use' : e.message}`);
    process.exit(1);
  };
}

viewerServer.on('error', fail(`viewer server (port ${VIEWER_PORT})`));
phoneServer.on('error', fail(`phone server (port ${PHONE_PORT})`));

phoneServer.listen(PHONE_PORT, '0.0.0.0', () => {
  viewerServer.listen(VIEWER_PORT, '127.0.0.1', async () => {
    console.log(`Viewer (open on this PC):  ${viewerUrl}`);
    console.log(`Phone  (scan the QR code): ${phoneUrl}\n`);
    console.log(await QRCode.toString(phoneUrl, { type: 'terminal', small: true }));
    if (!process.env.NO_OPEN) {
      const [cmd, args] = process.platform === 'darwin' ? ['open', [viewerUrl]]
        : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', viewerUrl]]
        : ['xdg-open', [viewerUrl]];
      spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true })
        .on('error', () => {})
        .unref();
    }
  });
});
