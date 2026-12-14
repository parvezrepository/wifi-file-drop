import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VIRTUAL_IFACE_RE =
  /^(lo|loopback|docker|veth|br-|virbr|vboxnet|vmnet|utun|tun|tap|wg|tailscale|zt|podman|cni|flannel|wsl)|vethernet|vmware|virtualbox|host-only|hyper-v|bluetooth|npcap|openvpn|warp|radmin|hamachi|nordlynx|proton|surfshark|mullvad|wi-fi direct|local area connection\*|teredo|isatap/i;

const PREFERRED_LAN_IFACE_RE = /^(wi-?fi|wlan|wireless|en\d+|eth\d+|ethernet)/i;

const ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const SAFE_PREVIEW_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.log': 'text/plain',
  '.ini': 'text/plain',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.apk': 'application/vnd.android.package-archive',
  '.dmg': 'application/x-apple-diskimage',
  '.exe': 'application/vnd.microsoft.portable-executable',
};

const MAX_RECENT_MESSAGES = 50;
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_FILE_TTL_MS = 60 * 60 * 1000; // 1 hour auto-expiry for relayed files

export function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return 'DEFAULT';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || 'DEFAULT';
}

function isLocalHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return true;
  const hostOnly = hostHeader.trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostOnly || hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '::1') {
    return true;
  }
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostOnly)) {
    return true;
  }
  return false;
}

/**
 * Return ranked non-internal LAN IPv4 candidates (best Wi-Fi/Ethernet first).
 */
export function detectLanIps() {
  const override = process.env.HOST_IP;
  if (typeof override === 'string' && override.trim() !== '') {
    return [{ address: override.trim(), label: 'HOST_IP' }];
  }

  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!Array.isArray(entries)) continue;
    const isVirtual = VIRTUAL_IFACE_RE.test(ifaceName);
    const isPreferredName = PREFERRED_LAN_IFACE_RE.test(ifaceName);

    for (const iface of entries) {
      if (!iface) continue;
      if (iface.family !== 'IPv4' && iface.family !== 4) continue;
      if (iface.internal) continue;
      if (!iface.address || iface.address.startsWith('169.254.')) continue;

      let priority = 50;
      if (isVirtual) {
        priority = 90;
      } else if (iface.address.startsWith('192.168.56.') || iface.address.startsWith('192.168.137.')) {
        // Common VirtualBox host-only & Windows ICS/hotspot subnets; keep below main router LAN
        priority = 60;
      } else if (iface.address.startsWith('192.168.')) {
        priority = 10;
      } else if (iface.address.startsWith('10.')) {
        priority = 20;
      } else if (/^172\.(1[6-9]|2\d|3[01])\./.test(iface.address)) {
        priority = 30;
      }

      if (!isVirtual && isPreferredName) {
        priority -= 5;
      }

      candidates.push({ address: iface.address, label: ifaceName, priority });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  const seen = new Set();
  const unique = [];
  for (const c of candidates) {
    if (seen.has(c.address)) continue;
    seen.add(c.address);
    unique.push({ address: c.address, label: c.label });
  }
  return unique.length > 0 ? unique : [{ address: '127.0.0.1', label: 'loopback' }];
}

/**
 * Detect the primary non-internal LAN IPv4 address.
 * Honors explicit HOST_IP env override and deprioritizes virtual/container/WSL NICs.
 */
export function detectLanIp() {
  return detectLanIps()[0].address;
}

/**
 * Sanitize an incoming filename for safe storage and Content-Disposition headers.
 */
export function sanitizeFilename(rawName) {
  if (typeof rawName !== 'string' || rawName === '') {
    return 'file';
  }

  let name = rawName;
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep original string if URI decoding fails on malformed sequences.
  }

  // Normalize Windows backslashes before taking basename so traversal prefixes are stripped.
  name = name.replace(/\\/g, '/');
  name = path.posix.basename(name);

  // Remove ASCII control chars and replace filesystem-unsafe characters.
  name = name.replace(/[\x00-\x1f\x7f]/g, '').replace(/[\/\\:*?"<>|]/g, '_');

  // Trim whitespace before stripping leading dots so "  ..evil" cannot retain dots.
  name = name.trim().replace(/^\.+/, '').trim();

  if (name.length > 200) {
    const ext = path.posix.extname(name);
    if (ext && ext.length > 0 && ext.length < name.length) {
      const clampedExt = ext.length > 32 ? ext.slice(0, 32) : ext;
      const base = name.slice(0, name.length - ext.length);
      const maxBaseLen = Math.max(1, 200 - clampedExt.length);
      name = (base.slice(0, maxBaseLen) + clampedExt).slice(0, 200);
    } else {
      name = name.slice(0, 200);
    }
  }

  if (!name || name === '.' || name === '..') {
    return 'file';
  }

  return name;
}

function generateId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
}

