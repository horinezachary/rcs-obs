// OBS Studio: scenes on the keys and the screen with their pictures, Studio Mode preview and TAKE, stream
// and recording, one mute key, audio meters, and the stream's health, for up to four OBS computers.
//
// OBS is the source of truth. Scenes, what is on program and preview, outputs, inputs and figures are
// read from it (obs-websocket 5) and kept only in memory. Config holds the computers (label, address,
// port, the input on the mute key), the picture rate, Arm scene keys and the Allow controls switch;
// state holds the computer the panel and keys show and the scene page. WebSocket passwords are module
// secrets (in named saves, never sent to a UI). Starting, restoring, resuming and reconnecting only
// read. Commands go out only when someone presses a key or taps the screen, and only with Allow controls
// on.
//
// Stream Deck (15 keys):
//   keys 1-9    scenes. In Studio Mode a press puts the scene on preview at once. Without Studio Mode a
//               press cuts program to it: on the second press within 3 s when Arm scene keys is on (the
//               default), on the first when it is off. Red on program, green on preview
//   key 10      more scenes (with more than 9)
//   key 11      Studio Mode, on or off (one press)
//   key 12      mute or unmute one input (Setup picks it; the first mic otherwise; one press)
//   key 13      stream: LIVE with its time, or off air. Start or stop: always press twice
//   key 14      recording, with its time. Start or stop: always press twice
//   key 15      TAKE: preview to program with the current transition (Studio Mode only; one press)
//
// On a larger deck (controller 0.21.0+) scenes fill every key but the last six: the page key, then
// Studio Mode, mute, stream, record and TAKE at the end of the bottom row.

import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { Computer, type Sample } from './obs/computer.js';
import { DEFAULT_PORT } from './obs/protocol.js';

export interface ComputerConfig {
  /** Made by the module when the computer is added; keys the password secret. */
  id: string;
  label: string;
  host: string;
  port: number;
  /** The input on the mute key; '' for OBS's first mic. */
  muteInput: string;
}

export interface Config {
  computers: ComputerConfig[];
  /** Scene pictures per second while a Scenes view is open; 0 is off. */
  pictureRate: number;
  /** Without Studio Mode, a scene key arms on the first press and cuts on the second. */
  armSceneKeys: boolean;
  allowControls: boolean;
}

export interface State {
  /** The computer the panel and keys show (a ComputerConfig id). */
  computer: string;
  scenePage: number;
}

type C = Ctx<State, Config>;
export type View = 'scenes' | 'audio' | 'status' | 'setup';
const VIEWS: View[] = ['scenes', 'audio', 'status', 'setup'];

export const MAX_COMPUTERS = 4;
export const PICTURE_RATES = [0, 0.5, 1, 2];
export const CONFIRM_MS = 3000;
/** UI messages are capped at 64 KB; pictures and snapshots stay under this. */
export const UI_LIMIT = 60 * 1024;
const BIG = { width: 512, quality: 50 };
const SMALL = { width: 320, quality: 45 };

// Key colours: keys have no CSS. Tally as in OBS's multiview: red program, green preview.
const PGM_BG = '#B3261E';
const PVW_BG = '#1E7A3C';
const TAKE_BG = '#F5A524';
const ON_ACCENT = '#16181C';
const DIM_BG = '#24272D';
const STUDIO_BG = '#2D4C7C';
const ARMED_BG = '#5A3A08';
const ARMED_FG = '#FFE2B0';
const WARN_BG = '#7A5A0E';
const DANGER = '#3A1E1C';

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  scenes: number[];
  page: number;
  studio: number;
  mute: number;
  stream: number;
  record: number;
  take: number;
}

/** Where everything goes on a deck of this size. The last five keys are the controls, the page key before them. */
export function layout(g: Grid): Layout {
  const keys = g.columns * g.rows;
  const fn = keys - 5;
  return { keys, scenes: Array.from({ length: fn - 1 }, (_, i) => i), page: fn - 1, studio: fn, mute: fn + 1, stream: fn + 2, record: fn + 3, take: fn + 4 };
}

/** 5 × 3 key numbers (0-based), for tests and docs. */
export const KEY = layout({ columns: 5, rows: 3 });

type ArmAction = { action: 'program'; scene: string } | { action: 'stream'; on: boolean } | { action: 'record'; on: boolean };

interface Armed {
  key: number;
  computer: string;
  act: ArmAction;
  what: string;
  timer: NodeJS.Timeout;
}

interface Watcher {
  page: string;
  computer: string;
}

interface Runtime {
  ctx: C;
  obs: Map<string, Computer>;
  view: View;
  visible: boolean;
  armed: Armed | null;
  /** Web view browsers and the page each has open. */
  watchers: Map<string, Watcher>;
  /** The last picture of each scene, per computer, for newly opened views. */
  pictures: Map<string, Map<string, string>>;
  rotate: Map<string, number>;
  quality: Map<string, number>;
  pictureTimer: NodeJS.Timeout | null;
  picturing: boolean;
  meterTimer: NodeJS.Timeout | null;
  metersDirty: Set<string>;
  drawTimer: NodeJS.Timeout | null;
}
let rt: Runtime | null = null;

