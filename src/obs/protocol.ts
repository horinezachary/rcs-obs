// obs-websocket version 5 (built into OBS Studio 28 and later): the message shapes, sign-in and codes
// the module uses. https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md

import { createHash } from 'node:crypto';

export const DEFAULT_PORT = 4455;
export const RPC_VERSION = 1;

export const OP = {
  Hello: 0,
  Identify: 1,
  Identified: 2,
  Reidentify: 3,
  Event: 5,
  Request: 6,
  RequestResponse: 7,
  RequestBatch: 8,
  RequestBatchResponse: 9
} as const;

/** Event subscription bits (EventSubscription in the protocol). */
export const SUB = {
  General: 1 << 0,
  Config: 1 << 1,
  Scenes: 1 << 2,
  Inputs: 1 << 3,
  Transitions: 1 << 4,
  Filters: 1 << 5,
  Outputs: 1 << 6,
  SceneItems: 1 << 7,
  MediaInputs: 1 << 8,
  Vendors: 1 << 9,
  Ui: 1 << 10,
  /** High volume: every input's audio level, about 20 times a second. Only while a meter is on screen. */
  InputVolumeMeters: 1 << 16
} as const;

/** What the module always listens to: scenes, inputs (mute), transitions, outputs, Studio Mode (Ui). */
export const BASE_SUBS = SUB.General | SUB.Scenes | SUB.Inputs | SUB.Transitions | SUB.Outputs | SUB.Ui;

/** The sign-in string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export function authString(password: string, salt: string, challenge: string): string {
  const secret = createHash('sha256').update(password + salt).digest('base64');
  return createHash('sha256').update(secret + challenge).digest('base64');
}

/** WebSocket close codes obs-websocket uses (WebSocketCloseCode), in plain words. */
export const CLOSE_TEXT: Record<number, string> = {
  4002: 'OBS could not read a message',
  4007: 'not signed in',
  4009: 'wrong password',
  4010: 'this OBS is too old or too new (obs-websocket RPC version)',
  4011: 'OBS ended the session',
  4012: 'OBS does not support that'
};
export const CLOSE_AUTH_FAILED = 4009;

/** Request status codes (RequestStatus) the module reacts to. */
export const STATUS = {
  Success: 100,
  NotReady: 207,
  OutputRunning: 500,
  OutputNotRunning: 501,
  StudioModeNotActive: 506,
  ResourceNotFound: 600,
  InvalidResourceState: 604
} as const;

export class ObsError extends Error {
  constructor(
    message: string,
    readonly code = 0
  ) {
    super(message);
    this.name = 'ObsError';
  }
}

export interface Hello {
  obsWebSocketVersion: string;
  rpcVersion: number;
  authentication?: { challenge: string; salt: string };
}

/** Requests that change OBS. Everything else the module sends is a Get… read. */
export const COMMANDS = new Set([
  'SetCurrentProgramScene',
  'SetCurrentPreviewScene',
  'TriggerStudioModeTransition',
  'SetStudioModeEnabled',
  'StartStream',
  'StopStream',
  'StartRecord',
  'StopRecord',
  'SetInputMute'
]);

/** Peak dB from obs-websocket's linear level (InputVolumeMeters inputLevelsMul), floored at -60. */
export function toDb(mul: number): number {
  if (!(mul > 0)) return -60;
  return Math.max(-60, Math.round(20 * Math.log10(mul) * 10) / 10);
}
