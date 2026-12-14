import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createServer, sanitizeFilename } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wifi-drop-test-'));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(
    tempDirs.map((dir) => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}))
  );
});

async function startTestServer(t, options = {}) {
  const tmpDir = await makeTempDir();
  const srv = createServer({
    port: 0,
    host: '127.0.0.1',
    storageDir: tmpDir,
    quiet: true,
    ...options,
  });
  const info = await srv.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const wsUrl = `ws://127.0.0.1:${info.port}`;

  t.after(async () => {
    await srv.close();
  });

  return { srv, info, baseUrl, wsUrl, tmpDir };
}

function connectWsClient(t, wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const queue = [];
    const waiters = [];

    const flushWaiters = () => {
      for (let i = 0; i < waiters.length; i += 1) {
        const waiter = waiters[i];
        const matchIdx = queue.findIndex(waiter.predicate);
        if (matchIdx !== -1) {
          const [msg] = queue.splice(matchIdx, 1);
          waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          i -= 1;
        }
      }
    };

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      queue.push(msg);
      flushWaiters();
    });

    const nextMessage = (predicate = () => true, timeoutMs = 3000) => {
      const existingIdx = queue.findIndex(predicate);
      if (existingIdx !== -1) {
        return Promise.resolve(queue.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
        }, timeoutMs);
        const entry = { predicate, resolve: res, reject: rej, timer };
        waiters.push(entry);
      });
    };

    const expectNoMessage = (predicate, waitMs = 180) =>
      new Promise((res, rej) => {
        const existingIdx = queue.findIndex(predicate);
        if (existingIdx !== -1) {
          rej(new Error(`Unexpected WS message already queued: ${JSON.stringify(queue[existingIdx])}`));
          return;
        }
        const entry = {
          predicate,
          resolve: (msg) => {
            clearTimeout(timer);
            rej(new Error(`Unexpected WS message received: ${JSON.stringify(msg)}`));
          },
          reject: rej,
          timer: null,
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          res();
        }, waitMs);
        entry.timer = timer;
        waiters.push(entry);
      });

    ws.once('error', reject);
    ws.once('open', () => {
      t.after(() => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      });
      resolve({ ws, nextMessage, expectNoMessage });
    });
  });
}