const quiet = (p: Promise<unknown>) => void p.catch(() => {}); // the controller may be gone

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$/;
export function validAddress(a: unknown): a is string {
  return typeof a === 'string' && (a === '' || ADDRESS_RE.test(a));
}

function short(s: string | undefined, n: number): string {
  const chars = [...(s ?? '')];
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
}

export function cfg(ctx: C): Config {
  const c = ctx.config ?? ({} as Config);
  return {
    computers: Array.isArray(c.computers) ? c.computers.slice(0, MAX_COMPUTERS) : [],
    pictureRate: PICTURE_RATES.includes(c.pictureRate) ? c.pictureRate : 1,
    armSceneKeys: c.armSceneKeys ?? true,
    allowControls: c.allowControls ?? false
  };
}

function passwords(ctx: C): Record<string, string> {
  const p = ctx.secrets?.value?.passwords;
  return p && typeof p === 'object' ? p : {};
}

function computerCfg(ctx: C, id: string): ComputerConfig | undefined {
  return cfg(ctx).computers.find((x) => x.id === id);
}

/** The computer the panel and keys show: the one in state, else the first. */
function currentId(ctx: C): string {
  const list = cfg(ctx).computers;
  return list.find((x) => x.id === ctx.state.value.computer)?.id ?? list[0]?.id ?? '';
}

function obs(id: string): Computer | null {
  return rt?.obs.get(id) ?? null;
}

function current(ctx: C): Computer | null {
  return obs(currentId(ctx));
}

function perPage(ctx: C): number {
  return layout(grid(ctx)).scenes.length;
}

function pages(ctx: C): number {
  return Math.max(1, Math.ceil((current(ctx)?.scenes.length ?? 0) / perPage(ctx)));
}

/** The input on the mute key: Setup's choice, else OBS's first mic, else the first audio input. */
function muteInput(ctx: C, id: string): string {
  const o = obs(id);
  const chosen = computerCfg(ctx, id)?.muteInput ?? '';
  if (!o) return chosen;
  if (chosen && o.inputs.some((i) => i.name === chosen)) return chosen;
  if (o.mic1 && o.inputs.some((i) => i.name === o.mic1)) return o.mic1;
  return o.inputs[0]?.name ?? chosen;
}

const clock = (tc: string) => (tc || '00:00:00').slice(0, 8);

// ---- connections --------------------------------------------------------------------------------

/** Opens a connection to each configured computer and closes removed ones. Reads only. */
function sync(ctx: C, force: string[] = []): void {
  if (!rt) return;
  const r = rt;
  const want = cfg(ctx).computers;
  for (const [id, o] of r.obs) {
    const c = want.find((x) => x.id === id);
    if (!c || !c.host || c.host !== o.host || c.port !== o.port || force.includes(id)) {
      o.removeAllListeners();
      o.stop();
      r.obs.delete(id);
      r.pictures.delete(id);
    }
  }
  const statsMs = Number(process.env.RCS_OBS_STATS_MS) || undefined; // faster reads for development and tests
  const retryMs = Number(process.env.RCS_OBS_RETRY_MS) || undefined;
  for (const c of want) {
    if (!c.host || r.obs.has(c.id)) continue;
    const o = new Computer(c.host, c.port, { password: () => passwords(ctx)[c.id] ?? '', ...(statsMs ? { statsMs, resyncMs: statsMs * 5 } : {}), ...(retryMs ? { retryMs, retryMaxMs: retryMs * 4 } : {}) });
    r.obs.set(c.id, o);
    o.on('status', () => {
      if (rt === r && r.obs.get(c.id) === o) status(ctx);
    });
    o.on('change', () => {
      if (rt !== r || r.obs.get(c.id) !== o) return;
      if (r.armed && r.armed.computer === c.id && !stillArmed(ctx)) disarm();
      scheduleDraw(ctx);
    });
    o.on('meters', () => {
      if (rt === r && r.obs.get(c.id) === o) r.metersDirty.add(c.id);
    });
    o.start();
  }
  needs(ctx);
  status(ctx);
}

function status(ctx: C): void {
  const list = cfg(ctx).computers;
  if (!list.length) return quiet(ctx.status('disconnected', 'Add an OBS computer in Setup'));
  const cur = current(ctx);
  const c = computerCfg(ctx, currentId(ctx));
  if (!cur) return quiet(ctx.status('disconnected', `Set the address of ${c?.label || 'OBS'} in Setup`));
  const up = list.filter((x) => obs(x.id)?.ready).length;
  const name = c?.label ? `${c.label}: ` : '';
  const others = list.length > 1 ? ` · ${up} of ${list.length} OBS connected` : '';
  quiet(ctx.status(cur.connection, `${name}${cur.statusText}${others}`));
}

