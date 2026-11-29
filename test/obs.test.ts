// The obs-websocket client and the Computer reader against the simulated OBS: sign-in, reading, events,
// meters, screenshots, reconnecting, and that reading never sends a command.
import { afterEach, describe, expect, it } from 'vitest';
import { ObsClient } from '../src/obs/client.js';
import { Computer } from '../src/obs/computer.js';
import { authString, BASE_SUBS, SUB, toDb } from '../src/obs/protocol.js';
import { SimObs, type SimObsOptions } from '../src/sim/obs.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function sim(o: SimObsOptions = {}) {
  const s = new SimObs(o);
  const port = await s.listen();
  cleanups.push(() => s.close());
  return { s, port };
}

function computer(port: number, password = '', o: Partial<ConstructorParameters<typeof Computer>[2]> = {}) {
  const c = new Computer('127.0.0.1', port, { password: () => password, statsMs: 100, resyncMs: 300, retryMs: 50, retryMaxMs: 200, ...o });
  cleanups.push(() => c.stop());
  c.start();
  return c;
}

async function until(check: () => boolean, ms = 3000, what = ''): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('protocol', () => {
  it('builds the sign-in string as obs-websocket documents it', () => {
    // base64(sha256(base64(sha256(password + salt)) + challenge))
    expect(authString('supersecretpassword', 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=', '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=')).toBe('1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4=');
  });
  it('turns levels into dB', () => {
    expect(toDb(1)).toBe(0);
    expect(toDb(0.5)).toBe(-6);
    expect(toDb(0)).toBe(-60);
    expect(toDb(0.00001)).toBe(-60);
  });
});

describe('client', () => {
  it('signs in with a password and answers requests', async () => {
    const { port } = await sim({ password: 'pw' });
    const c = new ObsClient(ObsClient.url('127.0.0.1', port), { password: 'pw', eventSubscriptions: BASE_SUBS });
    cleanups.push(() => c.close());
    const ok = new Promise((r) => c.once('identified', r));
    c.connect();
    await ok;
    expect((await c.request('GetVersion')).obsVersion).toBe('31.1.2');
    await expect(c.request('NoSuchThing')).rejects.toThrow(/not valid/);
  });

  it('reports a wrong or missing password as a password problem', async () => {
    const { port } = await sim({ password: 'pw' });
    for (const [pw, text] of [
      ['nope', /wrong password/],
      ['', /needs a password/]
    ] as const) {
      const c = new ObsClient(ObsClient.url('127.0.0.1', port), { password: pw, eventSubscriptions: BASE_SUBS });
      const closed = new Promise<[string, { auth: boolean }]>((r) => c.once('closed', (t, i) => r([t, i])));
      c.connect();
      const [t, info] = await closed;
      expect(t).toMatch(text);
      expect(info.auth).toBe(true);
    }
  });

  it('reports nothing listening', async () => {
    const { s, port } = await sim();
    await s.close();
    const c = new ObsClient(ObsClient.url('127.0.0.1', port), { password: '', eventSubscriptions: BASE_SUBS, timeoutMs: 1000 });
    const closed = new Promise<[string, { auth: boolean }]>((r) => c.once('closed', (t, i) => r([t, i])));
    c.connect();
    const [, info] = await closed;
    expect(info.auth).toBe(false);
  });
});

describe('computer', () => {
  it('reads everything on sign-in, in the order of the Scenes dock, and sends no commands', async () => {
    const { s, port } = await sim({ studio: true });
    const c = computer(port);
    await until(() => c.ready, 3000, 'ready');
    expect(c.connection).toBe('connected');
    expect(c.scenes.map((x) => x.name)).toEqual(s.scenes.map((x) => x.name));
    expect(c.program).toBe('Wide');
    expect(c.preview).toBe(s.preview);
    expect(c.studio).toBe(true);
    expect(c.inputs.map((i) => i.name)).toEqual(['Desktop Audio', 'Mic/Aux', 'Pulpit Mic', 'Band Mix', 'Video Roll']);
    expect(c.inputs.find((i) => i.name === 'Band Mix')?.muted).toBe(true);
    expect(c.mic1).toBe('Mic/Aux');
    expect(c.video).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(c.virtualCam).toBe(false);
    expect(c.transition.name).toBe('Fade');
    await until(() => c.history.length >= 2, 3000, 'samples');
    expect(s.commands).toEqual([]);
    expect(s.requests.every((r) => r.startsWith('Get'))).toBe(true);
  });

  it('follows changes made in OBS itself', async () => {
    const { s, port } = await sim();
    const c = computer(port);
    await until(() => c.ready);
    s.setProgram('Slides');
    await until(() => c.program === 'Slides', 2000, 'program');
    s.setStudio(true);
    await until(() => c.studio && c.preview === 'Slides', 2000, 'studio');
    s.setMute('Mic/Aux', true);
    await until(() => !!c.inputs.find((i) => i.name === 'Mic/Aux')?.muted, 2000, 'mute');
    s.setStream(true);
    await until(() => c.stream.active, 2000, 'stream');
    s.setScenes(4);
    await until(() => c.scenes.length === 4, 2000, 'scene list');
    expect(s.commands).toEqual([]);
  });

  it('notes an OBS without a virtual camera or replay buffer', async () => {
    const { port } = await sim({ bare: true });
    const c = computer(port);
    await until(() => c.ready);
    expect(c.virtualCam).toBeNull();
    expect(c.replayBuffer).toBeNull();
  });

  it('turns meters on and off with Reidentify, and keeps signed in', async () => {
    const { s, port } = await sim();
    const c = computer(port);
    await until(() => c.ready);
    c.setMeters(true);
    await until(() => Object.keys(c.levels).length === 5, 2000, 'levels');
    expect(c.levels['Band Mix']).toEqual([-60, -60]); // muted
    expect(s.reidentify.at(-1)! & SUB.InputVolumeMeters).toBeTruthy();
    c.setMeters(false);
    await until(() => !(s.reidentify.at(-1)! & SUB.InputVolumeMeters), 2000, 'off');
    // A Reidentify is answered with Identified: that must not start a second sign-in.
    const reads = s.requests.filter((r) => r === 'GetVersion').length;
    await new Promise((r) => setTimeout(r, 300));
    expect(s.requests.filter((r) => r === 'GetVersion').length).toBe(reads);
    expect(s.commands).toEqual([]);
  });

  it('takes small screenshots in a format OBS offers', async () => {
    const { s, port } = await sim({ imageFormats: ['bmp', 'png'] });
    const c = computer(port);
    await until(() => c.ready);
    expect(c.imageFormat).toBe('png');
    const pic = await c.screenshot('Wide', 320, 180, 50);
    expect(pic).toMatch(/^data:image\/png;base64,/);
    expect(s.screenshots.at(-1)).toMatchObject({ sourceName: 'Wide', imageWidth: 320, imageFormat: 'png' });
    expect(await c.screenshot('No such scene', 320, 180, 50)).toBeNull();
  });

  it('works out bitrate and dropped frames for the history', async () => {
    const { s, port } = await sim();
    s.setStream(true);
    const c = computer(port, '', { statsMs: 600 });
    await until(() => c.history.length >= 1, 3000, 'first sample');
    s.streamSkipped += 25;
    await until(() => c.history.some((h) => h.dropped === 25), 3000, 'drop');
    const k = c.history.at(-1)!.kbps;
    expect(k).toBeGreaterThan(3000);
    expect(k).toBeLessThan(10000);
  });

  it('comes back after OBS closes, reading only', async () => {
    const { s, port } = await sim();
    const c = computer(port);
    await until(() => c.ready);
    s.quit();
    await until(() => !c.ready, 2000, 'lost');
    expect(c.statusText).toMatch(/closing|closed/);
    await until(() => c.ready, 3000, 'back');
    expect(s.commands).toEqual([]);
  });

  it('sends commands only when asked', async () => {
    const { s, port } = await sim({ studio: true });
    const c = computer(port);
    await until(() => c.ready);
    await c.setPreview('Slides');
    await c.take();
    await until(() => c.program === 'Slides', 2000, 'take');
    await c.setMute('Pulpit Mic', true);
    await c.setStream(true);
    await c.setRecord(true);
    await c.setStudio(false);
    await c.setProgram('Lyrics');
    expect(s.commands.map((x) => x.type)).toEqual(['SetCurrentPreviewScene', 'TriggerStudioModeTransition', 'SetInputMute', 'StartStream', 'StartRecord', 'SetStudioModeEnabled', 'SetCurrentProgramScene']);
    await expect(c.setStream(true)).rejects.toThrow(/already/);
  });
});