describe('WiFi Drop integration tests', () => {
  it('1. serves offline static UI with no external script/link CDNs and no crypto.randomUUID', async (t) => {
    const { baseUrl } = await startTestServer(t);
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/i);

    const html = await res.text();
    assert.match(html, /<!DOCTYPE html>/i);
    assert.equal(/<script\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i.test(html), false);
    assert.equal(/<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i.test(html), false);
    assert.equal(html.includes('crypto.randomUUID'), false);
  });

  it('2. returns server LAN info and SVG QR markup from GET /api/info', async (t) => {
    const { baseUrl, info } = await startTestServer(t);
    const res = await fetch(`${baseUrl}/api/info`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/i);

    const body = await res.json();
    assert.equal(typeof body.ip, 'string');
    assert.ok(body.ip.length > 0);
    assert.equal(body.port, info.port);
    assert.ok(Number.isInteger(body.port) && body.port > 0);
    assert.equal(body.url, `http://${body.ip}:${body.port}`);
    assert.equal(typeof body.qrSvg, 'string');
    assert.ok(body.qrSvg.includes('<svg'));
    assert.ok(body.qrSvg.includes('</svg>'));
  });

  it('3. coordinates WebSocket welcome, device registration, broadcast text-share, and private targeted text-share', async (t) => {
    const { wsUrl } = await startTestServer(t);

    const c1 = await connectWsClient(t, wsUrl);
    const w1 = await c1.nextMessage((m) => m.type === 'welcome');
    assert.ok(w1.clientId);
    assert.ok(Array.isArray(w1.devices));
    assert.ok(Array.isArray(w1.files));
    assert.ok(Array.isArray(w1.messages));

    const c2 = await connectWsClient(t, wsUrl);
    const w2 = await c2.nextMessage((m) => m.type === 'welcome');
    const c3 = await connectWsClient(t, wsUrl);
    const w3 = await c3.nextMessage((m) => m.type === 'welcome');

    // Device registration updates all clients
    c1.ws.send(JSON.stringify({ type: 'register', name: 'Pixel 8', deviceType: 'mobile' }));

    const [d1, d2, d3] = await Promise.all([
      c1.nextMessage((m) => m.type === 'devices' && m.devices.some((d) => d.id === w1.clientId && d.name === 'Pixel 8')),
      c2.nextMessage((m) => m.type === 'devices' && m.devices.some((d) => d.id === w1.clientId && d.name === 'Pixel 8')),
      c3.nextMessage((m) => m.type === 'devices' && m.devices.some((d) => d.id === w1.clientId && d.name === 'Pixel 8')),
    ]);
    for (const devMsg of [d1, d2, d3]) {
      const registered = devMsg.devices.find((d) => d.id === w1.clientId);
      assert.equal(registered.deviceType, 'mobile');
    }

    // Broadcast text-share reaches all peers
    c1.ws.send(JSON.stringify({
      type: 'text-share',
      text: 'Hello everyone https://local.test/docs',
      senderName: 'Pixel 8',
      targetId: 'all',
    }));

    const [b1, b2, b3] = await Promise.all([
      c1.nextMessage((m) => m.type === 'text-share' && m.message?.text.includes('Hello everyone')),
      c2.nextMessage((m) => m.type === 'text-share' && m.message?.text.includes('Hello everyone')),
      c3.nextMessage((m) => m.type === 'text-share' && m.message?.text.includes('Hello everyone')),
    ]);
    assert.equal(b1.message.targetId, 'all');
    assert.equal(b2.message.senderId, w1.clientId);
    assert.equal(b3.message.senderName, 'Pixel 8');

    // Targeted text-share reaches ONLY target + sender
    c1.ws.send(JSON.stringify({
      type: 'text-share',
      text: 'Private secret for c2',
      senderName: 'Pixel 8',
      targetId: w2.clientId,
    }));

    const [p1, p2] = await Promise.all([
      c1.nextMessage((m) => m.type === 'text-share' && m.message?.text === 'Private secret for c2'),
      c2.nextMessage((m) => m.type === 'text-share' && m.message?.text === 'Private secret for c2'),
      c3.expectNoMessage((m) => m.type === 'text-share' && m.message?.text === 'Private secret for c2'),
    ]);
    assert.equal(p1.message.targetId, w2.clientId);
    assert.equal(p2.message.senderId, w1.clientId);

    // Late-joining client receives public history only, never private targeted messages
    const c4 = await connectWsClient(t, wsUrl);
    const w4 = await c4.nextMessage((m) => m.type === 'welcome');
    assert.ok(w4.messages.some((m) => m.text === 'Hello everyone https://local.test/docs'));
    assert.equal(w4.messages.some((m) => m.text === 'Private secret for c2'), false);
  });

  it('4. streams binary/JSON uploads, serves exact byte-for-byte downloads, enforces preview safety, and isolates targeted uploads', async (t) => {
    const { baseUrl, wsUrl } = await startTestServer(t);

    const c1 = await connectWsClient(t, wsUrl);
    const w1 = await c1.nextMessage((m) => m.type === 'welcome');
    const c2 = await connectWsClient(t, wsUrl);
    const w2 = await c2.nextMessage((m) => m.type === 'welcome');
    const c3 = await connectWsClient(t, wsUrl);
    const w3 = await c3.nextMessage((m) => m.type === 'welcome');

    c2.ws.send(JSON.stringify({ type: 'register', name: 'Workstation' }));
    await c1.nextMessage((m) => m.type === 'devices' && m.devices.some((d) => d.id === w2.clientId && d.name === 'Workstation'));

    // 4a. Binary PNG upload with Unicode/spaced filename
    const binaryPayload = crypto.randomBytes(128 * 1024 + 37);
    const unicodeFilename = 'résumé photo (1).png';
    const upRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'X-File-Name': encodeURIComponent(unicodeFilename),
        'X-Sender-Name': encodeURIComponent("Alice's Phone"),
        'X-Sender-Id': w1.clientId,
        'Content-Type': 'application/octet-stream',
      },
      body: binaryPayload,
    });
    assert.equal(upRes.status, 201);
    const { file: pngFile } = await upRes.json();
    assert.equal(pngFile.name, unicodeFilename);
    assert.equal(pngFile.size, binaryPayload.length);
    assert.equal(pngFile.mime, 'image/png');
    assert.equal(pngFile.sender, "Alice's Phone");
    assert.equal(pngFile.targetId, 'all');

    // Broadcast WS file-added
    await Promise.all([
      c1.nextMessage((m) => m.type === 'file-added' && m.file?.id === pngFile.id),
      c2.nextMessage((m) => m.type === 'file-added' && m.file?.id === pngFile.id),
      c3.nextMessage((m) => m.type === 'file-added' && m.file?.id === pngFile.id),
    ]);

    // Listed in GET /api/files
    const listRes = await fetch(`${baseUrl}/api/files`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.files.some((f) => f.id === pngFile.id));

    // Byte-for-byte download + headers
    const dlRes = await fetch(`${baseUrl}/api/files/${pngFile.id}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    const disp = dlRes.headers.get('content-disposition') || '';
    assert.match(disp, /^attachment;/i);
    assert.ok(disp.includes("filename*=UTF-8''"));
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBuf, binaryPayload);

    // Safe raster image preview (?preview=1)
    const pngPreviewRes = await fetch(`${baseUrl}/api/files/${pngFile.id}?preview=1`);
    assert.equal(pngPreviewRes.status, 200);
    assert.match(pngPreviewRes.headers.get('content-disposition') || '', /^inline;/i);
    assert.equal(pngPreviewRes.headers.get('content-type'), 'image/png');

    // 4b. SVG must NEVER be served inline even with ?preview=1 and spoofed Content-Type
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgUp = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'X-File-Name': encodeURIComponent('vector.svg'),
        'Content-Type': 'image/png',
      },
      body: svgBytes,
    });
    assert.equal(svgUp.status, 201);
    const { file: svgFile } = await svgUp.json();
    assert.equal(svgFile.mime, 'image/svg+xml');

    const svgPreviewRes = await fetch(`${baseUrl}/api/files/${svgFile.id}?preview=1`);
    assert.equal(svgPreviewRes.status, 200);
    assert.equal(svgPreviewRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(svgPreviewRes.headers.get('content-disposition') || '', /^attachment;/i);

    // 4c. Raw .json upload streams untouched without express.json() interference
    const rawJsonBytes = Buffer.from('{\n  "raw": true,\n  "keepSpacing": [1, 2, 3]\n}\n');
    const jsonUp = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'X-File-Name': 'config.json',
        'Content-Type': 'application/json',
      },
      body: rawJsonBytes,
    });
    assert.equal(jsonUp.status, 201);
    const { file: jsonFile } = await jsonUp.json();
    assert.equal(jsonFile.size, rawJsonBytes.length);
    const jsonDl = Buffer.from(await (await fetch(`${baseUrl}/api/files/${jsonFile.id}`)).arrayBuffer());
    assert.deepEqual(jsonDl, rawJsonBytes);

    // 4d. Targeted file upload visibility
    const privBytes = Buffer.from('top secret bytes');
    const privUp = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'X-File-Name': 'secret.txt',
        'X-Sender-Name': 'Pixel 8',
        'X-Sender-Id': w1.clientId,
        'X-Target-Id': w2.clientId,
      },
      body: privBytes,
    });
    assert.equal(privUp.status, 201);
    const { file: privFile } = await privUp.json();
    assert.equal(privFile.targetId, w2.clientId);
    assert.equal(privFile.targetName, 'Workstation');

    await Promise.all([
      c1.nextMessage((m) => m.type === 'file-added' && m.file?.id === privFile.id),
      c2.nextMessage((m) => m.type === 'file-added' && m.file?.id === privFile.id),
      c3.expectNoMessage((m) => m.type === 'file-added' && m.file?.id === privFile.id),
    ]);

    const c1Files = (await (await fetch(`${baseUrl}/api/files?clientId=${w1.clientId}`)).json()).files;
    const c2Files = (await (await fetch(`${baseUrl}/api/files?clientId=${w2.clientId}`)).json()).files;
    const c3Files = (await (await fetch(`${baseUrl}/api/files?clientId=${w3.clientId}`)).json()).files;
    const publicFiles = (await (await fetch(`${baseUrl}/api/files`)).json()).files;

    assert.ok(c1Files.some((f) => f.id === privFile.id));
    assert.ok(c2Files.some((f) => f.id === privFile.id));
    assert.equal(c3Files.some((f) => f.id === privFile.id), false);
    assert.equal(publicFiles.some((f) => f.id === privFile.id), false);
  });

  it('5. supports single-file delete and clear-all with disk cleanup and WS notifications', async (t) => {
    const { baseUrl, wsUrl, tmpDir } = await startTestServer(t);
    const wsClient = await connectWsClient(t, wsUrl);
    await wsClient.nextMessage((m) => m.type === 'welcome');

    const up1 = await (await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'X-File-Name': 'first.txt' },
      body: 'one',
    })).json();
    const up2 = await (await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'X-File-Name': 'second.txt' },
      body: 'two',
    })).json();

    assert.equal((await fs.promises.readdir(tmpDir)).length, 2);

    // Single delete
    const delOne = await fetch(`${baseUrl}/api/files/${up1.file.id}`, { method: 'DELETE' });
    assert.equal(delOne.status, 200);
    assert.deepEqual(await delOne.json(), { ok: true, id: up1.file.id });

    await wsClient.nextMessage((m) => m.type === 'file-deleted' && m.id === up1.file.id);

    const diskAfterOne = await fs.promises.readdir(tmpDir);
    assert.equal(diskAfterOne.length, 1);
    assert.ok(diskAfterOne[0].startsWith(up2.file.id));

    const listAfterOne = (await (await fetch(`${baseUrl}/api/files`)).json()).files;
    assert.equal(listAfterOne.length, 1);
    assert.equal(listAfterOne[0].id, up2.file.id);

    const missingDl = await fetch(`${baseUrl}/api/files/${up1.file.id}`);
    assert.equal(missingDl.status, 404);

    // Clear all
    const delAll = await fetch(`${baseUrl}/api/files`, { method: 'DELETE' });
    assert.equal(delAll.status, 200);
    const delAllJson = await delAll.json();
    assert.equal(delAllJson.ok, true);
    assert.equal(delAllJson.cleared, 1);

    await wsClient.nextMessage((m) => m.type === 'files-cleared');

    assert.deepEqual(await fs.promises.readdir(tmpDir), []);
    const listAfterClear = (await (await fetch(`${baseUrl}/api/files`)).json()).files;
    assert.deepEqual(listAfterClear, []);
  });

  it('6. cleans up partial files on disk when an upload request aborts mid-stream', async (t) => {
    const { info, baseUrl, tmpDir } = await startTestServer(t);

    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: info.port,
        path: '/api/upload',
        method: 'POST',
        headers: {
          'X-File-Name': 'partial-abort.bin',
          'Content-Length': String(1024 * 1024),
        },
      });

      req.on('error', () => {
        // Expected ECONNRESET on destroy
      });

      req.write(Buffer.alloc(64 * 1024, 0xaa), () => {
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });
    });

    // Allow async unlink on close/aborted handlers to settle
    await new Promise((r) => setTimeout(r, 120));

    assert.deepEqual(await fs.promises.readdir(tmpDir), []);
    const listJson = await (await fetch(`${baseUrl}/api/files`)).json();
    assert.deepEqual(listJson.files, []);
  });

  it('7. sanitizes traversal filenames and rejects path-traversal route IDs', async (t) => {
    const { baseUrl, tmpDir } = await startTestServer(t);

    assert.equal(sanitizeFilename('../../evil.txt'), 'evil.txt');
    assert.equal(sanitizeFilename('..\\..\\evil.txt'), 'evil.txt');
    assert.equal(sanitizeFilename('  ..evil'), 'evil');
    assert.equal(sanitizeFilename('..'), 'file');

    for (const rawHeader of ['../../evil.txt', '..\\..\\evil.txt', '%2e%2e%2f%2e%2e%2fevil.txt']) {
      const upRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'X-File-Name': rawHeader },
        body: 'payload',
      });
      assert.equal(upRes.status, 201);
      const { file } = await upRes.json();
      assert.equal(file.name, 'evil.txt');
    }

    const storedNames = await fs.promises.readdir(tmpDir);
    assert.equal(storedNames.length, 3);
    for (const entry of storedNames) {
      assert.ok(entry.endsWith('__evil.txt'));
    }

    // Route parameter traversal attempts must return 400 or 404
    const getTraversal = await fetch(`${baseUrl}/api/files/..%2Fpackage.json`);
    assert.ok(getTraversal.status === 400 || getTraversal.status === 404);

    const delTraversal = await fetch(`${baseUrl}/api/files/..%2Fserver.js`, { method: 'DELETE' });
    assert.ok(delTraversal.status === 400 || delTraversal.status === 404);

    // Confirm workspace files remain intact
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package.json')));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'server.js')));
  });

  it('8. CLI startup prints LAN URL and ASCII QR, serves /, avoids repo .shared-files, and exits cleanly on SIGTERM', async (t) => {
    const tmpDir = await makeTempDir();
    const repoSharedDir = path.join(REPO_ROOT, '.shared-files');
    const existedBefore = fs.existsSync(repoSharedDir);

    const child = spawn(process.execPath, ['server.js', '--port', '0'], {
      cwd: REPO_ROOT,
      env: { ...process.env, STORAGE_DIR: tmpDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });

    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const urlMatch = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`CLI startup timed out. stdout=${stdout}\nstderr=${stderr}`));
      }, 6000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const match = stdout.match(/http:\/\/[^\s:]+:(\d+)/);
        // Wait for URL plus ASCII QR block characters after it
        if (match && /[█▄▀]/.test(stdout.slice(match.index))) {
          clearTimeout(timeout);
          resolve(match);
        }
      });

      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        reject(new Error(`CLI exited prematurely (code=${code}, signal=${signal}). stderr=${stderr}`));
      });
    });

    const port = Number(urlMatch[1]);
    assert.ok(port > 0);

    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /WiFi Drop/);

    if (!existedBefore) {
      assert.equal(fs.existsSync(repoSharedDir), false);
    }

    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI did not exit on SIGTERM')), 5000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    child.kill('SIGTERM');
    const { code, signal } = await exitPromise;
    assert.equal(code, 0);
    assert.equal(signal, null);
  });

  it('9. serves offline PWA manifest, SVG icon, and service worker routes with zero innerHTML in UI', async (t) => {
    const { baseUrl } = await startTestServer(t);

    const [manifestRes, iconRes, swRes, htmlRes] = await Promise.all([
      fetch(`${baseUrl}/manifest.webmanifest`),
      fetch(`${baseUrl}/icon.svg`),
      fetch(`${baseUrl}/sw.js`),
      fetch(`${baseUrl}/`),
    ]);

    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.short_name, 'WiFi Drop');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons[0].src === '/icon.svg');

    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers.get('content-type') || '', /image\/svg\+xml/i);
    assert.ok((await iconRes.text()).includes('<svg'));

    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('content-type') || '', /javascript/i);
    assert.match(await swRes.text(), /addEventListener\('fetch'/);

    const html = await htmlRes.text();
    assert.equal(html.includes('.innerHTML'), false);
  });

  it('10. isolates rooms, relays WebRTC signals within a room, and builds public HTTPS room QR URLs', async (t) => {
    const { baseUrl, wsUrl } = await startTestServer(t);

    // Public host + room QR generation (use http.get so Node does not strip Host header per Fetch spec)
    const infoRes = await new Promise((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/info?room=abc123`,
        {
          headers: {
            Host: 'wifidrop.onrender.com',
            'X-Forwarded-Proto': 'https',
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          });
        }
      );
      req.on('error', reject);
    });
    assert.equal(infoRes.status, 200);
    const infoBody = infoRes.body;
    assert.equal(infoBody.url, 'https://wifidrop.onrender.com/?room=ABC123');
    assert.equal(infoBody.roomId, 'ABC123');
    assert.equal(infoBody.isPublic, true);
    assert.ok(infoBody.qrSvg.includes('<svg'));

    // Connect two clients in ROOMA and one in ROOMB
    const a1 = await connectWsClient(t, `${wsUrl}/?room=ROOMA`);
    const wa1 = await a1.nextMessage((m) => m.type === 'welcome');
    const a2 = await connectWsClient(t, `${wsUrl}/?room=ROOMA`);
    const wa2 = await a2.nextMessage((m) => m.type === 'welcome');
    const b1 = await connectWsClient(t, `${wsUrl}/?room=ROOMB`);
    const wb1 = await b1.nextMessage((m) => m.type === 'welcome');

    assert.equal(wa1.roomId, 'ROOMA');
    assert.equal(wb1.roomId, 'ROOMB');
    assert.equal(wb1.devices.some((d) => d.id === wa1.clientId), false);

    // WebRTC signaling succeeds within ROOMA and is blocked across ROOMA -> ROOMB
    a1.ws.send(JSON.stringify({ type: 'rtc-signal', to: wa2.clientId, signal: { sdp: { type: 'offer', sdp: 'v=0' } } }));
    const sig = await a2.nextMessage((m) => m.type === 'rtc-signal');
    assert.equal(sig.from, wa1.clientId);
    assert.equal(sig.signal.sdp.type, 'offer');

    a1.ws.send(JSON.stringify({ type: 'rtc-signal', to: wb1.clientId, signal: { sdp: { type: 'offer', sdp: 'v=0' } } }));
    await b1.expectNoMessage((m) => m.type === 'rtc-signal');

    // Room-scoped uploads and Clear All isolation
    const upA = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'X-File-Name': 'roomA.txt', 'X-Room-Id': 'ROOMA' },
      body: 'alpha-data',
    });
    assert.equal(upA.status, 201);
    const { file: fileA } = await upA.json();

    const upB = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'X-File-Name': 'roomB.txt', 'X-Room-Id': 'ROOMB' },
      body: 'beta-data',
    });
    assert.equal(upB.status, 201);
    const { file: fileB } = await upB.json();

    await b1.expectNoMessage((m) => m.type === 'file-added' && m.file?.id === fileA.id);

    const listA = await (await fetch(`${baseUrl}/api/files?room=ROOMA`)).json();
    assert.deepEqual(listA.files.map((f) => f.id), [fileA.id]);

    // Clearing ROOMA must leave ROOMB intact
    const delA = await fetch(`${baseUrl}/api/files?room=ROOMA`, { method: 'DELETE' });
    assert.equal(delA.status, 200);

    const checkB = await fetch(`${baseUrl}/api/files/${fileB.id}?room=ROOMB`);
    assert.equal(checkB.status, 200);
    assert.equal(await checkB.text(), 'beta-data');
  });
});