/** Pictures and meters run only while a view that shows them is open. */
function needs(ctx: C): void {
  if (!rt) return;
  const r = rt;
  const pics = new Set<string>();
  const meters = new Set<string>();
  const cur = currentId(ctx);
  if (r.visible && r.view === 'scenes') pics.add(cur);
  if (r.visible && r.view === 'audio') meters.add(cur);
  for (const w of r.watchers.values()) {
    if (w.page === 'scenes') pics.add(w.computer);
    if (w.page === 'audio') meters.add(w.computer);
  }
  for (const [id, o] of r.obs) o.setMeters(meters.has(id));
  const rate = cfg(ctx).pictureRate;
  const want = rate > 0 && pics.size > 0;
  if (want && !r.pictureTimer) {
    const loop = () => {
      const rate = cfg(ctx).pictureRate;
      if (rt !== r || !rate) {
        if (rt === r) r.pictureTimer = null;
        return;
      }
      r.pictureTimer = setTimeout(loop, 1000 / rate);
      void pictures(ctx);
    };
    r.pictureTimer = setTimeout(loop, 0);
  } else if (!want && r.pictureTimer) {
    clearTimeout(r.pictureTimer);
    r.pictureTimer = null;
  }
  if (meters.size && !r.meterTimer) r.meterTimer = setInterval(() => sendMeters(ctx), 100);
  else if (!meters.size && r.meterTimer) {
    clearInterval(r.meterTimer);
    r.meterTimer = null;
  }
}

function watchedForPictures(ctx: C): string[] {
  if (!rt) return [];
  const ids = new Set<string>();
  if (rt.visible && rt.view === 'scenes') ids.add(currentId(ctx));
  for (const w of rt.watchers.values()) if (w.page === 'scenes') ids.add(w.computer);
  return [...ids];
}

/**
 * One round of pictures: program and preview, then one more scene in turn, for each computer whose
 * scenes are on screen. A screenshot costs OBS a render, so this stays small and one at a time.
 */
async function pictures(ctx: C): Promise<void> {
  const r = rt;
  if (!r || r.picturing) return;
  r.picturing = true;
  try {
    for (const id of watchedForPictures(ctx)) {
      const o = obs(id);
      if (!o?.ready || !o.scenes.length) continue;
      const live = [o.program, ...(o.studio ? [o.preview] : [])].filter((s) => s && o.scenes.some((x) => x.name === s));
      const rest = o.scenes.map((s) => s.name).filter((s) => !live.includes(s));
      const jobs: { scene: string; big: boolean }[] = live.map((scene) => ({ scene, big: true }));
      if (rest.length) {
        const n = (r.rotate.get(id) ?? 0) % rest.length;
        r.rotate.set(id, n + 1);
        jobs.push({ scene: rest[n], big: false });
      }
      for (const j of jobs) {
        if (rt !== r) return;
        const size = j.big ? BIG : SMALL;
        const aspect = o.video.width && o.video.height ? o.video.height / o.video.width : 9 / 16;
        const key = `${id}:${j.big ? 'b' : 's'}`;
        const q = r.quality.get(key) ?? size.quality;
        const data = await o.screenshot(j.scene, size.width, Math.round(size.width * aspect), q).catch(() => null);
        if (!data || rt !== r) continue;
        const msg = { type: 'picture', computer: id, scene: j.scene, data };
        if (JSON.stringify(msg).length > UI_LIMIT) {
          // Too big for one UI message: ask for a smaller file next time.
          r.quality.set(key, Math.max(15, q - 10));
          continue;
        }
        let cache = r.pictures.get(id);
        if (!cache) r.pictures.set(id, (cache = new Map()));
        cache.set(j.scene, data);
        await ctx.ui.send(msg).catch(() => {});
      }
    }
  } finally {
    r.picturing = false;
  }
}

async function sendPictures(ctx: C, clientId: string, id?: string): Promise<void> {
  if (!rt) return;
  for (const [cid, cache] of rt.pictures) {
    if (id && cid !== id) continue;
    for (const [scene, data] of cache) await ctx.ui.send({ type: 'picture', computer: cid, scene, data }, clientId).catch(() => {});
  }
}

function sendMeters(ctx: C): void {
  if (!rt) return;
  for (const id of rt.metersDirty) {
    const o = obs(id);
    if (o?.metersOn) quiet(ctx.ui.send({ type: 'meters', computer: id, levels: o.levels }));
  }
  rt.metersDirty.clear();
}

// ---- drawing ------------------------------------------------------------------------------------

