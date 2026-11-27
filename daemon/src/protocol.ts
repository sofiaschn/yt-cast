export type DaemonCommand =
  | { type: 'cmd'; id: string; action: 'play'; videoId: string; position: number }
  | { type: 'cmd'; id: string; action: 'pause' }
  | { type: 'cmd'; id: string; action: 'resume' }
  | { type: 'cmd'; id: string; action: 'stop' }
  | { type: 'cmd'; id: string; action: 'seek'; position: number }
  | { type: 'cmd'; id: string; action: 'setVolume'; level: number; muted: boolean }
  | { type: 'cmd'; id: string; action: 'setSubtitles'; languageCode: string; kind?: string; vssId?: string };

export type DaemonStatusMessage = {
  type: 'daemon_status';
  deviceName: string;
  senders: string[];
  pairingCode: string | null;
};

export type DaemonToExtensionMessage = DaemonCommand | DaemonStatusMessage;

export type PlaybackStatus = 'playing' | 'paused' | 'buffering' | 'ended' | 'idle';

export type ExtensionAckMessage = {
  type: 'ack';
  id: string;
  ok: boolean;
  error?: string;
};

export type ExtensionStateMessage = {
  type: 'state';
  videoId: string | null;
  status: PlaybackStatus;
  position: number;
  duration: number;
  volume: number; // 0-100
  muted: boolean;
  external?: boolean;
};

export type ExtensionRequestPairingCodeMessage = {
  type: 'request_pairing_code';
};

export type ExtensionToDaemonMessage =
  | ExtensionAckMessage
  | ExtensionStateMessage
  | ExtensionRequestPairingCodeMessage;
