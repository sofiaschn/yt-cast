import EventEmitter from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import YouTubeCastReceiver, {
  LOG_LEVELS,
  RESET_PLAYER_ON_DISCONNECT_POLICIES,
  type LogLevel,
} from 'yt-cast-receiver';
import { FirefoxPlayer } from './FirefoxPlayer.js';
import { JsonDataStore } from './JsonDataStore.js';
import { SimplePlaylistRequestHandler } from './SimplePlaylistRequestHandler.js';
import type { ExtensionToDaemonMessage } from './protocol.js';

const DEVICE_NAME = process.env.DEVICE_NAME || `${os.hostname()} (Firefox)`;
const WS_HOST = process.env.WS_HOST || '127.0.0.1';
const WS_PORT = Number(process.env.WS_PORT || 8765);
const DIAL_PORT = process.env.DIAL_PORT ? Number(process.env.DIAL_PORT) : 8098;
const LOG_LEVEL = (process.env.LOG_LEVEL as LogLevel) || LOG_LEVELS.INFO;

const player = new FirefoxPlayer();

// Intercept Lounge messages that yt-cast-receiver ignores (e.g. setSubtitlesTrack)
const originalEmit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function patchedEmit(
  this: EventEmitter,
  event: string | symbol,
  ...args: unknown[]
): boolean {
  if (
    event === 'messages' &&
    Array.isArray(args[0]) &&
    args[1] &&
    typeof (args[1] as { sendMessage?: unknown }).sendMessage === 'function'
  ) {
    const messages = args[0] as Array<{ AID: number; name: string; payload?: Record<string, unknown> }>;
    const session = args[1] as {
      sendMessage: (msg: { AID: number; name: string; payload: Record<string, unknown> }) => Promise<void>;
    };

    for (const msg of messages) {
      if (LOG_LEVEL === LOG_LEVELS.DEBUG && (msg.name === 'loungeStatus' || msg.name === 'remoteDisconnected')) {
        console.log(`[Daemon][debug] ${msg.name} payload:`, JSON.stringify(msg.payload));
      }
      if (msg && msg.name === 'setSubtitlesTrack') {
        const payload = msg.payload || {};
        const languageCode = typeof payload.languageCode === 'string' ? payload.languageCode : '';
        const kind = typeof payload.kind === 'string' ? payload.kind : undefined;
        const vssId = typeof payload.vss_id === 'string' ? payload.vss_id : undefined;

        void player.setSubtitles(languageCode, kind, vssId).then(() => {
          const replyPayload: Record<string, unknown> = {
            videoId: player.getCurrentVideoId() || '',
            languageCode,
          };
          if (vssId) replyPayload.vss_id = vssId;
          if (kind) replyPayload.kind = kind;
          return session
            .sendMessage({
              AID: msg.AID,
              name: 'onSubtitlesTrackChanged',
              payload: replyPayload,
            })
            .catch((err) => console.warn('[Daemon] Failed to send onSubtitlesTrackChanged:', err));
        });
      }
    }
  }
  return originalEmit.apply(this, [event, ...args]);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataStore = new JsonDataStore(path.resolve(__dirname, '../data/store.json'));

const receiver = new YouTubeCastReceiver(player, {
  device: {
    name: DEVICE_NAME,
    screenName: DEVICE_NAME,
    brand: 'Mozilla',
    model: 'Firefox',
  },
  dial: {
    port: DIAL_PORT,
  },
  app: {
    playlistRequestHandler: new SimplePlaylistRequestHandler(),
    resetPlayerOnDisconnectPolicy:
      RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED,
  },
  dataStore,
  logLevel: LOG_LEVEL,
});

let activePairingCode: string | null = null;
const pairingService = receiver.getPairingCodeRequestService();

function broadcastStatus(): void {
  const senders = receiver.getConnectedSenders().map((s) => s.name);
  player.broadcast({
    type: 'daemon_status',
    deviceName: DEVICE_NAME,
    senders,
    pairingCode: activePairingCode,
  });
}

pairingService.on('response', (code: string) => {
  activePairingCode = code;
  console.log(`[Daemon] Manual TV pairing code: ${code}`);
  broadcastStatus();
});

pairingService.on('error', (err: Error) => {
  console.error('[Daemon] Pairing code error:', err.message);
});

const wss = new WebSocketServer({ host: WS_HOST, port: WS_PORT });

wss.on('listening', () => {
  console.log(`[Daemon] WebSocket bridge listening on ws://${WS_HOST}:${WS_PORT}`);
});

wss.on('connection', (ws) => {
  console.log('[Daemon] Firefox extension connected.');
  player.attachClient(ws);
  broadcastStatus();

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as ExtensionToDaemonMessage;
      switch (msg.type) {
        case 'ack':
          player.handleAck(msg);
          break;
        case 'state':
          void player.handleStateUpdate(msg);
          break;
        case 'request_pairing_code':
          if (pairingService.status === 'stopped') {
            pairingService.start();
          }
          break;
      }
    } catch (err) {
      console.error('[Daemon] Failed to parse message from extension:', err);
    }
  });

  ws.on('close', () => {
    console.log('[Daemon] Firefox extension disconnected.');
    player.detachClient(ws);
  });

  ws.on('error', (err) => {
    console.error('[Daemon] WebSocket client error:', err.message);
  });
});

receiver.on('senderConnect', (sender) => {
  console.log(`[Daemon] Cast sender connected: ${sender.name}`);
  broadcastStatus();
});

receiver.on('senderDisconnect', (sender, implicit) => {
  console.log(
    `[Daemon] Cast sender disconnected: ${sender.name}${implicit ? ' (implicit)' : ''}`
  );
  broadcastStatus();
});

receiver.on('error', (err) => {
  console.error('[Daemon] Receiver error:', err);
});

receiver.on('terminate', (err) => {
  console.error('[Daemon] Receiver terminated:', err);
  process.exit(1);
});

async function main(): Promise<void> {
  console.log(`[Daemon] Starting YouTube Cast Receiver as "${DEVICE_NAME}" (DIAL port ${DIAL_PORT})...`);
  await receiver.start();
  console.log('[Daemon] Receiver is running and discoverable on the local network via DIAL/SSDP.');
}

async function shutdown(): Promise<void> {
  console.log('\n[Daemon] Shutting down...');
  pairingService.stop();
  wss.close();
  try {
    await receiver.stop();
  } catch (err) {
    console.error('[Daemon] Error stopping receiver:', err);
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

main().catch((err) => {
  console.error('[Daemon] Failed to start:', err);
  process.exit(1);
});
