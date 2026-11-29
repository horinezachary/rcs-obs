// One OBS computer: keeps the connection up, reads what OBS is doing and keeps it in memory, and sends
// the operator's commands.
//
// Reading: everything once on sign-in, then OBS's own events (scenes, Studio Mode, outputs, mute) as
// they happen, stream/record/performance figures every 2 seconds, and the scene list and Studio Mode
// again every 10 seconds in case an event was missed. Audio meters come only while someone is looking
// at them (a high-volume event subscription, turned on and off with Reidentify). Nothing read is saved.

import { EventEmitter } from 'node:events';
import { ObsClient } from './client.js';
import { BASE_SUBS, ObsError, SUB, toDb, type Hello } from './protocol.js';

export type Connection = 'connected' | 'connecting' | 'disconnected';

export interface Scene {
  name: string;
  uuid: string;
}

export interface AudioInput {
  name: string;
  kind: string;
  muted: boolean;
  /** Fader in dB (-100 is -inf). */
  volumeDb: number;
}

export interface Output {
  active: boolean;
  reconnecting?: boolean;
  paused?: boolean;
  /** "01:02:03.456" from OBS. */
  timecode: string;
  durationMs: number;
  bytes: number;
  /** Stream only: frames dropped by the network, and every frame sent. */
  skipped?: number;
  total?: number;
  congestion?: number;
}

export interface Stats {
  cpu: number;
  memoryMb: number;
  diskMb: number;
  fps: number;
  frameTimeMs: number;
  /** Frames OBS could not render in time ("lagged"). */
  renderSkipped: number;
  renderTotal: number;
  /** Frames the encoder skipped ("encoding overloaded"). */
  encoderSkipped: number;
  encoderTotal: number;
}

/** One sample of the stream's health, every 2 seconds while connected. */
export interface Sample {
  t: number;
  /** Stream bitrate in kbit/s (0 off air). */
  kbps: number;
  /** Network-dropped frames since the last sample. */
  dropped: number;
  /** Lagged (render) plus encoder-skipped frames since the last sample. */
  lagged: number;
}

export const HISTORY = 120; // 4 minutes at 2 s

export interface ComputerOptions {
  password: () => string;
  /** How often stats are read. */
  statsMs?: number;
  /** How often the scene list and Studio Mode are read again. */
  resyncMs?: number;
  timeoutMs?: number;
  /** First retry after a lost connection; doubles up to retryMaxMs. */
  retryMs?: number;
  retryMaxMs?: number;
}

const REVIVE = new Set(['SceneCreated', 'SceneRemoved', 'SceneNameChanged']);
const INPUTS_CHANGED = new Set(['InputCreated', 'InputRemoved', 'InputNameChanged']);

/**
 * Events: 'status' (connection, text), 'change' (anything shown changed), 'meters' (levels).
 */
export class Computer extends EventEmitter {
  connection: Connection = 'connecting';
  statusText = 'Connecting…';
  /** True when OBS refused the password (or wants one): retrying won't help until it changes. */
  authProblem = false;
  ready = false;
  busy = false;
  obsVersion = '';
  wsVersion = '';
  platform = '';
  video = { width: 0, height: 0, fps: 0 };
  imageFormat = 'png';
  scenes: Scene[] = [];
  program = '';
  preview = '';
  studio = false;
  transition = { name: '', durationMs: 0 };
  stream: Output = { active: false, timecode: '', durationMs: 0, bytes: 0, skipped: 0, total: 0 };
  record: Output = { active: false, timecode: '', durationMs: 0, bytes: 0 };
  /** null when this OBS has no virtual camera or replay buffer set up. */
  virtualCam: boolean | null = null;
  replayBuffer: boolean | null = null;
  stats: Stats | null = null;
  history: Sample[] = [];
  inputs: AudioInput[] = [];
  /** The first mic/aux input, for the mute key when none is chosen. */
  mic1 = '';
  /** Peak dB per channel, per input, while meters are on. */
  levels: Record<string, number[]> = {};