/** What to warn about: the things that hurt a stream or a recording. */
export function warnings(o: Computer): string[] {
  const w: string[] = [];
  if (!o.ready) return w;
  const recent = o.history.slice(-15); // 30 seconds
  const dropped = recent.reduce((n, s) => n + s.dropped, 0);
  const lagged = recent.reduce((n, s) => n + s.lagged, 0);
  if (o.stream.reconnecting) w.push('The stream is reconnecting');
  if (o.stream.active && dropped > 0) w.push(`Stream dropped ${dropped} frame${dropped > 1 ? 's' : ''} in the last 30 s (network)`);
  if (lagged > 0) w.push(`${lagged} frame${lagged > 1 ? 's' : ''} lagged or skipped in the last 30 s (computer too busy)`);
  if (o.stats && o.stats.diskMb < 10_000) w.push(`Low disk space: ${(o.stats.diskMb / 1000).toFixed(1)} GB free${o.record.active ? ' while recording' : ''}`);
  if (o.stats && o.stats.cpu > 85) w.push(`OBS is using ${Math.round(o.stats.cpu)}% CPU`);
  return w;
}

function history(h: Sample[]) {
  return { kbps: h.map((s) => s.kbps), dropped: h.map((s) => s.dropped), lagged: h.map((s) => s.lagged) };
}

function computerView(ctx: C, c: ComputerConfig, withHistory: boolean) {
  const o = obs(c.id);
  return {
    id: c.id,
    label: c.label,
    host: c.host,
    port: c.port,
    muteInput: c.muteInput,
    passwordSet: !!passwords(ctx)[c.id],
    connection: o?.connection ?? 'disconnected',
    statusText: o?.statusText ?? (c.host ? '' : 'Set the address'),
    ready: !!o?.ready,
    busy: !!o?.busy,
    authProblem: !!o?.authProblem,
    obsVersion: o?.obsVersion ?? '',
    platform: o?.platform ?? '',
    video: o?.video ?? null,
    scenes: o?.scenes.map((s) => s.name) ?? [],
    program: o?.program ?? '',
    preview: o?.studio ? o.preview : '',
    studio: !!o?.studio,
    transition: o?.transition ?? null,
    stream: o?.stream ?? null,
    record: o?.record ?? null,
    virtualCam: o?.virtualCam ?? null,
    replayBuffer: o?.replayBuffer ?? null,
    stats: o?.stats ?? null,
    history: withHistory && o ? history(o.history) : null,
    inputs: o?.inputs ?? [],
    mute: muteInput(ctx, c.id),
    warnings: o ? warnings(o) : []
  };
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const cur = currentId(ctx);
  const base = {
    type: 'snapshot',
    current: cur,
    scenePage: ctx.state.value.scenePage,
    perPage: perPage(ctx),
    view: rt?.view ?? 'scenes',
    config: { pictureRate: c.pictureRate, armSceneKeys: c.armSceneKeys, allowControls: c.allowControls },
    maxComputers: MAX_COMPUTERS,
    armed: rt?.armed ? { key: rt.armed.key, computer: rt.armed.computer, action: rt.armed.act.action, what: rt.armed.what } : null
  };
  let s = { ...base, computers: c.computers.map((x) => computerView(ctx, x, true)) };
  // Keep under the UI message limit: history goes first, the shown computer's last.
  if (JSON.stringify(s).length > UI_LIMIT) s = { ...base, computers: c.computers.map((x) => computerView(ctx, x, x.id === cur)) };
  if (JSON.stringify(s).length > UI_LIMIT) s = { ...base, computers: c.computers.map((x) => computerView(ctx, x, false)) };
  return s;
}

/** The controller refuses a whole keys.setMany over these limits, so every face is cut to fit. */
export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;

function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

