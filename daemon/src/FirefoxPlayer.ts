import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { Player, PLAYER_STATUSES, type PlayerStatus, type Video, type Volume } from 'yt-cast-receiver';
import type {
  DaemonCommand,
  DaemonToExtensionMessage,
  ExtensionAckMessage,
  ExtensionStateMessage,
  PlaybackStatus,
} from './protocol.js';

interface PendingCommand {
  resolve: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const COMMAND_TIMEOUT_MS = 25_000;
const AUTO_LAUNCH_FIREFOX = process.env.AUTO_LAUNCH_FIREFOX !== 'false';
const FIREFOX_BIN = process.env.FIREFOX_BIN || 'firefox';
const EXTENSION_CONNECT_WAIT_MS = 15_000;
const LAUNCH_COOLDOWN_MS = 20_000;

export class FirefoxPlayer extends Player {
  private clients = new Set<WebSocket>();
  private pending = new Map<string, PendingCommand>();
  private clientWaiters: Array<() => void> = [];
  private launchingFirefox = false;
  private lastLaunchAttemptAt = 0;

  // Cached playback state reported by Firefox
  private currentVideoId: string | null = null;
  private cachedPosition = 0;
  private cachedDuration = 0;
  private cachedVolume: Volume = { level: 100, muted: false };
  private lastStatus: PlaybackStatus = 'idle';
  private advancingQueue = false;

  attachClient(ws: WebSocket): void {
    this.clients.add(ws);
    if (this.clientWaiters.length > 0) {
      const waiters = this.clientWaiters.splice(0);
      for (const wake of waiters) {
        wake();
      }
    }
  }

  private waitForExtension(timeoutMs: number): Promise<boolean> {
    if (this.hasConnectedExtension()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (connected: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(connected);
      };
      const wake = () => done(true);
      this.clientWaiters.push(wake);
      const timer = setTimeout(() => {
        const idx = this.clientWaiters.indexOf(wake);
        if (idx !== -1) this.clientWaiters.splice(idx, 1);
        done(this.hasConnectedExtension());
      }, timeoutMs);
    });
  }

  private async ensureFirefoxConnected(): Promise<boolean> {
    if (this.hasConnectedExtension()) return true;
    if (!AUTO_LAUNCH_FIREFOX) return false;

    const now = Date.now();
    if (!this.launchingFirefox) {
      if (now - this.lastLaunchAttemptAt < LAUNCH_COOLDOWN_MS) {
        console.warn(
          `[FirefoxPlayer] Skipping "${FIREFOX_BIN}" launch (cooldown active; make sure the extension is enabled in Firefox).`
        );
        return false;
      }
      this.launchingFirefox = true;
      this.lastLaunchAttemptAt = now;
      console.log(`[FirefoxPlayer] No Firefox extension connected; launching "${FIREFOX_BIN}"...`);
      try {
        const child = spawn(FIREFOX_BIN, [], {
          detached: true,
          stdio: 'ignore',
        });
        child.on('error', (err) => {
          console.error(`[FirefoxPlayer] Failed to launch "${FIREFOX_BIN}":`, err.message);
        });
        child.unref();
      } catch (err) {
        console.error(`[FirefoxPlayer] Failed to spawn "${FIREFOX_BIN}":`, err);
        this.launchingFirefox = false;
        return false;
      }
    }

    const connected = await this.waitForExtension(EXTENSION_CONNECT_WAIT_MS);
    this.launchingFirefox = false;
    return connected;
  }

