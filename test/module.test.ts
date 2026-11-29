// The module against the simulated OBS and the SDK's fake controller: the source-of-truth rules (start,
// restore and reconnect only read; commands only on an operator action with Allow controls on), the
// keys and their arming, pictures and meters only while a view shows them, secrets, and the web view's
// messages.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, layout, UI_LIMIT, type Config, type State } from '../src/index.js';
import { SUB } from '../src/obs/protocol.js';
import { SimObs, type SimObsOptions } from '../src/sim/obs.js';

let m: TestModule<State, Config> | null = null;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(() => {
  process.env.RCS_OBS_STATS_MS = '150';
  process.env.RCS_OBS_RETRY_MS = '60';
});

afterEach(async () => {
  // The controller refuses longer key and strip labels (protocol limits.ts).
  for (const k of m?.keys ?? []) {
    expect([...(k?.label ?? '')].length).toBeLessThanOrEqual(10);
    expect([...(k?.sublabel ?? '')].length).toBeLessThanOrEqual(12);
  }
  for (const i of m?.strip ?? []) expect([...i.label].length).toBeLessThanOrEqual(8);
  for (const u of m?.uiMessages ?? []) expect(JSON.stringify(u.message).length).toBeLessThan(64 * 1024);
  await m?.close();
  m = null;
  while (cleanups.length) await cleanups.pop()!();
});

const snap = () => (m ? [...m.uiMessages].reverse().find((x) => x.message?.type === 'snapshot')?.message : null);
const pc = () => snap()?.computers.find((c: any) => c.id === snap().current);

async function until(check: () => boolean, ms = 4000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}: ${JSON.stringify(pc()?.statusText)} ${m?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function obs(o: SimObsOptions = {}) {
  const s = new SimObs(o);
  const port = await s.listen();
  cleanups.push(() => s.close());
  return { s, port };
}

const entry = (port: number, id = 'a', label = 'Stream PC') => ({ id, label, host: '127.0.0.1', port, muteInput: '' });

interface Opts {
  allow?: boolean;
  arm?: boolean;
  rate?: number;
  state?: State;
  reason?: 'boot' | 'restore' | 'user' | 'recover';
  deck?: { columns: number; rows: number };
  secrets?: Record<string, unknown>;
  visible?: boolean;
  /** Don't wait for OBS to connect. */
  noWait?: boolean;
}

async function start(computers: Config['computers'], o: Opts = {}) {
  const config: Config = { computers, pictureRate: o.rate ?? 1, armSceneKeys: o.arm ?? true, allowControls: o.allow ?? false };
  m = await startTestModule(mod, { config, state: o.state, reason: o.reason, deck: o.deck, secrets: o.secrets, visible: o.visible ?? true });
  await m.settle();
  if (!o.noWait && computers.length && computers.every((c) => c.host)) await until(() => snap()?.computers.every((c: any) => c.ready), 4000, 'for OBS');
  await m.settle();
  return m;
}

const face = (i: number) => m!.keys[i];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('OBS is the source of truth', () => {
  it.each(['boot', 'restore', 'user', 'recover'] as const)('only reads on a %s start, whatever the save says', async (reason) => {
    const { s, port } = await obs({ studio: true });
    await start([entry(port)], { allow: true, reason, state: { computer: 'a', scenePage: 0 } });
    await wait(400);
    expect(s.commands).toEqual([]);
    expect(s.requests.every((r) => r.startsWith('Get'))).toBe(true);
    expect(Object.keys(m!.state).sort()).toEqual(['computer', 'scenePage']);
    // Nothing OBS is doing ends up in config or state (named saves).
    expect(JSON.stringify([m!.config, m!.state])).not.toMatch(/Wide|Starting Soon|Mic\/Aux|Pastor/);
  });

  it('reconnect only reads', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    await m!.sendUi({ type: 'reconnect' });
    await until(() => pc()?.ready, 3000, 'back');
    await wait(200);
    expect(s.commands).toEqual([]);
  });

  it('shows changes made in OBS on the keys', async () => {
    const { s, port } = await obs();
    await start([entry(port)]);
    expect(face(1)).toMatchObject({ label: 'Wide', sublabel: 'PROGRAM' });
    s.setProgram('Pastor');
    await until(() => face(2)?.sublabel === 'PROGRAM', 2000, 'tally');
    expect(face(1)?.sublabel).toBe('scene 2');
    s.setStream(true);
    await until(() => face(KEY.stream)?.label === 'LIVE', 2000, 'live');
    s.setMute('Mic/Aux', true);
    await until(() => face(KEY.mute)?.sublabel === 'MUTED', 2000, 'muted');
  });
});

