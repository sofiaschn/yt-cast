const DEFAULT_SETTINGS = {
  wsUrl: 'ws://127.0.0.1:8765',
  autoFullscreen: 'player', // 'player' | 'theater' | 'off'
  maxQuality: true,
};

let settings = { ...DEFAULT_SETTINGS };
let ws = null;
let wsConnected = false;
let reconnectTimer = null;
let controlledTabId = null;
let daemonStatus = {
  deviceName: null,
  senders: [],
  pairingCode: null,
};

async function loadSettings() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  settings = { ...DEFAULT_SETTINGS, ...stored };
}

function updateBadge() {
  if (!wsConnected) {
    browser.browserAction.setBadgeText({ text: 'OFF' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#c0392b' });
  } else if (daemonStatus.senders.length > 0) {
    browser.browserAction.setBadgeText({ text: String(daemonStatus.senders.length) });
    browser.browserAction.setBadgeBackgroundColor({ color: '#27ae60' });
  } else {
    browser.browserAction.setBadgeText({ text: 'ON' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#2980b9' });
  }
}

function sendToDaemon(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, 3000);
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    ws = new WebSocket(settings.wsUrl);
  } catch (err) {
    console.error('[YT-Cast] Invalid WebSocket URL:', err);
    scheduleReconnect();
    return;
  }

  ws.addEventListener('open', () => {
    wsConnected = true;
    console.log('[YT-Cast] Connected to daemon at', settings.wsUrl);
    updateBadge();
  });

  ws.addEventListener('message', async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'daemon_status') {
      daemonStatus = {
        deviceName: msg.deviceName || null,
        senders: Array.isArray(msg.senders) ? msg.senders : [],
        pairingCode: msg.pairingCode || null,
      };
      updateBadge();
      return;
    }

    if (msg.type === 'cmd') {
      await handleDaemonCommand(msg);
    }
  });

  ws.addEventListener('close', () => {
    wsConnected = false;
    daemonStatus.senders = [];
    updateBadge();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    wsConnected = false;
    updateBadge();
  });
}

async function getOrOpenYouTubeTab(videoId, position, createIfMissing) {
  // 1. Reuse previously controlled tab if it still exists and is on YouTube
  if (controlledTabId !== null) {
    try {
      const tab = await browser.tabs.get(controlledTabId);
      if (tab && tab.url && tab.url.startsWith('https://www.youtube.com/')) {
        return { tab, newlyCreated: false };
      }
    } catch {
      controlledTabId = null;
    }
  }

  // 2. Look for any existing YouTube tab (preferring watch pages / active tab)
  const ytTabs = await browser.tabs.query({ url: 'https://www.youtube.com/*' });
  if (ytTabs.length > 0) {
    const chosen =
      ytTabs.find((t) => t.active && t.url.includes('/watch')) ||
      ytTabs.find((t) => t.url.includes('/watch')) ||
      ytTabs.find((t) => t.active) ||
      ytTabs[0];
    controlledTabId = chosen.id;
    return { tab: chosen, newlyCreated: false };
  }

  if (!createIfMissing) {
    return { tab: null, newlyCreated: false };
  }

  // 3. Open a new YouTube tab
  const startParam = position > 1 ? `&t=${Math.floor(position)}s` : '';
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${startParam}`;
  const tab = await browser.tabs.create({ url, active: true });
  controlledTabId = tab.id;
  await waitForTabComplete(tab.id, 10000);
  return { tab, newlyCreated: true };
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      browser.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        // Give YouTube's player a short moment to initialize
        setTimeout(done, 400);
      }
    };
    const timer = setTimeout(done, timeoutMs);
    browser.tabs.onUpdated.addListener(listener);
  });
}

async function sendToTabWithRetry(tabId, message, retries = 20) {
  for (let i = 0; i < retries; i++) {
    try {
      return await browser.tabs.sendMessage(tabId, message);
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

async function handleDaemonCommand(cmd) {
  try {
    const isPlay = cmd.action === 'play';
    const { tab, newlyCreated } = await getOrOpenYouTubeTab(
      isPlay ? cmd.videoId : null,
      isPlay ? cmd.position : 0,
      isPlay
    );

    if (!tab) {
      sendToDaemon({
        type: 'ack',
        id: cmd.id,
        ok: false,
        error: 'No YouTube tab open',
      });
      return;
    }

    if (isPlay) {
      await browser.tabs.update(tab.id, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
    }

    const response = await sendToTabWithRetry(tab.id, {
      type: 'yt_cast_cmd',
      cmd,
      newlyCreated,
      autoFullscreen: settings.autoFullscreen,
      maxQuality: settings.maxQuality,
    });

    sendToDaemon({
      type: 'ack',
      id: cmd.id,
      ok: Boolean(response && response.ok),
      error: response && response.error ? response.error : undefined,
    });
  } catch (err) {
    console.error('[YT-Cast] Command failed:', cmd.action, err);
    sendToDaemon({
      type: 'ack',
      id: cmd.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Listen for messages from content script and popup
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'yt_state') {
    if (sender.tab) {
      // Adopt whichever YouTube tab is actively playing if we don't have one yet
      if (controlledTabId === null || sender.tab.id === controlledTabId) {
        controlledTabId = sender.tab.id;
        sendToDaemon({
          type: 'state',
          videoId: msg.videoId,
          status: msg.status,
          position: msg.position,
          duration: msg.duration,
          volume: msg.volume,
          muted: msg.muted,
          external: Boolean(msg.external),
        });
      }
    }
    return;
  }

  if (msg.type === 'popup_get_status') {
    return Promise.resolve({
      wsConnected,
      settings,
      daemonStatus,
      controlledTabId,
    });
  }

  if (msg.type === 'popup_update_settings') {
    const wsUrlChanged = msg.settings.wsUrl && msg.settings.wsUrl !== settings.wsUrl;
    settings = { ...settings, ...msg.settings };
    return browser.storage.local.set(settings).then(() => {
      if (wsUrlChanged && ws) {
        ws.close();
        ws = null;
        connectWebSocket();
      }
      return { ok: true };
    });
  }

  if (msg.type === 'popup_request_pairing_code') {
    sendToDaemon({ type: 'request_pairing_code' });
    return Promise.resolve({ ok: true });
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  if (tabId === controlledTabId) {
    controlledTabId = null;
  }
});

// Boot
loadSettings().then(() => {
  updateBadge();
  connectWebSocket();
});