  private client: ObsClient | null = null;
  private stopped = true;
  private retry: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private resyncTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private meters = false;
  private lastSample: { t: number; bytes: number; skipped: number; lagged: number } | null = null;
  private inputsTimer: NodeJS.Timeout | null = null;
  private readonly o: Required<Omit<ComputerOptions, 'password'>> & { password: () => string };

  constructor(
    readonly host: string,
    readonly port: number,
    opts: ComputerOptions
  ) {
    super();
    this.o = {
      statsMs: opts.statsMs ?? 2000,
      resyncMs: opts.resyncMs ?? 10000,
      timeoutMs: opts.timeoutMs ?? 4000,
      retryMs: opts.retryMs ?? 2000,
      retryMaxMs: opts.retryMaxMs ?? 30000,
      password: opts.password
    };
    this.retryDelay = this.o.retryMs;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const c = this.client;
    this.client = null;
    c?.removeAllListeners();
    c?.close();
    this.ready = false;
  }

  /** Drops the connection and opens it again now (Setup's Reconnect, a new password). Reads only. */
  reconnect(): void {
    this.stop();
    this.retryDelay = this.o.retryMs;
    this.authProblem = false;
    this.start();
  }

  private clearTimers(): void {
    for (const t of [this.retry, this.statsTimer, this.resyncTimer, this.inputsTimer]) if (t) clearTimeout(t);
    this.retry = this.statsTimer = this.resyncTimer = this.inputsTimer = null;
  }

  private subs(): number {
    return BASE_SUBS | (this.meters ? SUB.InputVolumeMeters : 0);
  }

  private open(): void {
    if (this.stopped) return;
    const c = new ObsClient(ObsClient.url(this.host, this.port), { password: this.o.password(), eventSubscriptions: this.subs(), timeoutMs: this.o.timeoutMs });
    this.client = c;
    this.setStatus(this.ready ? 'disconnected' : 'connecting', `Connecting to ${this.host}:${this.port}…`);
    c.on('identified', (hello: Hello) => {
      if (this.client !== c) return;
      this.wsVersion = hello?.obsWebSocketVersion ?? '';
      this.readAll()
        .then(() => {
          if (this.client !== c) return;
          this.ready = true;
          this.authProblem = false;
          this.retryDelay = this.o.retryMs;
          this.setStatus('connected', this.describe());
          this.emit('change');
          this.statsTimer = setTimeout(() => this.pollStats(c), this.o.statsMs);
          this.resyncTimer = setTimeout(() => this.resync(c), this.o.resyncMs);
        })
        .catch((e) => {
          if (this.client === c) c.close();
          this.lost(`could not read OBS: ${(e as Error).message}`, false);
        });
    });
    c.on('event', (type: string, data: any) => {
      if (this.client === c) this.onEvent(type, data);
    });
    c.on('closed', (text: string, info: { auth: boolean }) => {
      if (this.client !== c) return;
      this.lost(text, info.auth);
    });
    c.connect();
  }

