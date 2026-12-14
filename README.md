# WiFi Drop (`wifi-file-drop`)

> **Zero-install local Wi-Fi & room-based P2P file and text sharing web app with QR code pairing — built with Node.js, WebSockets, and WebRTC.**

![Node.js](https://img.shields.io/badge/Node.js-20%2B-18181B?style=flat-square&logo=node.js&logoColor=FACC15)
![WebSockets](https://img.shields.io/badge/Realtime-WebSocket%20%2B%20WebRTC%20P2P-7C3AED?style=flat-square)
![Offline Ready](https://img.shields.io/badge/Offline%20LAN-Zero%20External%20CDNs-FACC15?style=flat-square)
![Tests](https://img.shields.io/badge/Tests-10%2F10%20Passing-16A34A?style=flat-square)

![WiFi Drop UI Preview](./assets/preview.jpg)

---

## Why WiFi Drop?

Transferring files, screenshots, links, or OTPs between **PC ↔ Mobile** and **PC ↔ PC** shouldn't require cloud uploads, cables, or installing apps on every device.

**WiFi Drop** runs a lightweight Node.js server (or deploys online with private rooms) so any device can scan a QR code and share files and text immediately.

---

## Key Features

- **Instant QR Pairing & Smart LAN Detection:** Auto-detects the host PC's real Wi-Fi/Ethernet IPv4 address (deprioritizing VirtualBox `192.168.56.*`, Windows Hotspot `192.168.137.*`, VPNs, and WSL/Hyper-V), prints an ASCII QR code in the terminal, and includes a **Switch adapter** selector inside the **Connect Device** modal when multiple network adapters exist.
- **Hybrid Transfer Engine (`P2P Direct` + HTTP Streaming):**
  - **WebRTC DataChannel (`<= 512 MB`):** Transfers files directly peer-to-peer (`64 KB` chunks with `bufferedAmountLowThreshold` backpressure) when peers are connected in the same room, updating **Shared Files** on both sender and receiver.
  - **HTTP Disk Streaming Fallback:** Uses raw `req.pipe(fs.createWriteStream(...))` and `res.sendFile(...)` (`requestTimeout = 0`) for flat RAM usage even on multi-GB files or strict networks.
- **Private Rooms & Local Mode:**
  - Defaults to an instant shared `Local` room on home/office Wi-Fi (`localhost` / LAN IP).
  - Automatically generates a 6-character private room (`?room=XXXXXX`) when hosted on a public domain, with room-isolated devices, files, messages, and WebRTC signaling.
- **Live Device Targeting:** Click **Everyone** or tap/drop files directly onto any connected device pill to send privately.
- **Text, Link & OTP Sharing:** Real-time messaging with clickable link detection (`Open`), automatic OTP/code chip highlighting, `Ctrl/Cmd + Enter` send, and 1-tap `Copy` / `Paste & Send`.
- **100% Offline-Ready & Installable PWA:** Zero external JS, CSS, font, or icon CDNs in the UI (`public/index.html`); serves `/manifest.webmanifest`, `/icon.svg`, and `/sw.js` directly from `server.js`.
- **1-Click Launchers:** Includes automated startup scripts for **Windows** (`Start-Windows.bat` / `windows-setup.bat`) and **Linux** (`start-linux.sh`).

---

## Architecture

```mermaid
flowchart LR
    Host["Host PC / Server (Node.js :3000)"] -- "Terminal ASCII QR + GET /api/info (SVG QR)" --> BrowserA["Sender Browser (PC / Phone)"]
    Host -- "Same Wi-Fi / ?room=XXXXXX" --> BrowserB["Receiver Browser (Phone / PC)"]
    BrowserA <-- "WebSocket (Devices, Text, Room Sync, RTC Signaling)" --> Host
    Host <-- "WebSocket" --> BrowserB
    BrowserA <-- "WebRTC DataChannel (P2P Direct <= 512 MB)" --> BrowserB
    BrowserA -- "Fallback: Raw HTTP Stream POST /api/upload" --> Host
    Host -- "GET /api/files/:id (Disk Stream + Range)" --> BrowserB
```

### Engineering & Security Highlights

- **Zero-RAM Streaming:** Raw binary upload streams bypass multipart form parsers and pipe straight to `.shared-files/`, cleaning up partial files automatically if a client aborts mid-upload.
- **Strict Path & Header Hardening:** `sanitizeFilename()` strips traversal prefixes and unsafe characters; storage operations validate path containment inside `.shared-files/`; preview mode (`?preview=1`) restricts inline rendering strictly to raster images (`jpeg`, `png`, `gif`, `webp`) with `X-Content-Type-Options: nosniff`.
- **Safe Client Rendering:** Constructs all dynamic DOM and SVG elements without `.innerHTML` or `crypto.randomUUID` (works on plain `http://<LAN-IP>` origins where `crypto.randomUUID` is unavailable in browsers).
- **Download-Safe Cloud Cleanup:** Relayed files in online rooms expire after `FILE_TTL_MS` (default 1 hour) while protecting active uploads and active downloads (`activeDownloads`), and local `DEFAULT` room files are preserved until manually cleared.

---

## Quick Start

### Windows (1-Click)
Double-click **`Start-Windows.bat`**:
- Auto-checks/installs Node.js LTS via `winget` (if missing)
- Runs `npm install` on first launch
- Adds Windows Firewall rules for port `3000` + `node.exe` across all network profiles and converts any inbound `Block` rules on `node.exe`
- Restarts any stale background `server.js` and opens `http://localhost:3000`

*(Want WiFi Drop to start silently every time Windows boots? Run **`windows-setup.bat`** and choose `[1]`.)*

### Linux (1-Click)
```bash
chmod +x start-linux.sh
./start-linux.sh
```
- Auto-checks/installs Node.js v20+ (`apt`, `dnf`, `pacman`, `zypper`, or `snap`) and npm dependencies
- Opens `3000/tcp` if `ufw` is active
- Creates a Desktop / App Menu shortcut (`WiFi-Drop.desktop`) on first run and opens `http://localhost:3000`

### Manual Run (Any OS with Node.js 20+)
```bash
npm install
npm start
```
Optional CLI flags & environment variables:
```bash
node server.js --port 8080 --clean   # Custom port + clear .shared-files on startup
HOST_IP=192.168.1.50 npm start       # Override detected LAN IP
```

### Deploy Online (Render Blueprint)
This repo includes `render.yaml` for free Web Service deployment on [Render](https://render.com) (note: persistent WebSockets require a Node web service rather than serverless functions).

---

## Troubleshooting (LAN & Windows)

- **Phone can't open the scanned QR URL:**
  - Verify the QR shows your router LAN IP (e.g. `192.168.0.x` / `192.168.1.x`) and not a virtual adapter like `192.168.56.1`. If your PC has multiple adapters, click **Connect Device → Switch adapter**.
  - Confirm PC (Ethernet/Wi-Fi) and Phone (Wi-Fi) are on the **same router/subnet** (`ipconfig` on Windows vs Phone Wi-Fi IP) and that **AP / Client Isolation** is disabled on your router.
  - If a third-party antivirus firewall (Kaspersky, Avast, McAfee, Bitdefender) is active on Windows, allow inbound TCP port `3000` / `node.exe`.

---

## Testing

The project uses Node's built-in test runner (`node:test`) with zero extra test dependencies:

```bash
npm test
```

Verified integration test coverage (`tests/server.test.js` — **10/10 passing**):
1. Offline UI verification (zero external script/link CDNs, no `crypto.randomUUID`, no `.innerHTML`)
2. `GET /api/info` LAN URL & server-side SVG QR generation
3. WebSocket registration, device list sync, broadcast & private `text-share`
4. Streaming upload/download byte-for-byte integrity, safe image preview, and targeted upload isolation
5. Single-file `DELETE` and `Clear All` disk cleanup + WebSocket sync
6. Mid-stream aborted upload partial file cleanup
7. Filename sanitization and path-traversal rejection
8. CLI startup (terminal URL + ASCII QR) and graceful `SIGTERM` shutdown
9. PWA `/manifest.webmanifest`, `/icon.svg`, and `/sw.js` endpoints
10. Multi-room isolation, room-scoped WebRTC signaling relay, and public HTTPS room QR generation

---

## Project Structure

```text
wifi-file-drop/
├── assets/
│   └── preview.jpg        # UI screenshot for README
├── public/
│   └── index.html         # Self-contained offline UI (3D Clay theme + WebRTC P2P)
├── tests/
│   └── server.test.js     # Integration test suite (10 tests)
├── server.js              # Express + WebSocket + QR + streaming upload/download server
├── package.json           # Minimal dependencies (express, ws, qrcode)
├── Start-Windows.bat      # 1-click Windows launcher
├── windows-setup.bat      # Optional Windows login auto-start setup/uninstall
├── start-linux.sh         # 1-click Linux launcher + Desktop shortcut installer
└── render.yaml            # Render Web Service deployment blueprint
```

---

## License

MIT
