// One Resolume computer: reads its composition, follows what it pushes, and keeps it in memory only.
// Commands go out only through send(), which the module calls on an operator's action.
//
// How it talks (Resolume's web server, Preferences › Webserver, default port 8080, no login):
//   GET  /api/v1/product                          name and version; also the heartbeat every few seconds
//   GET  /api/v1/composition                      the whole composition, once on connect
//   WS   /api/v1                                  sends the composition on connect and on every structure change;
//                                                 {"action":"subscribe","parameter":"/parameter/by-id/<id>"}
//                                                 makes it push parameter_update for that value
//   GET  /api/v1/composition/layers/L/clips/C/thumbnail   a clip's thumbnail (PNG)
// Subscribing is a read: it only asks Resolume to report a value. The commands are in send().

import { EventEmitter } from 'node:events';
import { applyUpdate, parseComposition, positionSubscriptions, type CompositionView, type ParamRef } from './model.js';

export const DEFAULT_PORT = 8080;

export interface ArenaEntry {
  id: string;
  host: string;
  /** Web server port. 0: 8080. */
  port: number;
  /** Name to show instead of the composition's. */
  label: string;
}

export interface ArenaView {
  id: string;
  host: string;
  port: number;
  name: string;
  /** "Arena 7.22.1", from /api/v1/product. */
  product: string;
  reachable: boolean;
  /** True once a composition has been read. */
  read: boolean;
  lastError: string;
  composition: CompositionView | null;
}

export type Command =
  | { action: 'column'; column: number }
  | { action: 'clip'; layer: number; column: number }
  | { action: 'clear-layer'; layer: number }
  | { action: 'clear-all' }
  | { action: 'deck'; deck: number }
  | { action: 'bypass' | 'solo'; layer: number; on: boolean };

export class CommandError extends Error {}

const HEARTBEAT_MS = () => Number(process.env.RCS_RESOLUME_HEARTBEAT_MS) || 5000;
const TIMEOUT_MS = () => Number(process.env.RCS_RESOLUME_TIMEOUT_MS) || 3000;
const RETRY_MS = () => Number(process.env.RCS_RESOLUME_RETRY_MS) || 3000;

/** Turns a fetch failure into words an operator can act on. */
function why(e: unknown, host: string, port: number): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string } };
  const code = err?.cause?.code;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `No answer from ${host}:${port}`;
  if (code === 'ECONNREFUSED') return `Nothing on ${host}:${port}. Turn on the web server in Resolume's Preferences`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `Can't reach ${host}`;
  if (code === 'ENOTFOUND') return `Unknown host ${host}`;
  // Node's fetch refuses the ports browsers block (6000, 6665-6669 and others), whatever is listening there.
  if ((err?.cause as { message?: string } | undefined)?.message === 'bad port') return `Port ${port} can't be used here. Pick another web server port in Resolume`;
  return (err?.cause as { message?: string } | undefined)?.message || err?.message || String(e);
}

export class Arena extends EventEmitter {
  view: ArenaView;
  private raw: unknown = null;
  private byId = new Map<number, ParamRef>();
  private byPath = new Map<string, ParamRef>();
  /** Parameters subscribed on the current socket. */
  private subscribed = new Set<string>();
  private positions = new Set<string>();
  private ws: WebSocket | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private stopped = false;
  private misses = 0;
  private thumbs = new Map<string, Promise<string | null>>();
  /** Bumped for every position update, so the module knows when to send times. */
  ticks = 0;

  constructor(readonly entry: ArenaEntry) {
    super();
    this.view = { id: entry.id, host: entry.host, port: this.port, name: entry.label || entry.host, product: '', reachable: false, read: false, lastError: '', composition: null };
  }

  get port(): number {
    return this.entry.port || DEFAULT_PORT;
  }