function keyFaces(ctx: C): KeySetParams[] {
  const L = layout(grid(ctx));
  const o = current(ctx);
  const c = cfg(ctx);
  const faces: KeySetParams[] = [];
  const armed = rt?.armed?.computer === currentId(ctx) ? rt.armed : null;
  const isArmed = (k: number) => armed?.key === k;

  if (!o?.ready) {
    for (let k = 0; k < L.keys; k++) faces.push({ index: k });
    const cc = computerCfg(ctx, currentId(ctx));
    faces[L.stream] = !c.computers.length ? { index: L.stream, label: 'NO OBS', sublabel: 'open Setup', background: DANGER } : { index: L.stream, label: 'OFFLINE', sublabel: cc?.label || cc?.host || 'no address', background: DANGER };
    return faces.map(fit);
  }

  const page = ctx.state.value.scenePage;
  for (const [i, k] of L.scenes.entries()) {
    const n = page * L.scenes.length + i;
    const scene = o.scenes[n];
    if (!scene) {
      faces.push({ index: k });
      continue;
    }
    const pgm = scene.name === o.program;
    const pvw = o.studio && scene.name === o.preview;
    if (isArmed(k)) faces.push({ index: k, label: scene.name, sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
    else
      faces.push({
        index: k,
        label: scene.name,
        sublabel: pgm && pvw ? 'PGM · PVW' : pgm ? 'PROGRAM' : pvw ? 'PREVIEW' : `scene ${n + 1}`,
        ...(pgm ? { background: PGM_BG } : pvw ? { background: PVW_BG } : {})
      });
  }
  faces.push(pages(ctx) > 1 ? { index: L.page, label: 'MORE ▶', sublabel: `page ${page + 1}/${pages(ctx)}` } : { index: L.page });

  faces.push({ index: L.studio, label: 'STUDIO', sublabel: o.studio ? 'on' : 'off', background: o.studio ? STUDIO_BG : DIM_BG });

  const mi = muteInput(ctx, currentId(ctx));
  const input = o.inputs.find((i) => i.name === mi);
  faces.push(input ? { index: L.mute, label: input.name, sublabel: input.muted ? 'MUTED' : 'live', background: input.muted ? PGM_BG : DIM_BG } : { index: L.mute, label: 'MUTE', sublabel: 'no input', background: DIM_BG });

  if (isArmed(L.stream)) faces.push({ index: L.stream, label: o.stream.active ? 'STOP LIVE?' : 'GO LIVE?', sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
  else if (o.stream.reconnecting) faces.push({ index: L.stream, label: 'RECONNECT', sublabel: 'stream…', background: WARN_BG });
  else if (o.stream.active) faces.push({ index: L.stream, label: 'LIVE', sublabel: clock(o.stream.timecode), background: PGM_BG });
  else faces.push({ index: L.stream, label: 'STREAM', sublabel: 'off air', background: DIM_BG });

  if (isArmed(L.record)) faces.push({ index: L.record, label: o.record.active ? 'STOP REC?' : 'RECORD?', sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
  else if (o.record.active && o.record.paused) faces.push({ index: L.record, label: 'PAUSED', sublabel: clock(o.record.timecode), background: WARN_BG });
  else if (o.record.active) faces.push({ index: L.record, label: 'REC', sublabel: clock(o.record.timecode), background: PGM_BG });
  else faces.push({ index: L.record, label: 'RECORD', sublabel: 'stopped', background: DIM_BG });

  if (!o.studio) faces.push({ index: L.take, label: 'TAKE', sublabel: 'studio off', background: DIM_BG });
  else if (!c.allowControls) faces.push({ index: L.take, label: 'VIEW ONLY', sublabel: 'controls off', background: DIM_BG });
  else if (o.busy) faces.push({ index: L.take, label: 'TAKE', sublabel: 'sending…', background: DIM_BG });
  else faces.push({ index: L.take, label: 'TAKE', sublabel: o.preview || 'preview', background: TAKE_BG, color: ON_ACCENT });
  return faces.map(fit);
}

function scheduleDraw(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  const r = rt;
  r.drawTimer = setTimeout(() => {
    r.drawTimer = null;
    if (rt === r) quiet(clampPage(ctx).then(() => draw(ctx)));
  }, 30);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  // The screens are drawn even if the keys are refused.
  const keys = clientId ? Promise.resolve() : ctx.keys.setMany(keyFaces(ctx));
  await ctx.ui.send(snapshot(ctx), clientId);
  await keys;
}

async function clampPage(ctx: C): Promise<void> {
  if (ctx.state.value.scenePage >= pages(ctx)) await ctx.state.patch({ scenePage: 0 });
}

// ---- operator actions: the only things that change OBS ----------------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

/** The armed action still makes sense: same scene in the same place, the output still in that state. */
function stillArmed(ctx: C): boolean {
  const a = rt?.armed;
  if (!a) return false;
  const o = obs(a.computer);
  if (!o?.ready || a.computer !== currentId(ctx)) return false;
  const now = commandFor(ctx, a.key);
  return !!now && JSON.stringify(now) === JSON.stringify(a.act);
}

/** What an arming key would do now. */
function commandFor(ctx: C, index: number): ArmAction | null {
  const o = current(ctx);
  if (!o?.ready) return null;
  const L = layout(grid(ctx));
  if (index === L.stream) return { action: 'stream', on: !o.stream.active };
  if (index === L.record) return { action: 'record', on: !o.record.active };
  const slot = L.scenes.indexOf(index);
  if (slot >= 0 && !o.studio) {
    const scene = o.scenes[ctx.state.value.scenePage * L.scenes.length + slot];
    if (scene) return { action: 'program', scene: scene.name };
  }
  return null;
}

function describe(act: ArmAction): string {
  if (act.action === 'program') return `Cut program to ${act.scene}`;
  if (act.action === 'stream') return act.on ? 'Start streaming' : 'Stop streaming';
  return act.on ? 'Start recording' : 'Stop recording';
}

function mayControl(ctx: C, id: string): Computer | null {
  const o = obs(id);
  if (!o?.ready) {
    quiet(ctx.notify('Not connected to OBS', 'warning'));
    return null;
  }
  if (!cfg(ctx).allowControls) {
    quiet(ctx.notify('Controls are off. Turn on Allow controls in Setup.', 'warning'));
    return null;
  }
  return o;
}

function label(ctx: C, id: string): string {
  const c = computerCfg(ctx, id);
  return c?.label || c?.host || 'OBS';
}

async function act(ctx: C, id: string, what: string, run: (o: Computer) => Promise<void>, who: string): Promise<void> {
  const o = mayControl(ctx, id);
  if (!o) return;
  try {
    await run(o);
    await ctx.log('info', `${label(ctx, id)}: ${what} (${who})`);
  } catch (e) {
    await ctx.notify(`${what}: not done. ${(e as Error).message}`, 'error');
  }
  scheduleDraw(ctx);
}

function runArmed(ctx: C, id: string, a: ArmAction, who: string): Promise<void> {
  if (a.action === 'program') return act(ctx, id, describe(a), (o) => o.setProgram(a.scene), who);
  if (a.action === 'stream') return act(ctx, id, describe(a), (o) => o.setStream(a.on), who);
  return act(ctx, id, describe(a), (o) => o.setRecord(a.on), who);
}

/** First press arms; a second press of the same key within CONFIRM_MS sends it. */
async function pressArming(ctx: C, index: number, a: ArmAction): Promise<void> {
  if (!rt) return;
  const id = currentId(ctx);
  if (!mayControl(ctx, id)) {
    disarm();
    return draw(ctx);
  }
  const was = rt.armed;
  if (was && was.key === index && was.computer === id && JSON.stringify(was.act) === JSON.stringify(a)) {
    disarm();
    await runArmed(ctx, id, a, 'the panel keys');
    return draw(ctx);
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    computer: id,
    act: a,
    what: describe(a),
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      scheduleDraw(ctx);
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key says PRESS AGAIN; nothing is sent yet
}

/** A scene from a key or a UI: preview in Studio Mode, else program. */
function sceneTo(ctx: C, id: string, scene: string, to: 'program' | 'preview', who: string): Promise<void> {
  if (to === 'preview') {
    if (!obs(id)?.studio) {
      quiet(ctx.notify('Studio Mode is off in OBS: there is no preview', 'warning'));
      return Promise.resolve();
    }
    return act(ctx, id, `Preview ${scene}`, (o) => o.setPreview(scene), who);
  }
  return act(ctx, id, `Cut program to ${scene}`, (o) => o.setProgram(scene), who);
}

function take(ctx: C, id: string, who: string): Promise<void> {
  if (obs(id)?.ready && !obs(id)!.studio) {
    quiet(ctx.notify('TAKE works in Studio Mode. Turn it on with the STUDIO key.', 'warning'));
    return Promise.resolve();
  }
  return act(ctx, id, 'TAKE', (o) => o.take(), who);
}

function toggleMute(ctx: C, id: string, input: string, muted: boolean | undefined, who: string): Promise<void> {
  const i = obs(id)?.inputs.find((x) => x.name === input);
  if (!i) {
    quiet(ctx.notify(input ? `${input} is not an audio input in OBS` : 'Pick the input for the mute key in Setup', 'warning'));
    return Promise.resolve();
  }
  const next = muted ?? !i.muted;
  return act(ctx, id, `${next ? 'Mute' : 'Unmute'} ${input}`, (o) => o.setMute(input, next), who);
}

// ---- the module's own settings ------------------------------------------------------------------

function newId(ctx: C): string {
  const used = new Set(cfg(ctx).computers.map((x) => x.id));
  for (;;) {
    const id = `c${Math.random().toString(36).slice(2, 8)}`;
    if (!used.has(id)) return id;
  }
}

/**
 * Config and secret changes run one at a time: each reads the config, changes it and saves it, so two
 * quick taps must not both start from the same old config.
 */
let chain: Promise<unknown> = Promise.resolve();
function serial(fn: () => Promise<void>): Promise<void> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

async function saveConfig(ctx: C, next: Config, reconnect: string[] = []): Promise<void> {
  await ctx.setConfig(next);
  if (!next.allowControls) disarm();
  sync(ctx, reconnect);
  await clampPage(ctx);
  await draw(ctx);
}

async function setConfig(ctx: C, m: any): Promise<void> {
  const next = { ...cfg(ctx) };
  if (m.pictureRate !== undefined) {
    const r = Number(m.pictureRate);
    if (!PICTURE_RATES.includes(r)) return draw(ctx);
    next.pictureRate = r;
  }
  if (m.armSceneKeys !== undefined) next.armSceneKeys = !!m.armSceneKeys;
  if (m.allowControls !== undefined) next.allowControls = !!m.allowControls;
  await saveConfig(ctx, next);
  if (rt?.pictureTimer) {
    // A new rate: restart the loop at it.
    clearTimeout(rt.pictureTimer);
    rt.pictureTimer = null;
  }
  needs(ctx);
}

/** Checks a computer's fields from a UI. Returns an error to show, or the cleaned changes. */
function cleanComputer(m: any): Partial<ComputerConfig> | string {
  const out: Partial<ComputerConfig> = {};
  if (m.host !== undefined) {
    const a = String(m.host).trim();
    if (!validAddress(a)) return 'That is not an IP address or host name';
    out.host = a;
  }
  if (m.port !== undefined) {
    const p = Number(m.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return 'Port must be 1 to 65535';
    out.port = p;
  }
  if (m.label !== undefined) out.label = short(String(m.label).trim(), 32);
  if (m.muteInput !== undefined) out.muteInput = short(String(m.muteInput), 256);
  return out;
}

async function addComputer(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  if (c.computers.length >= MAX_COMPUTERS) {
    await ctx.notify(`Up to ${MAX_COMPUTERS} OBS computers`, 'warning');
    return draw(ctx);
  }
  const fields = cleanComputer(m);
  if (typeof fields === 'string') {
    await ctx.notify(fields, 'warning');
    return draw(ctx);
  }
  const entry: ComputerConfig = { id: newId(ctx), label: '', host: '', port: DEFAULT_PORT, muteInput: '', ...fields };
  await saveConfig(ctx, { ...c, computers: [...c.computers, entry] });
  if (c.computers.length === 0) await ctx.state.patch({ computer: entry.id });
}

async function editComputer(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const old = c.computers.find((x) => x.id === m.id);
  if (!old) return draw(ctx);
  const fields = cleanComputer(m);
  if (typeof fields === 'string') {
    await ctx.notify(fields, 'warning');
    return draw(ctx);
  }
  await saveConfig(ctx, { ...c, computers: c.computers.map((x) => (x.id === old.id ? { ...x, ...fields, id: old.id } : x)) });
}

async function removeComputer(ctx: C, id: string): Promise<void> {
  const c = cfg(ctx);
  if (!c.computers.some((x) => x.id === id)) return draw(ctx);
  if (rt?.armed?.computer === id) disarm();
  await saveConfig(ctx, { ...c, computers: c.computers.filter((x) => x.id !== id) });
  const pw = { ...passwords(ctx) };
  if (id in pw) {
    delete pw[id];
    await ctx.secrets.set({ passwords: pw }).catch(() => {});
  }
  if (ctx.state.value.computer === id) await ctx.state.patch({ computer: cfg(ctx).computers[0]?.id ?? '', scenePage: 0 });
  await draw(ctx);
}

async function setPassword(ctx: C, id: string, pw: unknown): Promise<void> {
  if (!computerCfg(ctx, id)) return draw(ctx);
  const value = typeof pw === 'string' ? pw.slice(0, 128) : '';
  const all = { ...passwords(ctx) };
  if (value) all[id] = value;
  else delete all[id];
  try {
    await ctx.secrets.set({ passwords: all });
    await ctx.notify(value ? 'Password saved' : 'Password removed');
  } catch (e) {
    await ctx.notify(`Password not saved: ${(e as Error).message}. This needs controller 0.15.0 or later.`, 'error');
  }
  sync(ctx, [id]); // sign in again with it: a read
  await draw(ctx);
}

async function show(ctx: C, id: string): Promise<void> {
  if (!computerCfg(ctx, id) || id === currentId(ctx)) return draw(ctx);
  disarm();
  await ctx.state.patch({ computer: id, scenePage: 0 });
  needs(ctx);
  status(ctx);
  await clampPage(ctx);
  await draw(ctx);
}

/** Moves the strip highlight when the UI changed page itself; older hosts lack strip.select. */
function highlight(ctx: C, view: View): void {
  const strip = ctx.strip as typeof ctx.strip & { select?(id: string): Promise<void> };
  void strip.select?.(view).catch(() => {});
}

function setView(ctx: C, view: View): void {
  if (!rt) return;
  rt.view = view;
  needs(ctx);
}

function cleanup(): void {
  if (!rt) return;
  disarm();
  for (const t of [rt.pictureTimer, rt.drawTimer]) if (t) clearTimeout(t);
  if (rt.meterTimer) clearInterval(rt.meterTimer);
  for (const o of rt.obs.values()) {
    o.removeAllListeners();
    o.stop();
  }
  rt = null;
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more scenes per page. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: scenes per page changed and an armed key may have moved.
  async deck(ctx) {
    disarm();
    await clampPage(ctx);
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    cleanup();
    rt = { ctx, obs: new Map(), view: 'scenes', visible: ctx.visible, armed: null, watchers: new Map(), pictures: new Map(), rotate: new Map(), quality: new Map(), pictureTimer: null, picturing: false, meterTimer: null, metersDirty: new Set(), drawTimer: null };
    await ctx.state.init({ computer: '', scenePage: 0 });
    await ctx.strip.set([
      { id: 'scenes', label: 'Scenes', icon: 'assets/scenes.svg' },
      { id: 'audio', label: 'Audio', icon: 'assets/audio.svg' },
      { id: 'status', label: 'Status', icon: 'assets/status.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    sync(ctx); // reads only: no commands on start, whatever the reason
    await draw(ctx);
  },

  stop() {
    cleanup();
  },

  async visibility(ctx, visible) {
    if (!rt) return;
    rt.visible = visible;
    needs(ctx);
  },

  async keysOwned(ctx, owned) {
    if (!owned) disarm();
    else await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const id = currentId(ctx);
    const o = current(ctx);
    if (index === L.page) {
      if (pages(ctx) <= 1) return;
      disarm();
      await ctx.state.patch({ scenePage: (ctx.state.value.scenePage + 1) % pages(ctx) });
      return draw(ctx);
    }
    if (!o?.ready) {
      if (index === L.stream) {
        setView(ctx, 'setup');
        highlight(ctx, 'setup');
        return draw(ctx);
      }
      return;
    }
    const slot = L.scenes.indexOf(index);
    if (slot >= 0) {
      const scene = o.scenes[ctx.state.value.scenePage * L.scenes.length + slot];
      if (!scene) return;
      if (o.studio) {
        disarm();
        return sceneTo(ctx, id, scene.name, 'preview', 'the panel keys');
      }
      if (cfg(ctx).armSceneKeys) return pressArming(ctx, index, { action: 'program', scene: scene.name });
      disarm();
      return sceneTo(ctx, id, scene.name, 'program', 'the panel keys');
    }
    if (index === L.stream || index === L.record) return pressArming(ctx, index, commandFor(ctx, index)!);
    disarm();
    if (index === L.studio) return act(ctx, id, o.studio ? 'Studio Mode off' : 'Studio Mode on', (x) => x.setStudio(!o.studio), 'the panel keys');
    if (index === L.mute) return toggleMute(ctx, id, muteInput(ctx, id), undefined, 'the panel keys');
    if (index === L.take) return take(ctx, id, 'the panel keys');
  },

  async strip(ctx, id) {
    if (!rt || !VIEWS.includes(id as View)) return;
    setView(ctx, id as View);
    await draw(ctx);
  },

  async client(ctx, { clientId, action }) {
    if (!rt) return;
    if (action === 'connect') {
      await draw(ctx, clientId);
      await sendPictures(ctx, clientId);
    } else {
      rt.watchers.delete(clientId);
      needs(ctx);
    }
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    const id = typeof m.computer === 'string' && computerCfg(ctx, m.computer) ? m.computer : currentId(ctx);
    const who = 'the screen';
    switch (m.type) {
      case 'hello':
        await draw(ctx, clientId);
        return sendPictures(ctx, clientId);
      case 'watch': {
        // A web view page: what it shows decides whether pictures and meters run.
        const page = String(m.page ?? '');
        if (page) rt.watchers.set(clientId, { page, computer: id });
        else rt.watchers.delete(clientId);
        needs(ctx);
        return sendPictures(ctx, clientId, id);
      }
      case 'show':
        return show(ctx, String(m.id ?? ''));
      case 'view':
        if (VIEWS.includes(m.view)) {
          setView(ctx, m.view);
          highlight(ctx, m.view);
        }
        return draw(ctx);
      case 'page': {
        const page = Number(m.page);
        if (Number.isInteger(page) && page >= 0 && page < pages(ctx)) await ctx.state.patch({ scenePage: page });
        return draw(ctx);
      }
      case 'scene':
        if (typeof m.scene !== 'string') return;
        return sceneTo(ctx, id, m.scene, m.to === 'preview' ? 'preview' : 'program', who);
      case 'take':
        return take(ctx, id, who);
      case 'studio':
        return act(ctx, id, m.on ? 'Studio Mode on' : 'Studio Mode off', (o) => o.setStudio(!!m.on), who);
      case 'stream':
        return act(ctx, id, m.on ? 'Start streaming' : 'Stop streaming', (o) => o.setStream(!!m.on), who);
      case 'record':
        return act(ctx, id, m.on ? 'Start recording' : 'Stop recording', (o) => o.setRecord(!!m.on), who);
      case 'mute':
        if (typeof m.input !== 'string') return;
        return toggleMute(ctx, id, m.input, typeof m.muted === 'boolean' ? m.muted : undefined, who);
      case 'config':
        return serial(() => setConfig(ctx, m.config ?? {}));
      case 'add-computer':
        return serial(() => addComputer(ctx, m.computer ?? {}));
      case 'edit-computer':
        return serial(() => editComputer(ctx, m.computer ?? {}));
      case 'remove-computer':
        return serial(() => removeComputer(ctx, String(m.id ?? '')));
      case 'password':
        return serial(() => setPassword(ctx, String(m.id ?? ''), m.password));
      case 'reconnect':
        sync(ctx, m.id ? [String(m.id)] : cfg(ctx).computers.map((x) => x.id));
        return draw(ctx);
    }
  }
});