  detachClient(ws: WebSocket): void {
    this.clients.delete(ws);
    if (this.clients.size === 0) {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.resolve(false);
        this.pending.delete(id);
      }
    }
  }

  hasConnectedExtension(): boolean {
    return this.clients.size > 0;
  }

  broadcast(message: DaemonToExtensionMessage): void {
    const payload = JSON.stringify(message);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  handleAck(msg: ExtensionAckMessage): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(msg.id);
    if (!msg.ok && msg.error) {
      console.warn(`[FirefoxPlayer] Command ${msg.id} failed: ${msg.error}`);
    }
    entry.resolve(msg.ok);
  }

  async handleStateUpdate(msg: ExtensionStateMessage): Promise<void> {
    const prevStatus = this.lastStatus;
    const prevDuration = this.cachedDuration;
    this.currentVideoId = msg.videoId;
    this.cachedPosition = Number.isFinite(msg.position) ? Math.max(0, msg.position) : 0;
    this.cachedDuration = Number.isFinite(msg.duration) ? Math.max(0, msg.duration) : 0;
    this.cachedVolume = {
      level: Math.max(0, Math.min(100, Math.round(msg.volume))),
      muted: Boolean(msg.muted),
    };
    this.lastStatus = msg.status;

    // Auto-advance yt-cast-receiver queue when video finishes
    if (msg.status === 'ended' && prevStatus !== 'ended' && !this.advancingQueue) {
      this.advancingQueue = true;
      try {
        const nav = this.getNavInfo();
        if (nav.hasNext) {
          console.log('[FirefoxPlayer] Video ended; advancing to next video in cast queue.');
          await this.next();
        } else {
          await this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED);
        }
      } catch (err) {
        console.error('[FirefoxPlayer] Error advancing queue:', err);
      } finally {
        this.advancingQueue = false;
      }
      return;
    }

    // Propagate manual user interactions, newly loaded duration, or a playing state that
    // recovered after a cold-start timeout back to the phone.
    const durationJustLoaded = prevDuration === 0 && this.cachedDuration > 0;
    const recoveredPlaying =
      msg.status === 'playing' && this.status !== PLAYER_STATUSES.PLAYING;
    if (msg.external || durationJustLoaded || recoveredPlaying) {
      const mappedStatus =
        msg.external || recoveredPlaying ? this.mapStatus(msg.status) : undefined;
      try {
        await this.notifyExternalStateChange(mappedStatus);
      } catch (err) {
        console.error('[FirefoxPlayer] Failed to notify external state change:', err);
      }
    }
  }

  private mapStatus(status: PlaybackStatus): PlayerStatus | undefined {
    switch (status) {
      case 'playing':
        return PLAYER_STATUSES.PLAYING;
      case 'paused':
        return PLAYER_STATUSES.PAUSED;
      case 'buffering':
        return PLAYER_STATUSES.LOADING;
      case 'ended':
      case 'idle':
        return PLAYER_STATUSES.STOPPED;
      default:
        return undefined;
    }
  }

  private async sendCommand(
    cmd:
      | { action: 'play'; videoId: string; position: number }
      | { action: 'pause' }
      | { action: 'resume' }
      | { action: 'stop' }
      | { action: 'seek'; position: number }
      | { action: 'setVolume'; level: number; muted: boolean }
      | { action: 'setSubtitles'; languageCode: string; kind?: string; vssId?: string }
  ): Promise<boolean> {
    if (!this.hasConnectedExtension() && cmd.action === 'play') {
      await this.ensureFirefoxConnected();
    }

    const activeClient = [...this.clients].find((ws) => ws.readyState === ws.OPEN);
    if (!activeClient) {
      console.warn(
        `[FirefoxPlayer] Cannot run '${cmd.action}': no Firefox extension connected on WebSocket.`
      );
      return false;
    }

    const id = randomUUID();
    const message: DaemonCommand = { type: 'cmd', id, ...cmd };

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        console.warn(`[FirefoxPlayer] Command '${cmd.action}' (${id}) timed out.`);
        resolve(false);
      }, COMMAND_TIMEOUT_MS);

      this.pending.set(id, { resolve, timer });
      activeClient.send(JSON.stringify(message));
    });
  }

  protected async doPlay(video: Video, position: number): Promise<boolean> {
    console.log(`[FirefoxPlayer] play video=${video.id} position=${position}s`);
    this.currentVideoId = video.id;
    this.cachedPosition = position;
    const ok = await this.sendCommand({ action: 'play', videoId: video.id, position });
    if (ok) return true;

    // On a cold Firefox launch, the new YouTube tab's content script may still be
    // initializing when the first play command arrives. Retry once after a short delay.
    if (this.hasConnectedExtension()) {
      console.log('[FirefoxPlayer] Retrying play after content script warm-up...');
      await new Promise((r) => setTimeout(r, 2500));
      return this.sendCommand({ action: 'play', videoId: video.id, position });
    }
    return false;
  }

  protected async doPause(): Promise<boolean> {
    console.log('[FirefoxPlayer] pause');
    return this.sendCommand({ action: 'pause' });
  }

  protected async doResume(): Promise<boolean> {
    console.log('[FirefoxPlayer] resume');
    return this.sendCommand({ action: 'resume' });
  }

  protected async doStop(): Promise<boolean> {
    // Do not pause Firefox on stop/disconnect — keeps video playing if the phone
    // disconnects or while switching videos. Explicit pause uses doPause().
    console.log('[FirefoxPlayer] stop (keeping browser playback uninterrupted)');
    return true;
  }

  protected async doSeek(position: number): Promise<boolean> {
    console.log(`[FirefoxPlayer] seek position=${position}s`);
    this.cachedPosition = position;
    return this.sendCommand({ action: 'seek', position });
  }

  protected async doSetVolume(volume: Volume): Promise<boolean> {
    console.log(`[FirefoxPlayer] setVolume level=${volume.level} muted=${volume.muted}`);
    this.cachedVolume = { level: volume.level, muted: volume.muted };
    return this.sendCommand({ action: 'setVolume', level: volume.level, muted: volume.muted });
  }

  protected async doGetVolume(): Promise<Volume> {
    return { ...this.cachedVolume };
  }

  protected async doGetPosition(): Promise<number> {
    return this.cachedPosition;
  }

  protected async doGetDuration(): Promise<number> {
    return this.cachedDuration;
  }

  getCurrentVideoId(): string | null {
    return this.currentVideoId;
  }

  async setSubtitles(languageCode: string, kind?: string, vssId?: string): Promise<boolean> {
    console.log(
      `[FirefoxPlayer] setSubtitles languageCode="${languageCode}"${kind ? ` kind=${kind}` : ''}${vssId ? ` vssId=${vssId}` : ''}`
    );
    return this.sendCommand({ action: 'setSubtitles', languageCode, kind, vssId });
  }
}
