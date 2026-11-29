// One obs-websocket v5 connection: signs in, sends requests, passes events on. Reconnecting is up to the
// caller (src/obs/computer.ts). Uses Node's built-in WebSocket (Node 22), so the package needs no
// dependencies.

import { EventEmitter } from 'node:events';
import { authString, CLOSE_AUTH_FAILED, CLOSE_TEXT, ObsError, OP, RPC_VERSION, type Hello } from './protocol.js';

export interface ClientOptions {
  /** The WebSocket password, or '' when OBS has authentication off. */
  password: string;
  eventSubscriptions: number;
  timeoutMs?: number;
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Events: 'identified' (hello), 'event' (type, data), 'closed' (text, { auth: boolean, code }).
 * 'closed' fires once, whether the connection never opened, sign-in failed or it dropped later.
 */
export class ObsClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private closed = false;
  identified = false;
  hello: Hello | null = null;

  constructor(
    readonly url: string,
    private readonly o: ClientOptions
  ) {
    super();
  }

  static url(host: string, port: number): string {
    return `ws://${host.includes(':') ? `[${host}]` : host}:${port}`;
  }

  connect(): void {
    const WS = (globalThis as any).WebSocket as typeof WebSocket | undefined;
    if (!WS) {
      queueMicrotask(() => this.finish('this Node.js has no WebSocket (needs Node 22)', false, 0));
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WS(this.url);
    } catch (e) {
      queueMicrotask(() => this.finish((e as Error).message, false, 0));
      return;
    }
    this.ws = ws;
    const timeoutMs = this.o.timeoutMs ?? 4000;
    const signIn = setTimeout(() => {
      if (!this.identified) this.finish('no answer', false, 0);
    }, timeoutMs);
    ws.addEventListener('message', (ev) => {
      let m: any;
      try {
        m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString());
      } catch {
        return;
      }
      this.onMessage(m, signIn);
    });
    ws.addEventListener('close', (ev) => {
      clearTimeout(signIn);
      const code = (ev as CloseEvent).code;
      const text = CLOSE_TEXT[code] ?? (this.identified ? 'connection closed' : 'refused');
      this.finish(text, code === CLOSE_AUTH_FAILED, code);
    });
    ws.addEventListener('error', () => {
      // A close event follows with the details; nothing to do here.
    });
  }

  private onMessage(m: any, signIn: NodeJS.Timeout): void {
    const d = m?.d ?? {};
    switch (m?.op) {
      case OP.Hello: {
        this.hello = d as Hello;
        if (d.rpcVersion < RPC_VERSION) return this.finish(CLOSE_TEXT[4010], false, 4010);
        const identify: any = { rpcVersion: RPC_VERSION, eventSubscriptions: this.o.eventSubscriptions };
        if (d.authentication) {
          if (!this.o.password) return this.finish('OBS needs a password: set it in Setup', true, CLOSE_AUTH_FAILED);
          identify.authentication = authString(this.o.password, d.authentication.salt, d.authentication.challenge);
        }
        this.send({ op: OP.Identify, d: identify });
        return;
      }
      case OP.Identified:
        // OBS answers a Reidentify with Identified too; only the first one is the sign-in.
        if (this.identified) return;
        clearTimeout(signIn);
        this.identified = true;
        this.emit('identified', this.hello);
        return;
      case OP.Event:
        this.emit('event', d.eventType, d.eventData ?? {});
        return;
      case OP.RequestResponse: {
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId);
        clearTimeout(p.timer);
        const st = d.requestStatus ?? {};
        if (st.result) p.resolve(d.responseData ?? {});
        else p.reject(new ObsError(st.comment || `${d.requestType} failed (code ${st.code})`, st.code ?? 0));
        return;
      }
    }
  }

  private send(m: unknown): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  request<T = any>(requestType: string, requestData?: object, timeoutMs = this.o.timeoutMs ?? 4000): Promise<T> {
    if (!this.identified || this.closed) return Promise.reject(new ObsError('not connected'));
    const requestId = String(++this.seq);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ObsError(`${requestType}: no answer`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.send({ op: OP.Request, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } });
    });
  }

  /** Changes which events OBS sends (a read: it changes nothing in OBS). */
  subscribe(eventSubscriptions: number): void {
    this.o.eventSubscriptions = eventSubscriptions;
    if (this.identified) this.send({ op: OP.Reidentify, d: { eventSubscriptions } });
  }

  close(): void {
    this.finish('closed', false, 1000, true);
  }

  private finish(text: string, auth: boolean, code: number, quiet = false): void {
    if (this.closed) return;
    this.closed = true;
    this.identified = false;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ObsError('connection closed'));
    }
    this.pending.clear();
    try {
      this.ws?.close();
    } catch {
      // already closing
    }
    this.ws = null;
    if (!quiet) this.emit('closed', text, { auth, code });
  }
}