describe('Allow controls', () => {
  it('off: keys and the screen send nothing', async () => {
    const { s, port } = await obs({ studio: true });
    await start([entry(port)], { allow: false });
    expect(face(KEY.take)).toMatchObject({ label: 'VIEW ONLY' });
    for (const k of [0, 3, KEY.studio, KEY.mute, KEY.stream, KEY.record, KEY.take]) {
      await m!.press(k);
      await m!.press(k);
    }
    for (const msg of [
      { type: 'scene', scene: 'Slides', to: 'program' },
      { type: 'scene', scene: 'Slides', to: 'preview' },
      { type: 'take' },
      { type: 'stream', on: true },
      { type: 'record', on: true },
      { type: 'studio', on: false },
      { type: 'mute', input: 'Mic/Aux', muted: true }
    ])
      await m!.sendUi(msg);
    await wait(200);
    expect(s.commands).toEqual([]);
    expect(m!.notifications.some((n) => /Allow controls/.test(n.text))).toBe(true);
  });
});

describe('keys with Allow controls on', () => {
  it('Studio Mode: a scene key goes to preview on one press, TAKE transitions', async () => {
    const { s, port } = await obs({ studio: true });
    await start([entry(port)], { allow: true });
    await m!.press(5); // Slides
    await until(() => face(5)?.sublabel === 'PREVIEW', 2000, 'preview');
    expect(s.commands).toEqual([{ type: 'SetCurrentPreviewScene', data: { sceneName: 'Slides' } }]);
    expect(face(KEY.take)).toMatchObject({ label: 'TAKE', sublabel: 'Slides' });
    await m!.press(KEY.take);
    await until(() => face(5)?.sublabel === 'PROGRAM', 2000, 'program');
    expect(s.commands.at(-1)?.type).toBe('TriggerStudioModeTransition');
    expect(s.program).toBe('Slides');
  });

  it('without Studio Mode and Arm scene keys on: the first press arms, the second cuts', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true, arm: true });
    await m!.press(3);
    expect(face(3)).toMatchObject({ label: 'Lyrics', sublabel: 'PRESS AGAIN' });
    expect(snap().armed).toMatchObject({ key: 3, action: 'program', what: 'Cut program to Lyrics' });
    expect(s.commands).toEqual([]);
    await m!.press(3);
    await until(() => face(3)?.sublabel === 'PROGRAM', 2000, 'cut');
    expect(s.commands).toEqual([{ type: 'SetCurrentProgramScene', data: { sceneName: 'Lyrics' } }]);
  });

  it('an armed scene key times out after 3 seconds, and another key disarms it', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    await m!.press(3);
    await m!.press(4); // another scene: arms that one instead
    expect(face(3)?.sublabel).toBe('scene 4');
    expect(face(4)?.sublabel).toBe('PRESS AGAIN');
    await wait(3200);
    await m!.settle();
    expect(face(4)?.sublabel).toBe('scene 5');
    await m!.press(4);
    expect(s.commands).toEqual([]);
  });

  it('without Studio Mode and Arm scene keys off: one press cuts', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true, arm: false });
    await m!.press(3);
    await until(() => s.program === 'Lyrics', 2000, 'cut');
    expect(s.commands).toHaveLength(1);
  });

  it('stream and record always arm first', async () => {
    const { s, port } = await obs({ studio: true });
    await start([entry(port)], { allow: true, arm: false });
    await m!.press(KEY.stream);
    expect(face(KEY.stream)).toMatchObject({ label: 'GO LIVE?', sublabel: 'PRESS AGAIN' });
    expect(s.commands).toEqual([]);
    await m!.press(KEY.stream);
    await until(() => face(KEY.stream)?.label === 'LIVE', 2000, 'live');
    await m!.press(KEY.stream);
    expect(face(KEY.stream)).toMatchObject({ label: 'STOP LIVE?' });
    await m!.press(KEY.record); // a different key: the stream is no longer armed
    expect(face(KEY.stream)?.label).toBe('LIVE');
    await m!.press(KEY.record);
    await until(() => face(KEY.record)?.label === 'REC', 2000, 'rec');
    expect(s.commands.map((c) => c.type)).toEqual(['StartStream', 'StartRecord']);
  });

  it('an armed stop goes away if the stream stops in OBS meanwhile', async () => {
    const { s, port } = await obs();
    s.setStream(true);
    await start([entry(port)], { allow: true });
    await m!.press(KEY.stream);
    expect(face(KEY.stream)?.label).toBe('STOP LIVE?');
    s.setStream(false);
    await until(() => face(KEY.stream)?.label === 'STREAM', 2000, 'disarmed');
    await m!.press(KEY.stream); // arms a start, does not start
    expect(s.commands).toEqual([]);
  });

  it('Studio Mode and mute act on one press', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    expect(face(KEY.mute)).toMatchObject({ label: 'Mic/Aux', sublabel: 'live' });
    await m!.press(KEY.mute);
    await until(() => face(KEY.mute)?.sublabel === 'MUTED', 2000, 'muted');
    await m!.press(KEY.studio);
    await until(() => face(KEY.studio)?.sublabel === 'on', 2000, 'studio');
    expect(s.commands.map((c) => c.type)).toEqual(['SetInputMute', 'SetStudioModeEnabled']);
    expect(s.commands[0].data).toEqual({ inputName: 'Mic/Aux', inputMuted: true });
  });

  it('TAKE does nothing outside Studio Mode', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    expect(face(KEY.take)).toMatchObject({ label: 'TAKE', sublabel: 'studio off' });
    await m!.press(KEY.take);
    expect(s.commands).toEqual([]);
  });

  it('the mute key follows the input chosen in Setup', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    await m!.sendUi({ type: 'edit-computer', computer: { id: 'a', muteInput: 'Pulpit Mic' } });
    expect(face(KEY.mute)?.label).toBe('Pulpit Mic');
    await m!.press(KEY.mute);
    expect(s.commands[0].data).toEqual({ inputName: 'Pulpit Mic', inputMuted: true });
  });

  it('pages through scenes on the MORE key', async () => {
    const { port } = await obs({ scenes: 14 });
    await start([entry(port)]);
    expect(face(KEY.page)).toMatchObject({ label: 'MORE ▶', sublabel: 'page 1/2' });
    await m!.press(KEY.page);
    expect(face(0)?.label).toBe('Video Roll');
    expect(m!.state.scenePage).toBe(1);
    await m!.press(KEY.page);
    expect(m!.state.scenePage).toBe(0);
  });
});