function decodeHeaderText(raw, maxLen, fallback) {
  if (typeof raw !== 'string' || raw === '') return fallback;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const cleaned = decoded.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function resolveMimeType(safeName, contentTypeHeader) {
  const ext = path.posix.extname(safeName).toLowerCase();
  if (ext && Object.prototype.hasOwnProperty.call(MIME_MAP, ext)) {
    return MIME_MAP[ext];
  }

  // Never let Content-Type promote .svg/.html/.htm (already in MIME_MAP, guarded here too).
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.html' || ext === '.htm') return 'text/html';

  if (typeof contentTypeHeader === 'string' && contentTypeHeader.trim() !== '') {
    const normalized = contentTypeHeader.split(';')[0].trim().toLowerCase();
    if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)) {
      return normalized;
    }
  }

  return 'application/octet-stream';
}

function inferDeviceType(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) {
    return 'tablet';
  }
  if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(ua)) {
    return 'mobile';
  }
  return 'desktop';
}

function parseStrictPort(raw, sourceLabel) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
      throw new RangeError(`Invalid ${sourceLabel} port: ${raw}`);
    }
    return raw;
  }

  if (typeof raw !== 'string' || raw === '' || !/^\d+$/.test(raw)) {
    console.error(`Error: Invalid ${sourceLabel} value "${raw ?? ''}". Expected an integer between 0 and 65535.`);
    process.exit(1);
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    console.error(`Error: Out-of-range ${sourceLabel} value "${raw}". Expected an integer between 0 and 65535.`);
    process.exit(1);
  }

  return parsed;
}

function resolveDefaultPort(explicitPort) {
  if (explicitPort !== undefined) {
    return parseStrictPort(explicitPort, 'options.port');
  }
  if (process.env.PORT !== undefined) {
    return parseStrictPort(process.env.PORT, 'PORT');
  }
  return 3000;
}

function parseCliArgs(argv) {
  let port;
  let cleanOnStart = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--clean') {
      cleanOnStart = true;
    } else if (arg === '--port') {
      if (i + 1 >= argv.length) {
        console.error('Error: Missing value for --port. Expected an integer between 0 and 65535.');
        process.exit(1);
      }
      const nextVal = argv[++i];
      port = parseStrictPort(nextVal, '--port');
    } else if (arg.startsWith('--port=')) {
      const val = arg.slice('--port='.length);
      port = parseStrictPort(val, '--port');
    }
  }

  return { port, cleanOnStart };
}

/**
 * Create an isolated server instance (Express + HTTP + WebSocketServer).
 */
