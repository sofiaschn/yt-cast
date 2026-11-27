#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DAEMON_SRC_DIR="$SCRIPT_DIR/daemon"
EXT_SRC_DIR="$SCRIPT_DIR/extension"

INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/yt-firefox-cast"
SERVICE_NAME="yt-firefox-cast.service"
SERVICE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SERVICE_FILE="$SERVICE_DIR/$SERVICE_NAME"
EXT_ID="yt-local-cast@local.dev"

DEVICE_NAME=""
XPI_PATH=""
DIAL_PORT="8098"
WS_PORT="8765"
UNINSTALL=false
SKIP_FIREWALL=false

usage() {
  cat <<EOF
Usage: ./install.sh [options]

Installs yt-firefox-cast standalone into:
  $INSTALL_DIR
After installation, you can safely delete the cloned/downloaded repo folder.

Options:
  --name "My PC"     Device name shown in the YouTube Cast menu (default: "<hostname> (Firefox)")
  --xpi PATH         Path to signed .xpi file to install into Firefox
  --dial-port PORT   DIAL HTTP port (default: 8098)
  --ws-port PORT     Local WebSocket port (default: 8765)
  --skip-firewall    Skip firewall configuration prompt
  --uninstall        Stop and remove the daemon, systemd service, and Firefox config
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)
      DEVICE_NAME="$2"
      shift 2
      ;;
    --xpi)
      XPI_PATH="$2"
      shift 2
      ;;
    --dial-port)
      DIAL_PORT="$2"
      shift 2
      ;;
    --ws-port)
      WS_PORT="$2"
      shift 2
      ;;
    --skip-firewall)
      SKIP_FIREWALL=true
      shift
      ;;
    --uninstall)
      UNINSTALL=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

find_firefox_profile() {
  local candidates=(
    "$HOME/.mozilla/firefox"
    "${XDG_CONFIG_HOME:-$HOME/.config}/mozilla/firefox"
    "$HOME/snap/firefox/common/.mozilla/firefox"
    "$HOME/.var/app/org.mozilla.firefox/.mozilla/firefox"
  )
  local ff_dir=""
  for dir in "${candidates[@]}"; do
    if [[ -d "$dir" ]]; then
      ff_dir="$dir"
      break
    fi
  done
  if [[ -z "$ff_dir" ]]; then
    return 1
  fi
  local profile=""
  profile=$(find "$ff_dir" -maxdepth 1 -type d -name "*.default-release" | head -n 1 || true)
  if [[ -z "$profile" ]]; then
    profile=$(find "$ff_dir" -maxdepth 1 -type d -name "*.default" | head -n 1 || true)
  fi
  if [[ -n "$profile" ]]; then
    echo "$profile"
    return 0
  fi
  return 1
}

remove_user_js_block() {
  local user_js="$1"
  if [[ -f "$user_js" ]]; then
    sed -i '/^\/\/ BEGIN yt-firefox-cast$/,/^\/\/ END yt-firefox-cast$/d' "$user_js"
  fi
}

if [[ "$UNINSTALL" == true ]]; then
  echo "==> Uninstalling yt-firefox-cast..."
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$SERVICE_FILE"
    systemctl --user daemon-reload 2>/dev/null || true
    echo "    Removed systemd user service."
  fi

  if PROFILE_DIR="$(find_firefox_profile)"; then
    remove_user_js_block "$PROFILE_DIR/user.js"
    rm -f "$PROFILE_DIR/extensions/$EXT_ID.xpi"
    echo "    Cleaned up Firefox profile ($PROFILE_DIR)."
  fi

  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    echo "    Removed $INSTALL_DIR."
  fi

  echo "==> Uninstall complete."
  exit 0
fi

echo "==> Checking prerequisites..."
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Error: node and npm are required (Node.js 18+)." >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "    Node: $NODE_BIN ($("$NODE_BIN" -v))"

echo "==> Building daemon from source..."
npm --prefix "$DAEMON_SRC_DIR" ci --ignore-scripts
npm --prefix "$DAEMON_SRC_DIR" run build

echo "==> Installing standalone daemon to $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR"
rm -rf "$INSTALL_DIR/dist"
cp -r "$DAEMON_SRC_DIR/dist" "$INSTALL_DIR/dist"
cp "$DAEMON_SRC_DIR/package.json" "$INSTALL_DIR/package.json"
cp "$DAEMON_SRC_DIR/package-lock.json" "$INSTALL_DIR/package-lock.json"
npm --prefix "$INSTALL_DIR" ci --omit=dev --ignore-scripts

# Save a standalone uninstaller so the repo folder can be deleted
cp "${BASH_SOURCE[0]}" "$INSTALL_DIR/install.sh"
chmod +x "$INSTALL_DIR/install.sh"
cat > "$INSTALL_DIR/uninstall.sh" <<EOF
#!/usr/bin/env bash
exec "$INSTALL_DIR/install.sh" --uninstall
EOF
chmod +x "$INSTALL_DIR/uninstall.sh"

