// A simulated OBS Studio with obs-websocket 5: sign-in (with or without a password), the scene list,
// Studio Mode, stream, recording, virtual camera, replay buffer, audio inputs with mute and meters,
// stats that change, and test-card screenshots. For development and tests: nothing here talks to a real
// OBS.
//
// Development hooks (plain HTTP GET on the same port, not part of obs-websocket):
//   /sim/scene?name=<scene>&to=program|preview   someone else changes scene in OBS
//   /sim/studio?on=1                             Studio Mode turned on in OBS
//   /sim/stream?on=1   /sim/record?on=1          started or stopped in OBS
//   /sim/drop?frames=60                          the network drops frames on the stream
//   /sim/lag?frames=30                           OBS can't render in time
//   /sim/reconnecting?on=1                       the stream is reconnecting
//   /sim/disk?mb=2000                            free disk space
//   /sim/mute?input=Mic/Aux&on=1                 an input muted in OBS
//   /sim/scenes?n=14                             a scene collection with n scenes
//   /sim/quit                                    OBS closes (ExitStarted, then the connection drops)
//   /sim/silent?on=1                             stop answering requests (OBS hung)

import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { authString, BASE_SUBS, COMMANDS, OP, SUB } from '../obs/protocol.js';
import { testCard } from './testcard.js';
import { accept, type WsPeer } from './ws.js';

interface SimScene {
  name: string;
  uuid: string;
}
interface SimInput {
  name: string;
  uuid: string;
  kind: string;
  audio: boolean;
  muted: boolean;
  volumeDb: number;
  /** Rough loudness for the meter. */
  level: number;
}
interface Session {
  peer: WsPeer;
  identified: boolean;
  subs: number;
  challenge: string;
}
interface Out {
  active: boolean;
  started: number;
  bytes: number;
  paused?: boolean;
}

export interface SimObsOptions {
  password?: string;
  scenes?: number;
  studio?: boolean;
  /** No virtual camera / replay buffer set up. */
  bare?: boolean;
  obsVersion?: string;
  /** Formats GetVersion offers for screenshots. */
  imageFormats?: string[];
}

const SCENE_NAMES = ['Starting Soon', 'Wide', 'Pastor', 'Lyrics', 'Interview', 'Slides', 'Camera 2', 'Camera 3', 'Picture in Picture', 'Video Roll', 'Be Right Back', 'Ending', 'Sponsor Loop', 'Countdown', 'Band', 'Crowd', 'Graphics', 'Standby', 'Q and A', 'Credits'];

export class SimObs {
  password: string;
  scenes: SimScene[] = [];
  program = '';
  preview = '';
  studio: boolean;
  stream: Out = { active: false, started: 0, bytes: 0 };
  streamSkipped = 0;
  streamTotal = 0;
  reconnecting = false;
  record: Out = { active: false, started: 0, bytes: 0, paused: false };
  virtualCam: boolean | null;
  replayBuffer: boolean | null;
  inputs: SimInput[];
  diskMb = 412_000;
  renderSkipped = 0;
  renderTotal = 0;
  encoderSkipped = 0;
  silent = false;
  /** Every request received, by type, in order. */
  readonly requests: string[] = [];
  /** Requests that change OBS, with their data. */
  readonly commands: { type: string; data: any }[] = [];
  readonly screenshots: { sourceName: string; imageWidth?: number; imageFormat?: string }[] = [];
  /** Reidentify subscriptions seen. */
  readonly reidentify: number[] = [];
  private sessions = new Set<Session>();
  private server: http.Server | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private meterTicker: NodeJS.Timeout | null = null;
  private readonly obsVersion: string;
  private readonly formats: string[];

