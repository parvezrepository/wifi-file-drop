#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PORT_NUM="${PORT:-3000}"
CHECK_ONLY=0
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --port)
      if [[ $# -lt 2 ]]; then
        echo "Error: --port requires a value" >&2
        exit 1
      fi
      PORT_NUM="$2"
      shift 2
      ;;
    --port=*)
      PORT_NUM="${1#--port=}"
      shift
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

# Load nvm if available and node isn't already on PATH
if ! command -v node >/dev/null 2>&1 && [[ -s "${HOME}/.nvm/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "${HOME}/.nvm/nvm.sh"
fi

install_node_linux() {
  echo "[*] Node.js not found. Attempting automatic installation..."
  if command -v apt-get >/dev/null 2>&1; then
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs
    else
      sudo apt-get update && sudo apt-get install -y nodejs npm
    fi
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y nodejs npm
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -Sy --noconfirm nodejs npm
  elif command -v zypper >/dev/null 2>&1; then
    sudo zypper install -y nodejs20 npm20 || sudo zypper install -y nodejs npm
  elif command -v snap >/dev/null 2>&1; then
    sudo snap install node --classic
  else
    echo "[!] No supported package manager found. Install Node.js v20+ from https://nodejs.org/" >&2
    exit 1
  fi
}

if ! command -v node >/dev/null 2>&1; then
  install_node_linux
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  echo "[!] Node.js v20+ is required (found $(node -v 2>/dev/null || echo 'none'))." >&2
  echo "    Please upgrade Node.js to v20 LTS from https://nodejs.org/" >&2
  exit 1
fi

if [[ ! -d "$SCRIPT_DIR/node_modules/express" || ! -d "$SCRIPT_DIR/node_modules/ws" || ! -d "$SCRIPT_DIR/node_modules/qrcode" ]]; then
  echo "[*] Installing required packages (first time only)..."
  npm install
fi

# Create Desktop & App Menu shortcut on first run for true 1-click GUI launch
create_desktop_shortcut() {
  local desktop_entry="[Desktop Entry]
Type=Application
Name=WiFi Drop
Comment=Instant local Wi-Fi file and text sharing
Exec=\"$SCRIPT_DIR/start-linux.sh\"
Path=$SCRIPT_DIR
Terminal=true
Categories=Network;Utility;
"
  local app_dir="${HOME}/.local/share/applications"
  mkdir -p "$app_dir"
  if [[ ! -f "$app_dir/wifi-drop.desktop" ]]; then
    printf '%s' "$desktop_entry" > "$app_dir/wifi-drop.desktop"
    chmod +x "$app_dir/wifi-drop.desktop" 2>/dev/null || true
  fi
  if [[ -d "${HOME}/Desktop" && ! -f "${HOME}/Desktop/WiFi-Drop.desktop" ]]; then
    printf '%s' "$desktop_entry" > "${HOME}/Desktop/WiFi-Drop.desktop"
    chmod +x "${HOME}/Desktop/WiFi-Drop.desktop" 2>/dev/null || true
  fi
}

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  echo "[OK] Linux launcher check passed (Node $(node -v), deps ready, port $PORT_NUM)."
  exit 0
fi

create_desktop_shortcut

# Allow UFW firewall rule if ufw is active and port isn't open yet
if command -v ufw >/dev/null 2>&1; then
  if ufw status 2>/dev/null | grep -qi "Status: active"; then
    if ! ufw status 2>/dev/null | grep -qE "(^|[[:space:]])${PORT_NUM}/tcp"; then
      echo "[*] UFW firewall is active. Opening port ${PORT_NUM}/tcp for LAN devices..."
      sudo ufw allow "${PORT_NUM}/tcp" || true
    fi
  fi
fi

is_server_up() {
  node -e "
    const http = require('node:http');
    const req = http.get('http://127.0.0.1:${PORT_NUM}/api/info', (res) => {
      process.exit(res.statusCode === 200 ? 0 : 1);
    });
    req.setTimeout(800, () => { req.destroy(); process.exit(1); });
    req.on('error', () => process.exit(1));
  " >/dev/null 2>&1
}

open_browser() {
  local url="http://localhost:${PORT_NUM}"
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 &
  fi
}

if is_server_up; then
  echo "[*] WiFi Drop is already running! Opening http://localhost:${PORT_NUM} ..."
  open_browser
  exit 0
fi

# Open browser automatically once the server starts listening
(
  for _ in $(seq 1 40); do
    if is_server_up; then
      open_browser
      break
    fi
    sleep 0.25
  done
) &

echo "[*] Starting WiFi Drop on port ${PORT_NUM}..."
exec node "$SCRIPT_DIR/server.js" --port "$PORT_NUM" "${EXTRA_ARGS[@]}"