  private url(path: string): string {
    const host = this.entry.host.includes(':') && !this.entry.host.startsWith('[') ? `[${this.entry.host}]` : this.entry.host;
    return `http://${host}:${this.port}/api/v1${path}`;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
    this.heartbeat = setInterval(() => void this.beat(), HEARTBEAT_MS());
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.retry) clearTimeout(this.retry);
    this.heartbeat = this.retry = null;
    this.closeSocket();
  }

  /** Reconnects now (the Setup page's Reconnect). Reads only. */
  reconnect(): void {
    if (this.stopped) return;
    this.closeSocket();
    void this.connect();
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.subscribed.clear();
    this.positions.clear();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
  }

  private async get(path: string): Promise<Response> {
    const r = await fetch(this.url(path), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS()) });
    if (!r.ok) throw new Error(`Resolume answered ${r.status} to ${path}`);
    return r;
  }

  private down(message: string): void {
    const changed = this.view.reachable || this.view.lastError !== message;
    this.view.reachable = false;
    this.view.lastError = message;
    if (changed) this.emit('change');
  }

  private later(): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.connect();
    }, RETRY_MS());
  }

  /** Reads the product and the composition, then opens the socket that follows changes. */
  private async connect(): Promise<void> {
    if (this.stopped || this.ws) return;
    try {
      const p = (await (await this.get('/product')).json()) as { name?: string; major?: number; minor?: number; micro?: number };
      this.view.product = [p?.name || 'Resolume', [p?.major, p?.minor, p?.micro].filter((x) => typeof x === 'number').join('.')].filter(Boolean).join(' ');
      this.applyComposition(await (await this.get('/composition')).json());
    } catch (e) {
      this.down(why(e, this.entry.host, this.port));
      return this.later();
    }
    if (this.stopped) return;
    const host = this.entry.host.includes(':') && !this.entry.host.startsWith('[') ? `[${this.entry.host}]` : this.entry.host;
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${host}:${this.port}/api/v1`);
    } catch (e) {
      this.down(why(e, this.entry.host, this.port));
      return this.later();
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.misses = 0;
      this.view.reachable = true;
      this.view.lastError = '';
      this.resubscribe();
      this.emit('change');
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      let m: any;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.onMessage(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.closeSocket();
      this.down(`Lost the connection to ${this.entry.host}`);
      this.later();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  /** The socket can go quiet without closing (a cable pulled): the product read every few seconds notices. */
  private async beat(): Promise<void> {
    if (this.stopped || !this.ws) return;
    try {
      await this.get('/product');
      this.misses = 0;
    } catch (e) {
      if (++this.misses < 2) return;
      this.closeSocket();
      this.down(why(e, this.entry.host, this.port));
      this.later();
    }
  }

  private onMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (!m.type && Array.isArray(m.layers) && Array.isArray(m.columns)) {
      this.applyComposition(m);
      this.resubscribe();
      return;
    }
    if (m.type && m.type !== 'parameter_update' && m.type !== 'parameter_subscribed') return; // sources, effects
    const ref = (typeof m.id === 'number' ? this.byId.get(m.id) : undefined) ?? (typeof m.path === 'string' ? this.byPath.get(m.path) : undefined);
    const c = this.view.composition;
    if (!ref || !c) return;
    if (ref.kind === 'clip-position') {
      applyUpdate(c, ref, m);
      this.ticks++;
      return;
    }
    if (applyUpdate(c, ref, m)) {
      if (ref.kind === 'clip-state') this.followPositions();
      this.emit('change');
    }
  }

  private applyComposition(raw: unknown): void {
    const p = parseComposition(raw);
    this.raw = raw;
    this.byId = p.byId;
    this.byPath = p.byPath;
    this.view.composition = p.view;
    this.view.read = true;
    this.view.name = this.entry.label || p.view.name || this.entry.host;
    this.pending = p.subscriptions.map((s) => s.parameter);
    this.emit('change');
  }

  private pending: string[] = [];

  private sendWs(m: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Brings the socket's subscriptions in line with the composition just read. */
  private resubscribe(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const want = new Set(this.pending);
    for (const p of this.subscribed) if (!want.has(p)) this.sendWs({ action: 'unsubscribe', parameter: p });
    for (const p of want) if (!this.subscribed.has(p)) this.sendWs({ action: 'subscribe', parameter: p });
    this.subscribed = want;
    // A new composition may have new parameter ids: positions start over.
    for (const p of this.positions) this.sendWs({ action: 'unsubscribe', parameter: p });
    this.positions.clear();
    this.followPositions();
  }

  /** Follows the positions of the clips playing now, and stops following the rest. */
  private followPositions(): void {
    const c = this.view.composition;
    if (!c || this.ws?.readyState !== WebSocket.OPEN) return;
    const want = new Set(positionSubscriptions(this.raw, c));
    for (const p of this.positions) if (!want.has(p)) this.sendWs({ action: 'unsubscribe', parameter: p });
    for (const p of want) if (!this.positions.has(p)) this.sendWs({ action: 'subscribe', parameter: p });
    this.positions = want;
  }

  /** A clip's thumbnail as base64 PNG, kept per clip and thumbnail version. A read. */
  thumbnail(layer: number, column: number): Promise<string | null> {
    const clip = this.view.composition?.layers[layer - 1]?.clips[column - 1];
    if (!clip || clip.state === 'empty' || !this.view.reachable) return Promise.resolve(null);
    const key = `${clip.id}:${clip.thumb}`;
    let p = this.thumbs.get(key);
    if (!p) {
      p = this.get(`/composition/layers/${layer}/clips/${column}/thumbnail`)
        .then(async (r) => Buffer.from(await r.arrayBuffer()).toString('base64'))
        .catch(() => {
          this.thumbs.delete(key); // try again next time it is asked for
          return null;
        });
      this.thumbs.set(key, p);
      // Keep the most recent few hundred.
      while (this.thumbs.size > 400) this.thumbs.delete(this.thumbs.keys().next().value!);
    }
    return p;
  }

  private async post(path: string, what: string): Promise<void> {
    let r: Response;
    try {
      r = await fetch(this.url(path), { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS()) });
    } catch (e) {
      throw new CommandError(`Not sent: ${why(e, this.entry.host, this.port)}`);
    }
    if (r.status === 404) throw new CommandError(`${what}: Resolume has no such item`);
    if (!r.ok) throw new CommandError(`${what}: Resolume answered ${r.status}`);
  }

  /**
   * Sends one command. Only the module's operator-action paths call this, and only with Allow controls on.
   * What it changed is shown once Resolume pushes it back, not from what was asked.
   */
  async send(cmd: Command): Promise<string> {
    const c = this.view.composition;
    if (!this.view.reachable || !c) throw new CommandError(`${this.view.name} is not connected`);
    switch (cmd.action) {
      case 'column': {
        const col = c.columns[cmd.column - 1];
        if (!col) throw new CommandError('No such column');
        await this.post(`/composition/columns/${cmd.column}/connect`, col.name);
        return `Triggered ${col.name}`;
      }
      case 'clip': {
        const clip = c.layers[cmd.layer - 1]?.clips[cmd.column - 1];
        if (!clip || clip.state === 'empty') throw new CommandError('No clip there');
        await this.post(`/composition/layers/${cmd.layer}/clips/${cmd.column}/connect`, clip.name || 'Clip');
        return `Triggered ${clip.name || 'clip'} on ${c.layers[cmd.layer - 1]!.name}`;
      }
      case 'clear-layer': {
        const l = c.layers[cmd.layer - 1];
        if (!l) throw new CommandError('No such layer');
        await this.post(`/composition/layers/${cmd.layer}/clear`, l.name);
        return `Cleared ${l.name}`;
      }
      case 'clear-all': {
        // As Companion's "Clear All Layers": every layer's clear, top to bottom.
        for (const l of c.layers) await this.post(`/composition/layers/${l.index}/clear`, l.name);
        return 'Cleared all layers';
      }
      case 'deck': {
        const d = c.decks[cmd.deck - 1];
        if (!d) throw new CommandError('No such deck');
        if (this.ws?.readyState !== WebSocket.OPEN) throw new CommandError(`${this.view.name} is not connected`);
        this.sendWs({ action: 'trigger', parameter: `/composition/decks/${cmd.deck}/select` });
        return `Selected ${d.name}`;
      }
      case 'bypass':
      case 'solo': {
        const l = c.layers[cmd.layer - 1];
        if (!l) throw new CommandError('No such layer');
        if (this.ws?.readyState !== WebSocket.OPEN) throw new CommandError(`${this.view.name} is not connected`);
        this.sendWs({ action: 'set', parameter: `/composition/layers/${cmd.layer}/${cmd.action === 'bypass' ? 'bypassed' : 'solo'}`, value: cmd.on });
        return `${l.name}: ${cmd.action} ${cmd.on ? 'on' : 'off'}`;
      }
    }
  }
}