  constructor(o: SimObsOptions = {}) {
    this.password = o.password ?? '';
    this.studio = o.studio ?? false;
    this.virtualCam = o.bare ? null : false;
    this.replayBuffer = o.bare ? null : false;
    this.obsVersion = o.obsVersion ?? '31.1.2';
    this.formats = o.imageFormats ?? ['png', 'bmp'];
    this.setScenes(o.scenes ?? 11);
    this.inputs = [
      { name: 'Desktop Audio', kind: 'pulse_output_capture', audio: true, muted: false, volumeDb: 0, level: 0.25 },
      { name: 'Mic/Aux', kind: 'pulse_input_capture', audio: true, muted: false, volumeDb: -3.5, level: 0.5 },
      { name: 'Pulpit Mic', kind: 'pulse_input_capture', audio: true, muted: false, volumeDb: 0, level: 0.6 },
      { name: 'Band Mix', kind: 'pulse_input_capture', audio: true, muted: true, volumeDb: -6, level: 0.7 },
      { name: 'Video Roll', kind: 'ffmpeg_source', audio: true, muted: false, volumeDb: -10, level: 0.4 },
      { name: 'Camera 1', kind: 'decklink-input', audio: false, muted: false, volumeDb: 0, level: 0 },
      { name: 'Lower Third', kind: 'browser_source', audio: false, muted: false, volumeDb: 0, level: 0 }
    ].map((i) => ({ ...i, uuid: randomUUID() }));
  }

  setScenes(n: number): void {
    this.scenes = Array.from({ length: Math.max(1, Math.min(60, n)) }, (_, i) => ({ name: SCENE_NAMES[i] ?? `Scene ${i + 1}`, uuid: randomUUID() }));
    if (!this.scenes.some((s) => s.name === this.program)) this.program = this.scenes[Math.min(1, this.scenes.length - 1)].name;
    if (this.studio && !this.scenes.some((s) => s.name === this.preview)) this.preview = this.scenes[0].name;
    this.broadcast(SUB.Scenes, 'SceneListChanged', { scenes: this.sceneList() });
  }

  get writes(): { type: string; data: any }[] {
    return this.commands;
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    const server = http.createServer((req, res) => this.hook(req, res));
    server.on('upgrade', (req, sock) => {
      const peer = accept(req, sock);
      if (peer) this.session(peer);
    });
    await new Promise<void>((r) => server.listen(port, host, r));
    this.server = server;
    this.ticker = setInterval(() => this.tick(), 500);
    this.meterTicker = setInterval(() => this.meters(), 50);
    return (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.ticker) clearInterval(this.ticker);
    if (this.meterTicker) clearInterval(this.meterTicker);
    for (const s of this.sessions) s.peer.destroy();
    this.sessions.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  /** Drops every connection (OBS closed or the network went). */
  dropAll(): void {
    for (const s of this.sessions) s.peer.destroy();
    this.sessions.clear();
  }

  get clients(): number {
    return this.sessions.size;
  }

  private session(peer: WsPeer): void {
    const s: Session = { peer, identified: false, subs: 0, challenge: randomBytes(24).toString('base64') };
    this.sessions.add(s);
    peer.onclose = () => this.sessions.delete(s);
    peer.onmessage = (text) => this.onMessage(s, text);
    const salt = (this.salt ??= randomBytes(24).toString('base64'));
    peer.send(JSON.stringify({ op: OP.Hello, d: { obsWebSocketVersion: '5.5.4', rpcVersion: 1, ...(this.password ? { authentication: { challenge: s.challenge, salt } } : {}) } }));
  }
  private salt: string | undefined;

  private onMessage(s: Session, text: string): void {
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      s.peer.close(4002, 'decode');
      return;
    }
    const d = m.d ?? {};
    if (m.op === OP.Identify) {
      if (this.password && d.authentication !== authString(this.password, this.salt!, s.challenge)) {
        s.peer.close(4009, 'Authentication failed.');
        return;
      }
      s.identified = true;
      s.subs = d.eventSubscriptions ?? BASE_SUBS;
      s.peer.send(JSON.stringify({ op: OP.Identified, d: { negotiatedRpcVersion: 1 } }));
      return;
    }
    if (!s.identified) {
      s.peer.close(4007, 'Not identified');
      return;
    }
    if (m.op === OP.Reidentify) {
      s.subs = d.eventSubscriptions ?? s.subs;
      this.reidentify.push(s.subs);
      s.peer.send(JSON.stringify({ op: OP.Identified, d: { negotiatedRpcVersion: 1 } }));
      return;
    }
    if (m.op === OP.Request) {
      if (this.silent) return;
      const { requestType, requestId, requestData } = d;
      this.requests.push(requestType);
      if (COMMANDS.has(requestType)) this.commands.push({ type: requestType, data: requestData ?? {} });
      let status: { result: boolean; code: number; comment?: string } = { result: true, code: 100 };
      let responseData: any;
      try {
        responseData = this.handle(requestType, requestData ?? {});
      } catch (e) {
        const [code, comment] = (e as Error).message.split('|');
        status = { result: false, code: Number(code) || 205, comment };
      }
      s.peer.send(JSON.stringify({ op: OP.RequestResponse, d: { requestType, requestId, requestStatus: status, ...(responseData !== undefined ? { responseData } : {}) } }));
    }
  }