describe('the web view and panel', () => {
  it('cuts, previews and takes from the screen, which asks first in the page itself', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { allow: true });
    await m!.sendUi({ type: 'scene', computer: 'a', scene: 'Slides', to: 'program' });
    await m!.sendUi({ type: 'studio', computer: 'a', on: true });
    await until(() => pc()?.studio, 2000, 'studio');
    await m!.sendUi({ type: 'scene', computer: 'a', scene: 'Lyrics', to: 'preview' });
    await m!.sendUi({ type: 'take', computer: 'a' });
    await m!.sendUi({ type: 'record', computer: 'a', on: true });
    await m!.sendUi({ type: 'mute', computer: 'a', input: 'Band Mix', muted: false });
    expect(s.commands.map((c) => c.type)).toEqual(['SetCurrentProgramScene', 'SetStudioModeEnabled', 'SetCurrentPreviewScene', 'TriggerStudioModeTransition', 'StartRecord', 'SetInputMute']);
    await m!.sendUi({ type: 'mute', computer: 'a', input: 'Lower Third' }); // no audio: not sent
    expect(s.commands).toHaveLength(6);
  });

  it('adds, edits and removes computers; the panel and keys follow the one shown', async () => {
    const one = await obs();
    const two = await obs({ studio: true });
    await start([entry(one.port)]);
    await m!.sendUi({ type: 'add-computer', computer: { host: '127.0.0.1', port: two.port, label: 'Record PC' } });
    await until(() => snap().computers.length === 2 && snap().computers[1].ready, 3000, 'second');
    const id = snap().computers[1].id;
    expect(m!.config.computers[1]).toMatchObject({ label: 'Record PC', host: '127.0.0.1', port: two.port });
    await m!.sendUi({ type: 'show', id });
    expect(m!.state.computer).toBe(id);
    await until(() => face(KEY.studio)?.sublabel === 'on', 2000, 'second on the keys');
    await m!.sendUi({ type: 'edit-computer', computer: { id, host: 'not a host!' } });
    expect(m!.notifications.at(-1)?.text).toMatch(/not an IP address/);
    await m!.sendUi({ type: 'remove-computer', id });
    expect(m!.config.computers).toHaveLength(1);
    expect(m!.state.computer).toBe('a');
    for (let i = 0; i < 4; i++) await m!.sendUi({ type: 'add-computer', computer: {} });
    expect(m!.config.computers).toHaveLength(4);
    expect(m!.notifications.at(-1)?.text).toMatch(/Up to 4/);
    expect(one.s.commands.concat(two.s.commands)).toEqual([]);
  });

  it('keeps the password a secret, never in config or a UI, and signs in with it', async () => {
    const { s, port } = await obs({ password: 'hunter22' });
    await start([entry(port)], { noWait: true });
    await until(() => pc()?.authProblem, 3000, 'needs a password');
    expect(face(KEY.stream)?.label).toBe('OFFLINE');
    await m!.sendUi({ type: 'password', id: 'a', password: 'hunter22' });
    expect(m!.secrets).toEqual({ passwords: { a: 'hunter22' } });
    await until(() => pc()?.ready, 3000, 'signed in');
    expect(pc().passwordSet).toBe(true);
    expect(JSON.stringify(m!.uiMessages)).not.toContain('hunter22');
    expect(JSON.stringify(m!.config)).not.toContain('hunter22');
    await m!.sendUi({ type: 'remove-computer', id: 'a' });
    expect(m!.secrets).toEqual({ passwords: {} });
    expect(s.commands).toEqual([]);
  });

  it('starts from a save with the password in secrets', async () => {
    const { port } = await obs({ password: 'pw' });
    await start([entry(port)], { secrets: { passwords: { a: 'pw' } }, reason: 'restore' });
    expect(pc().ready).toBe(true);
  });
});

