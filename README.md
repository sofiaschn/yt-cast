# yt-firefox-cast

Cast videos from the YouTube mobile app straight to **normal desktop YouTube in Firefox** — no YouTube TV mode, no third-party extensions, full mouse/keyboard support, and your existing browser extensions (uBlock Origin, SponsorBlock, etc.) keep working normally.

## How It Works

```text
YouTube Mobile App
   │  1. LAN Discovery (SSDP/DIAL)
   │  2. Playback & Queue Control (YouTube Lounge API)
   ▼
daemon/  (Node.js + yt-cast-receiver)
   │  Local WebSocket (ws://127.0.0.1:8765)
   ▼
extension/  (Firefox WebExtension)
   │  SPA navigation, playback, subtitles, max quality, fullscreen
   ▼
Regular Desktop youtube.com Tab
```

* **If Firefox is already open:** Reuses your existing YouTube tab (or opens a new tab if none is open).
* **If Firefox is closed:** The daemon automatically launches Firefox when a cast `play` command arrives, waits for the extension to connect, and starts the video.
* **Normal UI & Input:** Use your mouse and keyboard as usual — manual play/pause/seek/volume changes sync back to your phone.

---

## Prerequisites

* **Node.js** 18+ (`node -v`)
* **Firefox** 109+
* Phone and PC on the same local network (LAN/Wi-Fi)

---

## Quick Install (Linux)

Run the install script — it builds and installs the daemon **standalone into `~/.local/share/yt-firefox-cast`**, sets up and enables the `systemd --user` service, offers to open the firewall ports, configures Firefox's autoplay & auto-fullscreen prefs (`user.js`), and installs your signed `.xpi` if present. After installing, **you can safely delete the cloned/downloaded repo folder**.

```bash
git clone https://github.com/sofiaschn/yt-cast.git
cd yt-cast
./install.sh
```

Useful flags:
```bash
./install.sh --name "Living Room Laptop" --xpi ./your-signed.xpi

# Uninstall anytime (even after deleting the repo folder):
~/.local/share/yt-firefox-cast/uninstall.sh
```

---

## 1. Manual Install & Run (Daemon)

```bash
git clone https://github.com/sofiaschn/yt-cast.git
cd yt-cast/daemon
npm ci --ignore-scripts
npm run build
npm start
```

### Environment Variables (Optional)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DEVICE_NAME` | `<hostname> (Firefox)` | Name shown in the YouTube app's Cast menu |
| `DIAL_PORT` | `8098` | Local HTTP port for DIAL discovery |
| `WS_HOST` | `127.0.0.1` | Host for the local WebSocket bridge |
| `WS_PORT` | `8765` | Port for the local WebSocket bridge |
| `AUTO_LAUNCH_FIREFOX` | `true` | Set to `false` to disable auto-launching Firefox when closed |
| `FIREFOX_BIN` | `firefox` | Firefox binary path/name to launch (e.g. `firefox-developer-edition`) |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug`, or `none` |

### Firewall Setup (Linux)

Your PC's firewall must allow inbound **UDP 1900** (SSDP discovery) and **TCP 8098** (or your custom `DIAL_PORT`) on your LAN:

**firewalld (Fedora / RHEL / Nobara):**
```bash
sudo firewall-cmd --permanent --add-port=1900/udp
sudo firewall-cmd --permanent --add-port=8098/tcp
sudo firewall-cmd --reload
```

**ufw (Ubuntu / Debian / Arch):**
```bash
sudo ufw allow 1900/udp
sudo ufw allow 8098/tcp
```

---

## 2. Install the Firefox Extension

### Quick / Temporary Install (for testing)
1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on...**
3. Select `extension/manifest.json`.

*(Note: Temporary add-ons are removed when Firefox closes.)*

### Permanent Install (survives Firefox restarts)
Because release Firefox requires signed `.xpi` files:
* **Option A (recommended on standard Firefox):** Zip the contents of `extension/` (`cd extension && zip -r ../yt-firefox-cast.xpi .`), sign it as an **Unlisted** self-distributed add-on on [addons.mozilla.org](https://addons.mozilla.org/developers/), and install the signed `.xpi` once.
* **Option B (Firefox Developer Edition / Nightly / LibreWolf / Waterfox):** Open `about:config`, set `xpinstall.signatures.required` to `false`, and install the `.xpi` from `about:addons` -> gear icon -> **Install Add-on From File...**.

---

## 3. Required Firefox Browser Settings

Configure these two settings on every new PC so casting feels seamless:

### A. Allow Autoplay with Sound (Required for videos to autostart)
By default, Firefox blocks unmuted videos started by scripts, which forces you to click the play button manually.

* **Per-site (recommended):**
  1. Open any `https://www.youtube.com` page.
  2. Click the **permissions icon** next to the padlock in the address bar.
  3. Next to **Autoplay**, change *Block Audio* to **Allow Audio and Video**.
* **Or globally via `about:config`:**
  * Set `media.autoplay.default` = `0`

### B. Allow True Player Auto-Fullscreen (Optional)
By default, Firefox only allows `requestFullscreen()` from a direct mouse click or keypress.
* **Without changing anything:** The extension tries player fullscreen, and if Firefox blocks it, automatically falls back to YouTube **Theater Mode** without resizing your browser window.
* **For true YouTube player fullscreen on cast:**
  1. Open `about:config` in Firefox.
  2. Search for `full-screen-api.allow-trusted-requests-only`.
  3. Set it to **`false`**.

---

## 4. Extension Popup Settings

Click the **YouTube Firefox Cast** toolbar icon in Firefox to view status and configure:

* **Auto-Fullscreen on Cast:**
  * *Player Fullscreen (fallback: Theater Mode)* (default)
  * *Theater Mode*
  * *Off*
* **Always set max video quality:** Automatically selects the highest available resolution on every video (enabled by default).
* **Daemon WebSocket URL:** Default `ws://127.0.0.1:8765`.
* **Get Manual TV Pairing Code:** Generates a 12-digit YouTube TV code you can enter in the YouTube mobile app (*Settings -> Watch on TV -> Enter TV code*) if LAN discovery is blocked on a restricted Wi-Fi network.

---

## 5. Optional: Auto-Start Daemon on Login (systemd user service)

Create `~/.config/systemd/user/yt-firefox-cast.service`:

```ini
[Unit]
Description=YouTube Firefox Cast Receiver Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/git/yt-firefox-cast/daemon
ExecStart=/usr/bin/node %h/git/yt-firefox-cast/daemon/dist/index.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Enable and start it:
```bash
systemctl --user daemon-reload
systemctl --user enable --now yt-firefox-cast.service
```

Check logs anytime:
```bash
journalctl --user -u yt-firefox-cast.service -f
```