export function createServer(options = {}) {
  const port = resolveDefaultPort(options.port);
  const host = options.host ?? '0.0.0.0';
  const storageDir = path.resolve(
    options.storageDir ?? (process.env.STORAGE_DIR || path.join(__dirname, '.shared-files'))
  );
  const quiet = Boolean(options.quiet);
  const cleanOnStart = Boolean(options.cleanOnStart);

  const storagePrefix = storageDir.endsWith(path.sep) ? storageDir : storageDir + path.sep;
  const isInsideStorage = (candidatePath) => path.resolve(candidatePath).startsWith(storagePrefix);

  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });

  const fileTtlMs =
    options.fileTtlMs !== undefined
      ? Number(options.fileTtlMs)
      : Number(process.env.FILE_TTL_MS ?? DEFAULT_FILE_TTL_MS);

  // In-memory state scoped strictly to this server instance and isolated per roomId.
  const files = new Map(); // id -> { record, diskPath, createdAtMs, seq }
  const activeUploads = new Set(); // Set<diskPath>
  const activeDownloads = new Map(); // diskPath -> active count
  const clients = new Map(); // WebSocket -> Device (includes roomId)
  const clientById = new Map(); // clientId -> WebSocket
  const roomMessages = new Map(); // roomId -> Message[]
  let fileSeq = 0;

  let serverInfo = {
    url: '',
    ip: detectLanIp(),
    port,
    qrSvg: '',
  };

  function getInfo() {
    return { ...serverInfo };
  }

  function getRoomMessages(roomId) {
    return roomMessages.get(roomId) ?? [];
  }

  function getDeviceList(roomId = 'DEFAULT') {
    const list = [];
    for (const dev of clients.values()) {
      if (dev.roomId === roomId) {
        list.push(dev);
      }
    }
    return list;
  }

  function getFilteredFiles(clientId = '', roomId = 'DEFAULT') {
    const entries = [];
    for (const entry of files.values()) {
      const f = entry.record;
      if (f.roomId !== roomId) continue;
      if (
        f.targetId === 'all' ||
        (clientId !== '' && (f.targetId === clientId || f.senderId === clientId))
      ) {
        entries.push(entry);
      }
    }
    entries.sort((a, b) => b.createdAtMs - a.createdAtMs || b.seq - a.seq);
    return entries.map((e) => e.record);
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastToRoom(roomId, payload) {
    const encoded = JSON.stringify(payload);
    for (const [client, dev] of clients.entries()) {
      if (dev.roomId === roomId && client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  function deliverTargetedOrBroadcast(roomId, targetId, senderId, payload) {
    if (targetId === 'all') {
      broadcastToRoom(roomId, payload);
      return;
    }

    const encoded = JSON.stringify(payload);
    const recipients = new Set();
    if (targetId && clientById.has(targetId)) {
      const targetWs = clientById.get(targetId);
      const targetDev = clients.get(targetWs);
      if (targetDev && targetDev.roomId === roomId) {
        recipients.add(targetWs);
      }
    }
    if (senderId && clientById.has(senderId)) {
      const senderWs = clientById.get(senderId);
      const senderDev = clients.get(senderWs);
      if (senderDev && senderDev.roomId === roomId) {
        recipients.add(senderWs);
      }
    }
    for (const client of recipients) {
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  // Serve static single-file UI without global body parsers so uploads stream raw.
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/icon.svg', (_req, res) => {
    res.type('image/svg+xml').send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">` +
        `<rect width="128" height="128" rx="28" fill="#0b0f14"/>` +
        `<rect x="6" y="6" width="116" height="116" rx="22" fill="#121821" stroke="#22d3ee" stroke-opacity="0.35" stroke-width="2"/>` +
        `<path d="M30 62a48 48 0 0 1 68 0" fill="none" stroke="#22d3ee" stroke-width="8" stroke-linecap="round"/>` +
        `<path d="M44 76a28 28 0 0 1 40 0" fill="none" stroke="#22d3ee" stroke-width="8" stroke-linecap="round"/>` +
        `<circle cx="64" cy="94" r="7" fill="#22d3ee"/>` +
      `</svg>`
    );
  });

  app.get('/manifest.webmanifest', (_req, res) => {
    res.type('application/manifest+json').json({
      name: 'WiFi Drop — Instant Local Share',
      short_name: 'WiFi Drop',
      description: 'Instant local Wi-Fi file and text transfer across PC and mobile',
      start_url: '/',
      display: 'standalone',
      background_color: '#0b0f14',
      theme_color: '#0b0f14',
      icons: [
        {
          src: '/icon.svg',
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any maskable',
        },
      ],
    });
  });

  app.get('/sw.js', (_req, res) => {
    res
      .type('application/javascript')
      .set('Cache-Control', 'no-cache')
      .send(
        `self.addEventListener('install', () => self.skipWaiting());\n` +
        `self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));\n` +
        `self.addEventListener('fetch', () => {});\n`
      );
  });

  app.get('/api/info', async (req, res) => {
    const roomId = normalizeRoomId(req.query.room);
    const reqHost = req.get('host') || '';
    const usePublicHost = reqHost !== '' && !isLocalHostHeader(reqHost);
    const isDefaultRoom = roomId === 'DEFAULT';

    const lanCandidates = detectLanIps();
    const requestedIp = typeof req.query.ip === 'string' ? req.query.ip.trim() : '';
    const matchedCandidate = lanCandidates.find((c) => c.address === requestedIp);
    const activeIp = matchedCandidate ? matchedCandidate.address : serverInfo.ip;

    const baseUrl = usePublicHost
      ? `${req.protocol}://${reqHost}`
      : `http://${activeIp}:${serverInfo.port}`;

    const candidates = usePublicHost
      ? []
      : lanCandidates.map((c) => {
          const cUrl = isDefaultRoom
            ? `http://${c.address}:${serverInfo.port}`
            : `http://${c.address}:${serverInfo.port}/?room=${encodeURIComponent(roomId)}`;
          return { ip: c.address, label: c.label, url: cUrl };
        });

    if (!usePublicHost && isDefaultRoom && !matchedCandidate) {
      res.json({ ...getInfo(), candidates });
      return;
    }

    const url = isDefaultRoom ? baseUrl : `${baseUrl}/?room=${encodeURIComponent(roomId)}`;
    try {
      const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1 });
      res.json({
        url,
        ip: activeIp,
        port: serverInfo.port,
        roomId,
        isPublic: usePublicHost,
        candidates,
        qrSvg,
      });
    } catch {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  app.get('/api/files', (req, res) => {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 64) : '';
    const roomId = normalizeRoomId(req.query.room);
    res.json({ files: getFilteredFiles(clientId, roomId) });
  });

  app.post('/api/upload', (req, res) => {
    req.setTimeout(0);

    const safeName = sanitizeFilename(req.get('x-file-name') ?? 'file');
    const sender = decodeHeaderText(req.get('x-sender-name'), 64, 'Anonymous');
    const senderId = decodeHeaderText(req.get('x-sender-id'), 64, '');
    const targetId = decodeHeaderText(req.get('x-target-id'), 64, 'all');
    const roomId = normalizeRoomId(req.get('x-room-id') ?? req.query.room);

    let targetName = '';
    if (targetId !== 'all') {
      const targetWs = clientById.get(targetId);
      const targetDevice = targetWs ? clients.get(targetWs) : undefined;
      targetName = targetDevice && targetDevice.roomId === roomId ? targetDevice.name : targetId;
    }

    const id = generateId();
    const diskPath = path.join(storageDir, `${id}__${safeName}`);

    if (!isInsideStorage(diskPath)) {
      res.status(400).json({ error: 'Invalid upload destination' });
      return;
    }

    const mime = resolveMimeType(safeName, req.get('content-type'));
    activeUploads.add(diskPath);

    const writeStream = fs.createWriteStream(diskPath);
    let aborted = false;
    let finished = false;
    let cleanedUp = false;

    const cleanupPartial = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeUploads.delete(diskPath);
      req.unpipe(writeStream);
      writeStream.destroy();
      fs.promises.unlink(diskPath).catch(() => {});
    };

    // Guard against a file descriptor finishing open right as destroy() is called.
    writeStream.once('close', () => {
      if (aborted) {
        fs.promises.unlink(diskPath).catch(() => {});
      }
    });

    const handleAbort = () => {
      if (finished || aborted) return;
      aborted = true;
      cleanupPartial();
    };

    req.on('aborted', handleAbort);
    req.on('close', () => {
      if (!req.complete && !finished) {
        handleAbort();
      }
    });
    req.on('error', handleAbort);

    writeStream.on('error', () => {
      if (finished || aborted) return;
      aborted = true;
      cleanupPartial();
      req.destroy();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Upload failed' });
      }
    });

    writeStream.on('finish', () => {
      if (aborted) return;
      finished = true;
      activeUploads.delete(diskPath);

      const createdAtMs = Date.now();
      const record = {
        id,
        roomId,
        name: safeName,
        size: writeStream.bytesWritten,
        mime,
        sender,
        senderId,
        targetId,
        targetName,
        createdAt: new Date(createdAtMs).toISOString(),
      };

      files.set(id, {
        record,
        diskPath,
        createdAtMs,
        seq: ++fileSeq,
      });

      deliverTargetedOrBroadcast(roomId, targetId, senderId, {
        type: 'file-added',
        file: record,
      });

      res.status(201).json({ file: record });
    });

    req.pipe(writeStream);
  });

  app.get('/api/files/:id', (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid file id' });
      return;
    }

    const entry = files.get(id);
    if (!entry) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    if (typeof req.query.room === 'string' && normalizeRoomId(req.query.room) !== entry.record.roomId) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    if (!isInsideStorage(entry.diskPath)) {
      res.status(400).json({ error: 'Invalid file path' });
      return;
    }

    const { name, mime } = entry.record;
    const asciiFallback =
      name.replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_') || 'file';
    const rfc5987Name = encodeURIComponent(name).replace(
      /['()*!]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );

    const isSafePreview =
      req.query.preview === '1' && SAFE_PREVIEW_MIMES.has(mime);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', mime || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${isSafePreview ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987Name}`
    );

    const trackPath = entry.diskPath;
    activeDownloads.set(trackPath, (activeDownloads.get(trackPath) || 0) + 1);
    let released = false;
    const releaseDownload = () => {
      if (released) return;
      released = true;
      const next = (activeDownloads.get(trackPath) || 1) - 1;
      if (next <= 0) activeDownloads.delete(trackPath);
      else activeDownloads.set(trackPath, next);
    };
    res.once('close', releaseDownload);

    res.sendFile(entry.diskPath, (err) => {
      releaseDownload();
      if (err && !res.headersSent) {
        if (err.code === 'ENOENT') {
          res.status(404).json({ error: 'File not found' });
        } else {
          res.status(500).json({ error: 'Download failed' });
        }
      }
    });
  });

  app.delete('/api/files/:id', async (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid file id' });
      return;
    }

    const entry = files.get(id);
    if (!entry) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    const reqRoom = req.query.room ?? req.get('x-room-id');
    if (typeof reqRoom === 'string' && normalizeRoomId(reqRoom) !== entry.record.roomId) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    if (!isInsideStorage(entry.diskPath)) {
      res.status(400).json({ error: 'Invalid file path' });
      return;
    }

    files.delete(id);
    try {
      await fs.promises.unlink(entry.diskPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        res.status(500).json({ error: 'Failed to delete file' });
        return;
      }
    }

    broadcastToRoom(entry.record.roomId, { type: 'file-deleted', id });
    res.json({ ok: true, id });
  });

  app.delete('/api/files', async (req, res) => {
    const roomId = normalizeRoomId(req.query.room ?? req.get('x-room-id'));
    const deletedPaths = new Set();

    for (const [id, entry] of files.entries()) {
      if (entry.record.roomId !== roomId) continue;
      if (activeUploads.has(entry.diskPath)) continue;
      if (!isInsideStorage(entry.diskPath)) continue;

      files.delete(id);
      try {
        await fs.promises.unlink(entry.diskPath);
        deletedPaths.add(path.resolve(entry.diskPath));
      } catch (err) {
        if (err?.code === 'ENOENT') {
          deletedPaths.add(path.resolve(entry.diskPath));
        }
      }
    }

    if (roomId === 'DEFAULT') {
      const trackedByOtherRooms = new Set();
      for (const entry of files.values()) {
        trackedByOtherRooms.add(path.resolve(entry.diskPath));
      }

      try {
        const dirEntries = await fs.promises.readdir(storageDir, { withFileTypes: true });
        for (const dirEntry of dirEntries) {
          if (!dirEntry.isFile()) continue;
          const fullPath = path.resolve(storageDir, dirEntry.name);
          if (!isInsideStorage(fullPath)) continue;
          if (activeUploads.has(fullPath) || deletedPaths.has(fullPath) || trackedByOtherRooms.has(fullPath)) {
            continue;
          }

          try {
            await fs.promises.unlink(fullPath);
            deletedPaths.add(fullPath);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          res.status(500).json({ error: 'Failed to clear files' });
          return;
        }
      }
    }

    broadcastToRoom(roomId, { type: 'files-cleared' });
    res.json({ ok: true, cleared: deletedPaths.size });
  });

  // WebSocket hub (room-isolated + WebRTC signaling relay)
  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    let roomId = 'DEFAULT';
    try {
      const parsedReqUrl = new URL(req.url || '/', 'http://localhost');
      roomId = normalizeRoomId(parsedReqUrl.searchParams.get('room'));
    } catch {
      roomId = 'DEFAULT';
    }

    const clientId = generateId();
    const device = {
      id: clientId,
      roomId,
      name: `Device ${clientId.slice(-4)}`,
      deviceType: inferDeviceType(req.headers['user-agent']),
      connectedAt: new Date().toISOString(),
    };

    clients.set(ws, device);
    clientById.set(clientId, ws);

    sendJson(ws, {
      type: 'welcome',
      clientId,
      roomId,
      devices: getDeviceList(roomId),
      files: getFilteredFiles(clientId, roomId),
      messages: [...getRoomMessages(roomId)],
    });

    broadcastToRoom(roomId, {
      type: 'devices',
      devices: getDeviceList(roomId),
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        const str = typeof raw === 'string' ? raw : raw.toString('utf8');
        msg = JSON.parse(str);
      } catch {
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'register' || msg.type === 'rename') {
        if (typeof msg.name === 'string') {
          const cleanName = msg.name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
          if (cleanName) {
            device.name = cleanName;
          }
        }
        if (
          typeof msg.deviceType === 'string' &&
          (msg.deviceType === 'desktop' || msg.deviceType === 'mobile' || msg.deviceType === 'tablet')
        ) {
          device.deviceType = msg.deviceType;
        }
        broadcastToRoom(device.roomId, {
          type: 'devices',
          devices: getDeviceList(device.roomId),
        });
        return;
      }

      if (msg.type === 'rtc-signal') {
        const toId = typeof msg.to === 'string' ? msg.to.trim().slice(0, 64) : '';
        if (!toId || !msg.signal || typeof msg.signal !== 'object') return;
        const targetWs = clientById.get(toId);
        const targetDev = targetWs ? clients.get(targetWs) : undefined;
        if (targetWs && targetDev && targetDev.roomId === device.roomId) {
          sendJson(targetWs, {
            type: 'rtc-signal',
            from: clientId,
            signal: msg.signal,
          });
        }
        return;
      }

      if (msg.type === 'text-share') {
        if (typeof msg.text !== 'string' || msg.text.length === 0 || msg.text.length > 100000) {
          return;
        }

        const cleanSenderName =
          typeof msg.senderName === 'string'
            ? msg.senderName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40) || device.name
            : device.name;

        const rawTarget = typeof msg.targetId === 'string' ? msg.targetId.trim().slice(0, 64) : 'all';
        const targetId = rawTarget || 'all';

        const textMessage = {
          id: generateId(),
          roomId: device.roomId,
          senderId: clientId,
          senderName: cleanSenderName,
          targetId,
          text: msg.text,
          createdAt: new Date().toISOString(),
        };

        if (targetId === 'all') {
          let list = roomMessages.get(device.roomId);
          if (!list) {
            list = [];
            roomMessages.set(device.roomId, list);
          }
          list.push(textMessage);
          if (list.length > MAX_RECENT_MESSAGES) {
            list.shift();
          }
        }

        deliverTargetedOrBroadcast(device.roomId, targetId, clientId, {
          type: 'text-share',
          message: textMessage,
        });
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      clientById.delete(clientId);
      broadcastToRoom(device.roomId, {
        type: 'devices',
        devices: getDeviceList(device.roomId),
      });
    });

    ws.on('error', () => {
      // Prevent uncaught socket errors from crashing the server process.
    });
  });

  const explicitTtl = options.fileTtlMs !== undefined || process.env.FILE_TTL_MS !== undefined;
  const ttlTimer =
    Number.isFinite(fileTtlMs) && fileTtlMs > 0
      ? setInterval(() => {
          const cutoff = Date.now() - fileTtlMs;
          for (const [id, entry] of files.entries()) {
            if (!explicitTtl && entry.record.roomId === 'DEFAULT') continue;
            if (
              entry.createdAtMs <= cutoff &&
              !activeUploads.has(entry.diskPath) &&
              !activeDownloads.has(entry.diskPath)
            ) {
              files.delete(id);
              fs.promises.unlink(entry.diskPath).catch(() => {});
              broadcastToRoom(entry.record.roomId, { type: 'file-deleted', id });
            }
          }
        }, Math.min(60_000, Math.max(5_000, Math.floor(fileTtlMs / 4))))
      : null;
  ttlTimer?.unref?.();

  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  async function start() {
    await fs.promises.mkdir(storageDir, { recursive: true });

    if (cleanOnStart) {
      const entries = await fs.promises.readdir(storageDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.resolve(storageDir, entry.name);
        if (isInsideStorage(fullPath)) {
          await fs.promises.unlink(fullPath).catch(() => {});
        }
      }
    }

    // Disable Node's default request timeout so large/slow LAN transfers do not abort.
    server.requestTimeout = 0;

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const ip = detectLanIp();
    const url = `http://${ip}:${actualPort}`;
    const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1 });

    serverInfo = { url, ip, port: actualPort, qrSvg };

    if (!quiet) {
      const asciiQr = await QRCode.toString(url, { type: 'terminal', small: true });
      console.log(`\nWiFi Drop running at: ${url}\n`);
      console.log(asciiQr);
    }

    return getInfo();
  }

  async function close() {
    clearInterval(heartbeatTimer);
    if (ttlTimer) clearInterval(ttlTimer);

    for (const client of wss.clients) {
      client.terminate();
    }

    await new Promise((resolve) => {
      wss.close(() => resolve());
    });

    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  return {
    app,
    server,
    wss,
    storageDir,
    start,
    close,
    getInfo,
  };
}

// Direct CLI execution guard
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { port, cleanOnStart } = parseCliArgs(process.argv.slice(2));
  const srv = createServer({ port, cleanOnStart });

  const shutdown = async () => {
    try {
      await srv.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await srv.start();
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}