describe('pictures and meters', () => {
  it('takes pictures only while a Scenes view is open, and keeps each under the message limit', async () => {
    const { s, port } = await obs({ studio: true });
    await start([entry(port)], { visible: false, rate: 2 });
    await wait(700);
    expect(s.screenshots).toEqual([]);
    await m!.setVisible(true); // the panel shows Scenes
    await until(() => s.screenshots.length >= 3, 3000, 'pictures');
    const pics = m!.uiMessages.filter((x) => x.message?.type === 'picture').map((x) => x.message);
    expect(pics.some((p) => p.scene === s.program)).toBe(true);
    for (const p of pics) expect(JSON.stringify(p).length).toBeLessThan(UI_LIMIT);
    await m!.tapStrip('status');
    await wait(100);
    const n = s.screenshots.length;
    await wait(1200);
    expect(s.screenshots.length).toBe(n);
    // A web view browser on the Scenes page wants them too, until it leaves.
    await m!.connectClient('web1');
    await m!.sendUi({ type: 'watch', page: 'scenes', computer: 'a' }, 'web1');
    await until(() => s.screenshots.length > n, 3000, 'web pictures');
    await m!.disconnectClient('web1');
    await wait(100);
    const n2 = s.screenshots.length;
    await wait(1200);
    expect(s.screenshots.length).toBe(n2);
    expect(s.commands).toEqual([]);
  });

  it('takes no pictures with the picture rate off', async () => {
    const { s, port } = await obs();
    await start([entry(port)], { rate: 0 });
    await wait(800);
    expect(s.screenshots).toEqual([]);
  });

  it('sends meters only while an Audio view is open', async () => {
    const { s, port } = await obs();
    await start([entry(port)]);
    await wait(300);
    expect(m!.uiMessages.some((x) => x.message?.type === 'meters')).toBe(false);
    await m!.tapStrip('audio');
    await until(() => m!.uiMessages.some((x) => x.message?.type === 'meters'), 2000, 'meters');
    expect(s.reidentify.at(-1)! & SUB.InputVolumeMeters).toBeTruthy();
    await m!.tapStrip('scenes');
    await until(() => !(s.reidentify.at(-1)! & SUB.InputVolumeMeters), 2000, 'meters off');
  });
});