  private fail(code: number, comment: string): never {
    throw new Error(`${code}|${comment}`);
  }

  private sceneList() {
    // Bottom first, as obs-websocket lists them: sceneIndex 0 is the bottom of the Scenes dock.
    const n = this.scenes.length;
    return this.scenes.map((s, i) => ({ sceneIndex: n - 1 - i, sceneName: s.name, sceneUuid: s.uuid })).reverse();
  }

  private input(name: string): SimInput {
    const i = this.inputs.find((x) => x.name === name);
    if (!i) this.fail(600, `No source was found by the name of \`${name}\`.`);
    return i;
  }

  private scene(name: string): SimScene {
    const sc = this.scenes.find((x) => x.name === name);
    if (!sc) this.fail(600, `No source was found by the name of \`${name}\`.`);
    return sc;
  }

  private timecode(ms: number): string {
    const t = Math.max(0, ms);
    const p = (n: number, w = 2) => String(Math.floor(n)).padStart(w, '0');
    return `${p(t / 3600000)}:${p((t / 60000) % 60)}:${p((t / 1000) % 60)}.${p(t % 1000, 3)}`;
  }

  private handle(type: string, d: any): any {
    const now = Date.now();
    switch (type) {
      case 'GetVersion':
        return { obsVersion: this.obsVersion, obsWebSocketVersion: '5.5.4', rpcVersion: 1, availableRequests: [], supportedImageFormats: this.formats, platform: 'windows', platformDescription: 'Windows 11 (simulated)' };
      case 'GetVideoSettings':
        return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 };
      case 'GetSceneList':
        return { currentProgramSceneName: this.program, currentProgramSceneUuid: this.scene(this.program).uuid, currentPreviewSceneName: this.studio ? this.preview : null, currentPreviewSceneUuid: null, scenes: this.sceneList() };
      case 'GetStudioModeEnabled':
        return { studioModeEnabled: this.studio };
      case 'GetCurrentPreviewScene':
        if (!this.studio) this.fail(506, 'Studio mode is not active.');
        return { currentPreviewSceneName: this.preview, sceneName: this.preview };
      case 'GetCurrentSceneTransition':
        return { transitionName: 'Fade', transitionKind: 'fade_transition', transitionFixed: false, transitionDuration: 300, transitionConfigurable: false };
      case 'GetStreamStatus': {
        const ms = this.stream.active ? now - this.stream.started : 0;
        return { outputActive: this.stream.active, outputReconnecting: this.reconnecting, outputTimecode: this.timecode(ms), outputDuration: ms, outputCongestion: this.reconnecting ? 0.8 : 0, outputBytes: this.stream.bytes, outputSkippedFrames: this.streamSkipped, outputTotalFrames: this.streamTotal };
      }
      case 'GetRecordStatus': {
        const ms = this.record.active ? now - this.record.started : 0;
        return { outputActive: this.record.active, outputPaused: !!this.record.paused, outputTimecode: this.timecode(ms), outputDuration: ms, outputBytes: this.record.bytes };
      }
      case 'GetVirtualCamStatus':
        if (this.virtualCam === null) this.fail(604, 'VirtualCam is not available.');
        return { outputActive: this.virtualCam };
      case 'GetReplayBufferStatus':
        if (this.replayBuffer === null) this.fail(604, 'Replay buffer is not available.');
        return { outputActive: this.replayBuffer };
      case 'GetStats':
        return {
          cpuUsage: 7 + Math.random() * 4 + (this.stream.active ? 9 : 0),
          memoryUsage: 512 + Math.random() * 20,
          availableDiskSpace: this.diskMb,
          activeFps: 30 - (Math.random() < 0.05 ? 0.1 : 0),
          averageFrameRenderTime: 1.6 + Math.random() * 0.4,
          renderSkippedFrames: this.renderSkipped,
          renderTotalFrames: this.renderTotal,
          outputSkippedFrames: this.encoderSkipped,
          outputTotalFrames: this.renderTotal,
          webSocketSessionIncomingMessages: 0,
          webSocketSessionOutgoingMessages: 0
        };
      case 'GetInputList':
        return { inputs: this.inputs.map((i) => ({ inputName: i.name, inputUuid: i.uuid, inputKind: i.kind, unversionedInputKind: i.kind })) };
      case 'GetSpecialInputs':
        return { desktop1: 'Desktop Audio', desktop2: null, mic1: 'Mic/Aux', mic2: null, mic3: null, mic4: null };
      case 'GetInputMute': {
        const i = this.input(d.inputName);
        if (!i.audio) this.fail(604, 'The specified input does not support audio.');
        return { inputMuted: i.muted };
      }
      case 'GetInputVolume': {
        const i = this.input(d.inputName);
        if (!i.audio) this.fail(604, 'The specified input does not support audio.');
        return { inputVolumeMul: 10 ** (i.volumeDb / 20), inputVolumeDb: i.volumeDb };
      }
      case 'GetSourceScreenshot': {
        const idx = this.scenes.findIndex((s) => s.name === d.sourceName);
        const inputIdx = this.inputs.findIndex((s) => s.name === d.sourceName);
        if (idx < 0 && inputIdx < 0) this.fail(600, 'No source was found.');
        if (!this.formats.includes(d.imageFormat)) this.fail(400, 'Your specified image format is invalid or not supported by this system.');
        this.screenshots.push({ sourceName: d.sourceName, imageWidth: d.imageWidth, imageFormat: d.imageFormat });
        const w = d.imageWidth ?? 1920;
        const h = d.imageHeight ?? Math.round((w * 9) / 16);
        return { imageData: testCard(d.sourceName, idx >= 0 ? idx : inputIdx + 7, w, h) };
      }
      // ---- commands ----
      case 'SetCurrentProgramScene':
        this.setProgram(this.scene(d.sceneName).name);
        return;
      case 'SetCurrentPreviewScene':
        if (!this.studio) this.fail(506, 'Studio mode is not active.');
        this.setPreview(this.scene(d.sceneName).name);
        return;
      case 'TriggerStudioModeTransition': {
        if (!this.studio) this.fail(506, 'Studio mode is not active.');
        const old = this.program;
        this.broadcast(SUB.Transitions, 'SceneTransitionStarted', { transitionName: 'Fade' });
        this.setProgram(this.preview);
        // OBS swaps preview and program on a transition (unless "duplicate scene" is set).
        this.setPreview(old);
        return;
      }
      case 'SetStudioModeEnabled':
        this.setStudio(!!d.studioModeEnabled);
        return;
      case 'StartStream':
        if (this.stream.active) this.fail(500, 'The stream output is already running.');
        this.setStream(true);
        return;
      case 'StopStream':
        if (!this.stream.active) this.fail(501, 'The stream output is not running.');
        this.setStream(false);
        return;
      case 'StartRecord':
        if (this.record.active) this.fail(500, 'The record output is already running.');
        this.setRecord(true);
        return;
      case 'StopRecord':
        if (!this.record.active) this.fail(501, 'The record output is not running.');
        this.setRecord(false);
        return { outputPath: 'C:/Users/obs/Videos/2026-11-28 20-00-00.mkv' };
      case 'SetInputMute': {
        const i = this.input(d.inputName);
        if (!i.audio) this.fail(604, 'The specified input does not support audio.');
        this.setMute(i.name, !!d.inputMuted);
        return;
      }
    }
    this.fail(204, `Your request type \`${type}\` is not valid.`);
  }

  // ---- what OBS does, from a command or from the sim hooks ----------------------------------------

  setProgram(name: string): void {
    this.program = name;
    this.broadcast(SUB.Scenes, 'CurrentProgramSceneChanged', { sceneName: name, sceneUuid: this.scene(name).uuid });
  }

  setPreview(name: string): void {
    this.preview = name;
    this.broadcast(SUB.Scenes, 'CurrentPreviewSceneChanged', { sceneName: name, sceneUuid: this.scene(name).uuid });
  }

  setStudio(on: boolean): void {
    if (this.studio === on) return;
    this.studio = on;
    if (on) this.preview = this.program;
    this.broadcast(SUB.Ui, 'StudioModeStateChanged', { studioModeEnabled: on });
  }

  setStream(on: boolean): void {
    if (on) {
      this.stream = { active: true, started: Date.now(), bytes: 0 };
      this.streamSkipped = 0;
      this.streamTotal = 0;
    } else this.stream.active = false;
    this.reconnecting = false;
    this.broadcast(SUB.Outputs, 'StreamStateChanged', { outputActive: on, outputState: on ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
  }

  setRecord(on: boolean): void {
    if (on) this.record = { active: true, started: Date.now(), bytes: 0, paused: false };
    else this.record.active = false;
    this.broadcast(SUB.Outputs, 'RecordStateChanged', { outputActive: on, outputState: on ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: on ? null : 'C:/Users/obs/Videos/2026-11-28 20-00-00.mkv' });
  }

  setMute(name: string, muted: boolean): void {
    const i = this.input(name);
    i.muted = muted;
    this.broadcast(SUB.Inputs, 'InputMuteStateChanged', { inputName: i.name, inputUuid: i.uuid, inputMuted: muted });
  }

  quit(): void {
    this.broadcast(SUB.General, 'ExitStarted', {});
    setTimeout(() => this.dropAll(), 50);
  }

  private broadcast(sub: number, eventType: string, eventData: object): void {
    const msg = JSON.stringify({ op: OP.Event, d: { eventType, eventIntent: sub, eventData } });
    for (const s of this.sessions) if (s.identified && s.subs & sub) s.peer.send(msg);
  }

  private tick(): void {
    // Half a second of a 30 fps show at about 6 Mbit/s.
    this.renderTotal += 15;
    if (this.stream.active) {
      this.streamTotal += 15;
      if (!this.reconnecting) this.stream.bytes += Math.round((5_800_000 + Math.random() * 600_000) / 16);
    }
    if (this.record.active && !this.record.paused) {
      this.record.bytes += Math.round(12_000_000 / 16);
      this.diskMb = Math.max(0, this.diskMb - 0.75);
    }
  }

  private meters(): void {
    const t = Date.now() / 1000;
    const inputs = this.inputs
      .filter((i) => i.audio)
      .map((i, n) => {
        const base = i.muted ? 0 : i.level * 10 ** (i.volumeDb / 20) * (0.55 + 0.45 * Math.abs(Math.sin(t * (1.3 + n * 0.7))));
        const ch = (k: number) => {
          const v = Math.min(1, base * (k ? 0.9 : 1) * (0.85 + Math.random() * 0.15));
          return [v * 0.7, v, v];
        };
        return { inputName: i.name, inputUuid: i.uuid, inputLevelsMul: [ch(0), ch(1)] };
      });
    this.broadcast(SUB.InputVolumeMeters, 'InputVolumeMeters', { inputs });
  }

  private hook(req: http.IncomingMessage, res: http.ServerResponse): void {
    const u = new URL(req.url ?? '/', 'http://sim');
    const q = (k: string) => u.searchParams.get(k);
    const on = q('on') !== '0';
    try {
      switch (u.pathname) {
        case '/sim/scene': {
          const name = this.scene(q('name') ?? '').name;
          if (q('to') === 'preview' && this.studio) this.setPreview(name);
          else this.setProgram(name);
          break;
        }
        case '/sim/studio':
          this.setStudio(on);
          break;
        case '/sim/stream':
          this.setStream(on);
          break;
        case '/sim/record':
          this.setRecord(on);
          break;
        case '/sim/drop':
          this.streamSkipped += Number(q('frames') ?? 30);
          break;
        case '/sim/lag':
          this.renderSkipped += Number(q('frames') ?? 30);
          break;
        case '/sim/reconnecting':
          this.reconnecting = on;
          this.broadcast(SUB.Outputs, 'StreamStateChanged', { outputActive: this.stream.active, outputState: on ? 'OBS_WEBSOCKET_OUTPUT_RECONNECTING' : 'OBS_WEBSOCKET_OUTPUT_RECONNECTED' });
          break;
        case '/sim/disk':
          this.diskMb = Number(q('mb') ?? 2000);
          break;
        case '/sim/mute':
          this.setMute(q('input') ?? '', on);
          break;
        case '/sim/scenes':
          this.setScenes(Number(q('n') ?? 11));
          break;
        case '/sim/quit':
          this.quit();
          break;
        case '/sim/silent':
          this.silent = on;
          break;
        default:
          res.writeHead(404).end('not a sim hook\n');
          return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
    } catch (e) {
      res.writeHead(400).end(`${(e as Error).message.split('|').pop()}\n`);
    }
  }
}
