async function refresh() {
  const status = await browser.runtime.sendMessage({ type: 'popup_get_status' });
  const dot = document.getElementById('statusDot');
  const daemonState = document.getElementById('daemonState');
  const deviceName = document.getElementById('deviceName');
  const senders = document.getElementById('senders');
  const autoFullscreen = document.getElementById('autoFullscreen');
  const maxQuality = document.getElementById('maxQuality');
  const wsUrl = document.getElementById('wsUrl');
  const pairingCode = document.getElementById('pairingCode');

  dot.classList.toggle('connected', Boolean(status.wsConnected));
  daemonState.textContent = status.wsConnected ? 'Connected' : 'Disconnected';
  deviceName.textContent = status.daemonStatus.deviceName || '—';
  senders.textContent =
    status.daemonStatus.senders.length > 0
      ? status.daemonStatus.senders.join(', ')
      : 'None';

  const fsVal = status.settings.autoFullscreen === 'window' ? 'theater' : (status.settings.autoFullscreen || 'player');
  autoFullscreen.value = fsVal;
  maxQuality.checked = status.settings.maxQuality !== false;
  wsUrl.value = status.settings.wsUrl || 'ws://127.0.0.1:8765';
  pairingCode.textContent = status.daemonStatus.pairingCode || '';
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  const autoFullscreen = document.getElementById('autoFullscreen').value;
  const maxQuality = document.getElementById('maxQuality').checked;
  const wsUrl = document.getElementById('wsUrl').value.trim();
  await browser.runtime.sendMessage({
    type: 'popup_update_settings',
    settings: { autoFullscreen, maxQuality, wsUrl },
  });
  setTimeout(refresh, 400);
});

document.getElementById('pairBtn').addEventListener('click', async () => {
  await browser.runtime.sendMessage({ type: 'popup_request_pairing_code' });
  setTimeout(refresh, 1000);
});

refresh();