  private lost(text: string, auth: boolean): void {
    if (this.stopped) return;
    this.clearTimers();
    this.client?.removeAllListeners();
    this.client = null;
    const was = this.ready;
    this.ready = false;
    this.levels = {};
    this.lastSample = null;
    this.authProblem = auth;
    const where = `${this.host}:${this.port}`;
    this.setStatus(was ? 'disconnected' : auth ? 'disconnected' : 'connecting', auth ? `${where}: ${text}` : was ? `Lost OBS at ${where}: ${text}` : `No OBS at ${where} (${text})`);
    this.emit('change');
    // A wrong password stays wrong: retry slowly until Setup changes it.
    const delay = auth ? this.o.retryMaxMs : this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.o.retryMaxMs);
    this.retry = setTimeout(() => this.open(), delay);
  }

  private describe(): string {
    return `OBS ${this.obsVersion}${this.platform ? ` · ${this.platform}` : ''}`;
  }

  private req<T = any>(type: string, data?: object): Promise<T> {
    const c = this.client;
    if (!c) return Promise.reject(new ObsError('not connected'));
    return c.request<T>(type, data);
  }

  /** Optional reads: a feature this OBS lacks (no replay buffer set up) answers null. */
  private maybe<T = any>(type: string, data?: object): Promise<T | null> {
    return this.req<T>(type, data).catch(() => null);
  }

  private async readAll(): Promise<void> {
    const [version, video, list, studio] = await Promise.all([this.req('GetVersion'), this.maybe('GetVideoSettings'), this.req('GetSceneList'), this.req('GetStudioModeEnabled')]);
    this.obsVersion = version.obsVersion ?? '';
    this.platform = version.platformDescription || version.platform || '';
    const formats: string[] = version.supportedImageFormats ?? [];
    this.imageFormat = ['jpg', 'jpeg', 'webp', 'png'].find((f) => formats.includes(f)) ?? 'png';
    if (video) this.video = { width: video.baseWidth ?? 0, height: video.baseHeight ?? 0, fps: video.fpsDenominator ? Math.round((video.fpsNumerator / video.fpsDenominator) * 100) / 100 : 0 };
    this.applySceneList(list);
    this.studio = !!studio.studioModeEnabled;
    if (this.studio && !this.preview) this.preview = (await this.maybe('GetCurrentPreviewScene'))?.currentPreviewSceneName ?? '';
    if (!this.studio) this.preview = '';
    await Promise.all([this.readTransition(), this.readOutputs(), this.readStats(), this.readInputs()]);
  }

  private applySceneList(list: any): void {
    // OBS lists scenes bottom first (sceneIndex 0 is the bottom of its Scenes dock); show them as the dock does.
    const scenes = Array.isArray(list?.scenes) ? [...list.scenes] : [];
    scenes.sort((a, b) => (b.sceneIndex ?? 0) - (a.sceneIndex ?? 0));
    this.scenes = scenes.map((s) => ({ name: String(s.sceneName ?? ''), uuid: String(s.sceneUuid ?? '') })).filter((s) => s.name);
    if (typeof list?.currentProgramSceneName === 'string') this.program = list.currentProgramSceneName;
    if (typeof list?.currentPreviewSceneName === 'string') this.preview = list.currentPreviewSceneName ?? '';
  }

  private async readTransition(): Promise<void> {
    const t = await this.maybe('GetCurrentSceneTransition');
    if (t) this.transition = { name: t.transitionName ?? '', durationMs: t.transitionDuration ?? 0 };
  }

  private async readOutputs(): Promise<void> {
    const [s, r, v, b] = await Promise.all([this.maybe('GetStreamStatus'), this.maybe('GetRecordStatus'), this.maybe('GetVirtualCamStatus'), this.maybe('GetReplayBufferStatus')]);
    if (s)
      this.stream = {
        active: !!s.outputActive,
        reconnecting: !!s.outputReconnecting,
        timecode: s.outputTimecode ?? '',
        durationMs: s.outputDuration ?? 0,
        bytes: s.outputBytes ?? 0,
        skipped: s.outputSkippedFrames ?? 0,
        total: s.outputTotalFrames ?? 0,
        congestion: s.outputCongestion ?? 0
      };
    if (r) this.record = { active: !!r.outputActive, paused: !!r.outputPaused, timecode: r.outputTimecode ?? '', durationMs: r.outputDuration ?? 0, bytes: r.outputBytes ?? 0 };
    this.virtualCam = v ? !!v.outputActive : null;
    this.replayBuffer = b ? !!b.outputActive : null;
  }

  private async readStats(): Promise<void> {
    const s = await this.maybe('GetStats');
    if (!s) return;
    this.stats = {
      cpu: Math.round((s.cpuUsage ?? 0) * 10) / 10,
      memoryMb: Math.round(s.memoryUsage ?? 0),
      diskMb: Math.round(s.availableDiskSpace ?? 0),
      fps: Math.round((s.activeFps ?? 0) * 10) / 10,
      frameTimeMs: Math.round((s.averageFrameRenderTime ?? 0) * 10) / 10,
      renderSkipped: s.renderSkippedFrames ?? 0,
      renderTotal: s.renderTotalFrames ?? 0,
      encoderSkipped: s.outputSkippedFrames ?? 0,
      encoderTotal: s.outputTotalFrames ?? 0
    };
  }

  private async readInputs(): Promise<void> {
    const [list, special] = await Promise.all([this.req('GetInputList'), this.maybe('GetSpecialInputs')]);
    const all: { inputName: string; inputKind: string }[] = Array.isArray(list?.inputs) ? list.inputs : [];
    // Only inputs with audio answer GetInputMute; the rest (pictures, browser sources…) are left out.
    const audio = await Promise.all(
      all.map(async (i) => {
        const m = await this.maybe('GetInputMute', { inputName: i.inputName });
        if (!m) return null;
        const v = await this.maybe('GetInputVolume', { inputName: i.inputName });
        return { name: i.inputName, kind: i.inputKind ?? '', muted: !!m.inputMuted, volumeDb: Math.round((v?.inputVolumeDb ?? 0) * 10) / 10 } as AudioInput;
      })
    );
    this.inputs = audio.filter((x): x is AudioInput => !!x);
    this.mic1 = special?.mic1 || special?.desktop1 || '';
  }

  private pollStats(c: ObsClient): void {
    if (this.client !== c) return;
    Promise.all([this.readOutputs(), this.readStats()])
      .then(() => {
        if (this.client !== c) return;
        this.sample();
        this.emit('change');
      })
      .catch(() => {})
      .finally(() => {
        if (this.client === c) this.statsTimer = setTimeout(() => this.pollStats(c), this.o.statsMs);
      });
  }

  private sample(): void {
    const now = Date.now();
    const lagged = (this.stats?.renderSkipped ?? 0) + (this.stats?.encoderSkipped ?? 0);
    const skipped = this.stream.skipped ?? 0;
    const bytes = this.stream.bytes;
    const prev = this.lastSample;
    this.lastSample = { t: now, bytes, skipped, lagged };
    if (!prev) return;
    const secs = Math.max(0.001, (now - prev.t) / 1000);
    // Counters reset when a stream starts; a drop backwards is a new stream, not negative frames.
    const kbps = this.stream.active && bytes >= prev.bytes ? Math.round(((bytes - prev.bytes) * 8) / 1000 / secs) : 0;
    this.history.push({ t: now, kbps, dropped: Math.max(0, skipped - prev.skipped), lagged: Math.max(0, lagged - prev.lagged) });
    if (this.history.length > HISTORY) this.history.splice(0, this.history.length - HISTORY);
  }

  private resync(c: ObsClient): void {
    if (this.client !== c) return;
    Promise.all([this.req('GetSceneList'), this.req('GetStudioModeEnabled')])
      .then(([list, studio]) => {
        if (this.client !== c) return;
        this.applySceneList(list);
        this.studio = !!studio.studioModeEnabled;
        if (!this.studio) this.preview = '';
        this.emit('change');
      })
      .catch(() => {})
      .finally(() => {
        if (this.client === c) this.resyncTimer = setTimeout(() => this.resync(c), this.o.resyncMs);
      });
  }

  private onEvent(type: string, d: any): void {
    switch (type) {
      case 'CurrentProgramSceneChanged':
        this.program = d.sceneName ?? '';
        break;
      case 'CurrentPreviewSceneChanged':
        this.preview = d.sceneName ?? '';
        break;
      case 'SceneListChanged':
        this.applySceneList({ scenes: d.scenes });
        break;
      case 'StudioModeStateChanged':
        this.studio = !!d.studioModeEnabled;
        if (!this.studio) this.preview = '';
        else
          void this.maybe('GetCurrentPreviewScene').then((p) => {
            if (p && this.studio) {
              this.preview = p.currentPreviewSceneName ?? '';
              this.emit('change');
            }
          });
        break;
      case 'StreamStateChanged':
        this.stream.active = !!d.outputActive;
        this.stream.reconnecting = d.outputState === 'OBS_WEBSOCKET_OUTPUT_RECONNECTING';
        void this.readOutputs().then(() => this.emit('change'), () => {});
        break;
      case 'RecordStateChanged':
        this.record.active = !!d.outputActive;
        this.record.paused = d.outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED';
        void this.readOutputs().then(() => this.emit('change'), () => {});
        break;
      case 'VirtualcamStateChanged':
        this.virtualCam = !!d.outputActive;
        break;
      case 'ReplayBufferStateChanged':
        this.replayBuffer = !!d.outputActive;
        break;
      case 'InputMuteStateChanged': {
        const i = this.inputs.find((x) => x.name === d.inputName);
        if (i) i.muted = !!d.inputMuted;
        break;
      }
      case 'InputVolumeChanged': {
        const i = this.inputs.find((x) => x.name === d.inputName);
        if (i) i.volumeDb = Math.round((d.inputVolumeDb ?? 0) * 10) / 10;
        break;
      }
      case 'CurrentSceneTransitionChanged':
      case 'CurrentSceneTransitionDurationChanged':
        void this.readTransition().then(() => this.emit('change'), () => {});
        return;
      case 'InputVolumeMeters': {
        const levels: Record<string, number[]> = {};
        for (const i of d.inputs ?? []) {
          const ch: number[][] = Array.isArray(i.inputLevelsMul) ? i.inputLevelsMul : [];
          levels[i.inputName] = ch.slice(0, 2).map((c) => toDb(c?.[1] ?? 0));
        }
        this.levels = levels;
        this.emit('meters');
        return;
      }
      case 'ExitStarted':
        this.client?.close();
        this.lost('OBS is closing', false);
        return;
      default:
        if (REVIVE.has(type)) {
          void this.req('GetSceneList').then((l) => {
            this.applySceneList(l);
            this.emit('change');
          }, () => {});
          return;
        }
        if (INPUTS_CHANGED.has(type)) {
          // Several arrive at once when a scene collection changes: read the inputs once.
          if (this.inputsTimer) clearTimeout(this.inputsTimer);
          this.inputsTimer = setTimeout(() => {
            this.inputsTimer = null;
            void this.readInputs().then(() => this.emit('change'), () => {});
          }, 300);
        }
        return;
    }
    this.emit('change');
  }

  /** Turns the audio meter feed on or off. It changes only what OBS sends this unit. */
  setMeters(on: boolean): void {
    if (this.meters === on) return;
    this.meters = on;
    if (!on) this.levels = {};
    this.client?.subscribe(this.subs());
  }

  get metersOn(): boolean {
    return this.meters;
  }

  /** A picture of a scene as a data: URL, or null. Costs OBS a render, so callers keep it small and rare. */
  async screenshot(scene: string, width: number, height: number, quality: number): Promise<string | null> {
    if (!this.ready) return null;
    const r = await this.maybe('GetSourceScreenshot', { sourceName: scene, imageFormat: this.imageFormat, imageWidth: width, imageHeight: height, imageCompressionQuality: quality });
    const data = r?.imageData;
    if (typeof data !== 'string' || !data.startsWith('data:image/')) return null;
    // OBS labels JPEG as image/jpg, which is not a registered type; browsers want image/jpeg.
    return data.replace(/^data:image\/jpg;/, 'data:image/jpeg;');
  }

  // ---- commands: only ever called on an operator action ----------------------------------------

  private async command(type: string, data?: object): Promise<void> {
    if (!this.ready) throw new ObsError('not connected');
    this.busy = true;
    this.emit('change');
    try {
      await this.req(type, data);
    } finally {
      this.busy = false;
      this.emit('change');
    }
  }

  setProgram(scene: string): Promise<void> {
    return this.command('SetCurrentProgramScene', { sceneName: scene });
  }
  setPreview(scene: string): Promise<void> {
    return this.command('SetCurrentPreviewScene', { sceneName: scene });
  }
  take(): Promise<void> {
    return this.command('TriggerStudioModeTransition');
  }
  setStudio(on: boolean): Promise<void> {
    return this.command('SetStudioModeEnabled', { studioModeEnabled: on });
  }
  setStream(on: boolean): Promise<void> {
    return this.command(on ? 'StartStream' : 'StopStream');
  }
  setRecord(on: boolean): Promise<void> {
    return this.command(on ? 'StartRecord' : 'StopRecord');
  }
  setMute(input: string, muted: boolean): Promise<void> {
    return this.command('SetInputMute', { inputName: input, inputMuted: muted });
  }

  private setStatus(c: Connection, text: string): void {
    if (c === this.connection && text === this.statusText) return;
    this.connection = c;
    this.statusText = text;
    this.emit('status', c, text);
  }
}