echo "==> Installing systemd user service ($SERVICE_FILE)..."
mkdir -p "$SERVICE_DIR"

ENV_LINES="Environment=DIAL_PORT=$DIAL_PORT
Environment=WS_PORT=$WS_PORT"
if [[ -n "$DEVICE_NAME" ]]; then
  ENV_LINES="$ENV_LINES
Environment=\"DEVICE_NAME=$DEVICE_NAME\""
fi

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=YouTube Firefox Cast Receiver Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
$ENV_LINES
ExecStart=$NODE_BIN $INSTALL_DIR/dist/index.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload
  systemctl --user enable --now "$SERVICE_NAME"
  echo "    Service enabled and started! Check logs with: journalctl --user -u $SERVICE_NAME -f"
else
  echo "    Warning: systemctl not found. Start manually with: $NODE_BIN \"$INSTALL_DIR/dist/index.js\""
fi

# Firewall setup
if [[ "$SKIP_FIREWALL" == false ]]; then
  echo "==> Checking firewall..."
  if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld 2>/dev/null; then
    read -r -p "    Open UDP 1900 and TCP $DIAL_PORT in firewalld (requires sudo)? [y/N] " ans || ans="n"
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      sudo firewall-cmd --permanent --add-port=1900/udp
      sudo firewall-cmd --permanent --add-port="$DIAL_PORT/tcp"
      sudo firewall-cmd --reload
      echo "    firewalld rules applied."
    fi
  elif command -v ufw >/dev/null 2>&1 && sudo ufw status 2>/dev/null | grep -q "Status: active"; then
    read -r -p "    Open UDP 1900 and TCP $DIAL_PORT in ufw (requires sudo)? [y/N] " ans || ans="n"
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      sudo ufw allow 1900/udp
      sudo ufw allow "$DIAL_PORT/tcp"
      echo "    ufw rules applied."
    fi
  else
    echo "    No active firewalld/ufw detected (make sure UDP 1900 and TCP $DIAL_PORT are allowed on your LAN)."
  fi
fi

# Firefox profile setup
echo "==> Configuring Firefox..."
if PROFILE_DIR="$(find_firefox_profile)"; then
  echo "    Found Firefox profile: $PROFILE_DIR"
  USER_JS="$PROFILE_DIR/user.js"

  read -r -p "    Enable true auto-fullscreen & autoplay in Firefox user.js? [Y/n] " ff_ans || ff_ans="y"
  if [[ ! "$ff_ans" =~ ^[Nn]$ ]]; then
    remove_user_js_block "$USER_JS"
    cat >> "$USER_JS" <<EOF
// BEGIN yt-firefox-cast
user_pref("full-screen-api.allow-trusted-requests-only", false);
user_pref("media.autoplay.default", 0);
// END yt-firefox-cast
EOF
    echo "    Updated $USER_JS (takes effect on next Firefox restart)."
  fi

  # Auto-locate signed .xpi if not passed explicitly
  if [[ -z "$XPI_PATH" ]]; then
    XPI_PATH=$(find "$SCRIPT_DIR" -maxdepth 1 -type f -name "*.xpi" | head -n 1 || true)
  fi

  if [[ -n "$XPI_PATH" && -f "$XPI_PATH" ]]; then
    mkdir -p "$PROFILE_DIR/extensions"
    cp "$XPI_PATH" "$PROFILE_DIR/extensions/$EXT_ID.xpi"
    echo "    Installed signed extension to $PROFILE_DIR/extensions/$EXT_ID.xpi"
    echo "    Restart Firefox to activate the extension."
  else
    echo "    No signed .xpi found in $SCRIPT_DIR."
    if command -v zip >/dev/null 2>&1; then
      rm -f "$INSTALL_DIR/yt-firefox-cast.zip"
      (cd "$EXT_SRC_DIR" && zip -qr "$INSTALL_DIR/yt-firefox-cast.zip" .)
      echo "    Built $INSTALL_DIR/yt-firefox-cast.zip for signing on https://addons.mozilla.org/developers/addon/submit/distribution"
    fi
    echo "    Once you download the signed .xpi, either:"
    echo "      - Drag and drop it into Firefox, OR"
    echo "      - Run: $INSTALL_DIR/install.sh --xpi /path/to/signed.xpi"
  fi
else
  echo "    Could not find a Firefox profile under ~/.mozilla/firefox. Configure Firefox manually (see README.md)."
fi

echo ""
echo "==> Done! Installed standalone to: $INSTALL_DIR"
echo "    You can safely delete $SCRIPT_DIR now."
echo "    To uninstall anytime, run: $INSTALL_DIR/uninstall.sh"