describe('connection and decks', () => {
  it('shows OFFLINE, then comes back when OBS restarts', async () => {
    const { s, port } = await obs();
    await start([entry(port)]);
    s.dropAll();
    await until(() => face(KEY.stream)?.label === 'OFFLINE', 2000, 'offline');
    expect(face(0)?.label).toBeUndefined();
    await until(() => face(KEY.stream)?.label === 'STREAM', 3000, 'back');
    expect(s.commands).toEqual([]);
  });

  it('with no computer, the keys point to Setup', async () => {
    await start([]);
    expect(face(KEY.stream)).toMatchObject({ label: 'NO OBS' });
    expect(m!.status?.connection).toBe('disconnected');
  });

  it('fills a larger deck with more scenes and keeps the controls on the bottom row', async () => {
    const { port } = await obs({ scenes: 30 });
    await start([entry(port)], { deck: { columns: 8, rows: 4 } });
    const L = layout({ columns: 8, rows: 4 });
    expect(L.scenes).toHaveLength(26);
    expect([L.page, L.studio, L.mute, L.stream, L.record, L.take]).toEqual([26, 27, 28, 29, 30, 31]);
    expect(face(25)?.label).toBe('Scene 26');
    expect(face(L.take)?.label).toBe('TAKE');
    await m!.press(L.page);
    expect(face(0)?.label).toBe('Scene 27');
    await m!.setDeck(5, 3);
    expect(m!.state.scenePage).toBe(1);
    expect(face(KEY.take)?.label).toBe('TAKE');
  });

  it('5×3 layout is the plan: scenes 1-9, more, Studio, mute, stream, record, TAKE', () => {
    expect(KEY).toMatchObject({ scenes: [0, 1, 2, 3, 4, 5, 6, 7, 8], page: 9, studio: 10, mute: 11, stream: 12, record: 13, take: 14 });
  });
});

describe('files', () => {
  it('ui/common.js and web/common.js are the same file', () => {
    expect(readFileSync(new URL('../ui/common.js', import.meta.url), 'utf8')).toBe(readFileSync(new URL('../web/common.js', import.meta.url), 'utf8'));
  });
});
