// A simulated Resolume Arena web server for development and tests. Nothing here talks to real equipment.
//
// It serves the parts of Resolume's REST API and WebSocket the module uses, from one model:
//   GET  /api/v1/product, /api/v1/composition, /api/v1/composition/layers/L/clips/C/thumbnail
//   POST /api/v1/composition/columns/N/connect, .../layers/L/clips/C/connect, .../layers/L/clear
//   WS   /api/v1: the composition on connect and on structure changes; subscribe / unsubscribe; trigger
//        (/composition/decks/N/select) and set (/composition/layers/N/bypassed, /solo)
// 4 layers; deck 1 has 12 columns, deck 2 has 8; clips loop and their positions advance.
//
// Every command it is sent is recorded in `writes`, so tests can check that start, restore and reconnect only
// read. Development hooks, as if someone worked Resolume itself (not recorded as writes):
//   GET /sim/trigger?column=N        trigger a column      GET /sim/clip?layer=L&column=C    trigger a clip
//   GET /sim/clear                   clear every layer     GET /sim/deck?deck=N              select a deck
//   GET /sim/add-column?n=N          N new columns (pushes the composition)
//   GET /sim/drop                    close every WebSocket (the module reconnects)
//   GET /sim/down?ms=N               stop answering for N ms

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { thumbnail } from './png.js';
import { accept, type WsPeer } from './ws.js';

interface SimClip {
  id: number;
  p: { name: number; conn: number; pos: number; sel: number };
  name: string;
  durationMs: number;
  positionMs: number;
  connected: boolean;
  hue: number;
  thumbVersion: number;
}

interface SimColumn {
  id: number;
  p: { name: number; conn: number };
  name: string;
  connected: boolean;
}

interface SimDeck {
  id: number;
  p: { name: number; sel: number };
  name: string;
  columns: SimColumn[];
  /** [layer][column] */
  clips: (SimClip | null)[][];
}

interface SimLayer {
  id: number;
  p: { name: number; byp: number; solo: number; master: number; op: number };
  name: string;
  master: number;
  opacity: number;
  bypassed: boolean;
  solo: boolean;
}

export interface Write {
  how: 'POST' | 'trigger' | 'set';
  path: string;
  value?: unknown;
}

interface Param {
  id: number;
  path: string;
  json: Record<string, unknown>;
}

const LAYER_NAMES = ['Background', 'Content', 'Lower thirds', 'Layer #'];
const CLIP_NAMES = ['Ocean Drift', 'Neon Grid', 'Logo Sting', 'Particles', 'Countdown', 'Walkout Loop', 'Sponsor Reel', 'Fire Wall', 'Starfield', 'Tunnel', 'Smoke', 'Glitch', 'Bars', 'Clouds', 'Speaker Intro', 'Lights Up'];

export interface ArenaSimOptions {
  name?: string;
  /** Tick for clip positions and position pushes, ms. */
  tickMs?: number;
}

export class ArenaSimulator {
  readonly name: string;
  readonly writes: Write[] = [];
  /** Every WebSocket message the module sent, reads included. */
  readonly received: any[] = [];
  private nextId = 1000;
  private layers: SimLayer[] = [];
  private decks: SimDeck[] = [];
  private deck = 0;
  master = 1;
  tempo = 120;
  private server: http.Server | null = null;
  private peers = new Map<WsPeer, Set<string>>();
  private tick: NodeJS.Timeout | null = null;
  private downUntil = 0;
  private readonly tickMs: number;

  constructor(opts: ArenaSimOptions = {}) {
    this.name = opts.name ?? 'Main Show';
    this.tickMs = opts.tickMs ?? 100;
    const id = () => this.nextId++;
    this.layers = LAYER_NAMES.map((name, i) => ({
      id: id(),
      p: { name: id(), byp: id(), solo: id(), master: id(), op: id() },
      name,
      master: 1,
      opacity: i === 2 ? 0.8 : 1,
      bypassed: false,
      solo: false
    }));
    const deckShape = [
      { name: 'Show', columns: 12 },
      { name: 'Backup looks', columns: 8 }
    ];
    let n = 0;
    this.decks = deckShape.map((d, di) => ({
      id: id(),
      p: { name: id(), sel: id() },
      name: d.name,
      columns: Array.from({ length: d.columns }, (_, c) => ({ id: id(), p: { name: id(), conn: id() }, name: di === 0 && c === 0 ? 'Walk in' : di === 0 && c === 1 ? 'Opener' : 'Column #', connected: false })),
      clips: this.layers.map((_, l) =>
        Array.from({ length: d.columns }, (_, c) => {
          // A few empty slots, as real compositions have: the logo layer is used in every third column only.
          if ((l === 3 && c % 3 !== 0) || (l === 2 && c % 4 === 3) || (di === 1 && l === 0 && c > 5)) return null;
          n++;
          return {
            id: id(),
            p: { name: id(), conn: id(), pos: id(), sel: id() },
            name: CLIP_NAMES[(n * 7 + l) % CLIP_NAMES.length]!,
            durationMs: 8000 + ((n * 3779) % 52000),
            positionMs: 0,
            connected: false,
            hue: (n * 47 + l * 90) % 360,
            thumbVersion: 1
          };
        })
      )
    }));
  }

  // ---- the model ------------------------------------------------------------------------------------

  private get current(): SimDeck {
    return this.decks[this.deck]!;
  }

  private columnState(d: SimDeck, c: number): string {
    if (d.clips.every((row) => !row[c])) return 'Empty';
    return d.columns[c]!.connected ? 'Connected' : 'Disconnected';
  }

  private cache: { byId: Map<number, Param>; byPath: Map<string, Param> } | null = null;

  /** Every parameter of the selected deck, by id, with its path and JSON. Built once per turn of the event loop. */
  private params(): Map<number, Param> {
    return this.index().byId;
  }

  private index(): { byId: Map<number, Param>; byPath: Map<string, Param> } {
    if (!this.cache) {
      const byId = this.build();
      this.cache = { byId, byPath: new Map([...byId.values()].map((p) => [p.path, p])) };
      setImmediate(() => (this.cache = null));
    }
    return this.cache;
  }

  private build(): Map<number, Param> {
    const m = new Map<number, Param>();
    const add = (id: number, path: string, json: Record<string, unknown>) => m.set(id, { id, path, json: { id, ...json } });
    const d = this.current;
    add(1, '/composition/master', { valuetype: 'ParamRange', min: 0, max: 1, value: this.master });
    add(2, '/composition/tempocontroller/tempo', { valuetype: 'ParamRange', min: 20, max: 500, value: this.tempo });
    this.decks.forEach((x, i) => {
      add(x.p.name, `/composition/decks/${i + 1}/name`, { valuetype: 'ParamString', value: x.name });
      add(x.p.sel, `/composition/decks/${i + 1}/select`, { valuetype: 'ParamBoolean', value: i === this.deck });
    });
    d.columns.forEach((c, i) => {
      add(c.p.name, `/composition/columns/${i + 1}/name`, { valuetype: 'ParamString', value: c.name });
      add(c.p.conn, `/composition/columns/${i + 1}/connect`, { valuetype: 'ParamState', value: this.columnState(d, i), options: ['Empty', 'Disconnected', 'Connected'] });
    });
    this.layers.forEach((l, li) => {
      const L = li + 1;
      add(l.p.name, `/composition/layers/${L}/name`, { valuetype: 'ParamString', value: l.name });
      add(l.p.byp, `/composition/layers/${L}/bypassed`, { valuetype: 'ParamBoolean', value: l.bypassed });
      add(l.p.solo, `/composition/layers/${L}/solo`, { valuetype: 'ParamBoolean', value: l.solo });
      add(l.p.master, `/composition/layers/${L}/master`, { valuetype: 'ParamRange', min: 0, max: 1, value: l.master });
      add(l.p.op, `/composition/layers/${L}/video/opacity`, { valuetype: 'ParamRange', min: 0, max: 1, value: l.opacity });
      d.clips[li]!.forEach((c, ci) => {
        if (!c) return;
        const C = ci + 1;
        add(c.p.name, `/composition/layers/${L}/clips/${C}/name`, { valuetype: 'ParamString', value: c.name });
        add(c.p.conn, `/composition/layers/${L}/clips/${C}/connect`, { valuetype: 'ParamState', value: c.connected ? 'Connected' : 'Disconnected', options: ['Empty', 'Disconnected', 'Previewing', 'Connected', 'Connected & previewing'] });
        add(c.p.pos, `/composition/layers/${L}/clips/${C}/transport/position`, { valuetype: 'ParamRange', min: 0, max: c.durationMs, value: c.positionMs });
      });
    });
    return m;
  }

  composition(): unknown {
    const ps = this.params();
    const p = (id: number) => ps.get(id)!.json;
    const d = this.current;
    let emptyId = 900000;
    return {
      name: { value: this.name },
      master: p(1),
      tempocontroller: { tempo: p(2) },
      decks: this.decks.map((x) => ({ id: x.id, name: p(x.p.name), selected: p(x.p.sel) })),
      columns: d.columns.map((c) => ({ id: c.id, name: p(c.p.name), connected: p(c.p.conn) })),
      layers: this.layers.map((l, li) => ({
        id: l.id,
        name: p(l.p.name),
        master: p(l.p.master),
        bypassed: p(l.p.byp),
        solo: p(l.p.solo),
        video: { opacity: p(l.p.op) },
        clips: d.clips[li]!.map((c) =>
          c
            ? {
                id: c.id,
                name: p(c.p.name),
                connected: p(c.p.conn),
                transport: { position: p(c.p.pos) },
                thumbnail: { size: 0, last_update: String(c.thumbVersion), is_default: false }
              }
            : { id: emptyId++, name: { value: '' }, connected: { value: 'Empty' }, transport: null, thumbnail: { is_default: true } }
        )
      }))
    };
  }

  /** What is playing on each layer of the selected deck, for tests. */
  playing(): { layer: number; column: number; name: string }[] {
    const out: { layer: number; column: number; name: string }[] = [];
    this.current.clips.forEach((row, l) => row.forEach((c, col) => c?.connected && out.push({ layer: l + 1, column: col + 1, name: c.name })));
    return out;
  }

  get selectedDeck(): number {
    return this.deck + 1;
  }

  layer(n: number): SimLayer | undefined {
    return this.layers[n - 1];
  }

  // ---- what Resolume does ----------------------------------------------------------------------------

  private changed: number[] = [];

  private touch(...ids: number[]): void {
    this.changed.push(...ids);
    this.cache = null;
  }

  /** Pushes every changed value to the sockets subscribed to it. */
  private flush(): void {
    if (!this.changed.length) return;
    const ps = this.params();
    const ids = [...new Set(this.changed)];
    this.changed = [];
    for (const [peer, subs] of this.peers) {
      for (const id of ids) {
        const p = ps.get(id);
        if (p && (subs.has(`/parameter/by-id/${id}`) || subs.has(p.path))) peer.send(JSON.stringify({ type: 'parameter_update', path: p.path, ...p.json }));
      }
    }
  }

  private pushComposition(): void {
    this.cache = null;
    const text = JSON.stringify(this.composition());
    for (const peer of this.peers.keys()) peer.send(text);
  }

  private connectClip(l: number, c: number): void {
    const d = this.current;
    d.clips[l]!.forEach((x, i) => {
      if (!x) return;
      const on = i === c;
      if (x.connected !== on || on) this.touch(x.p.conn, x.p.pos);
      x.connected = on;
      if (on) x.positionMs = 0;
    });
  }

  private clearLayer(l: number): void {
    for (const x of this.current.clips[l]!) {
      if (x?.connected) {
        x.connected = false;
        this.touch(x.p.conn);
      }
    }
  }

  private setColumn(c: number | null): void {
    this.current.columns.forEach((col, i) => {
      const on = i === c;
      if (col.connected !== on) this.touch(col.p.conn);
      col.connected = on;
    });
  }

  triggerColumn(c: number): boolean {
    const d = this.current;
    if (!d.columns[c]) return false;
    // A column connects its clip on every layer; a layer with an empty slot in that column is cleared.
    d.clips.forEach((row, l) => (row[c] ? this.connectClip(l, c) : this.clearLayer(l)));
    this.setColumn(c);
    this.flush();
    return true;
  }

  triggerClip(l: number, c: number): boolean {
    if (!this.current.clips[l]?.[c]) return false;
    this.connectClip(l, c);
    this.setColumn(null);
    this.flush();
    return true;
  }

  clear(l: number): boolean {
    if (!this.current.clips[l]) return false;
    this.clearLayer(l);
    this.setColumn(null);
    this.flush();
    return true;
  }

  selectDeck(n: number): boolean {
    if (!this.decks[n] || n === this.deck) return !!this.decks[n];
    this.deck = n;
    // Another deck changes the grid: Resolume sends the whole composition again.
    this.pushComposition();
    return true;
  }

  addColumn(n = 1): void {
    const d = this.current;
    const id = () => this.nextId++;
    for (let i = 0; i < n; i++) {
      d.columns.push({ id: id(), p: { name: id(), conn: id() }, name: 'Column #', connected: false });
      d.clips.forEach((row, l) =>
        row.push({ id: id(), p: { name: id(), conn: id(), pos: id(), sel: id() }, name: `New clip ${l + 1}`, durationMs: 15000, positionMs: 0, connected: false, hue: (l * 70) % 360, thumbVersion: 1 })
      );
    }
    this.pushComposition();
  }

  private advance(): void {
    for (const row of this.current.clips) {
      for (const c of row) {
        if (!c?.connected || !c.durationMs) continue;
        c.positionMs = (c.positionMs + this.tickMs) % c.durationMs; // clips loop
        this.touch(c.p.pos);
      }
    }
    this.flush();
  }

  // ---- the servers --------------------------------------------------------------------------------

  private onWs(peer: WsPeer, text: string): void {
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    this.received.push(m);
    const subs = this.peers.get(peer);
    if (!subs || typeof m?.parameter !== 'string') return;
    const param = m.parameter as string;
    const ix = this.index();
    const byId = /^\/parameter\/by-id\/(\d+)$/.exec(param);
    const p = byId ? ix.byId.get(Number(byId[1])) : ix.byPath.get(param);
    switch (m.action) {
      case 'subscribe':
        subs.add(param);
        if (p) peer.send(JSON.stringify({ type: 'parameter_subscribed', path: p.path, ...p.json }));
        return;
      case 'unsubscribe':
        subs.delete(param);
        return;
      case 'get':
        if (p) peer.send(JSON.stringify({ type: 'parameter_update', path: p.path, ...p.json }));
        return;
      case 'trigger': {
        this.writes.push({ how: 'trigger', path: param });
        const deck = /^\/composition\/decks\/(\d+)\/select$/.exec(param);
        if (deck) this.selectDeck(Number(deck[1]) - 1);
        return;
      }
      case 'set': {
        this.writes.push({ how: 'set', path: param, value: m.value });
        const lm = /^\/composition\/layers\/(\d+)\/(bypassed|solo)$/.exec(param);
        const l = lm ? this.layers[Number(lm[1]) - 1] : undefined;
        if (l && typeof m.value === 'boolean') {
          if (lm![2] === 'solo') l.solo = m.value;
          else l.bypassed = m.value;
          this.touch(lm![2] === 'solo' ? l.p.solo : l.p.byp);
          this.flush();
        }
        return;
      }
    }
  }

  private http(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (Date.now() < this.downUntil) return void req.socket.destroy();
    const url = new URL(req.url ?? '/', 'http://sim');
    const p = url.pathname;
    const q = (k: string) => Number(url.searchParams.get(k));
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const done = (ok: boolean) => {
      res.writeHead(ok ? 204 : 404);
      res.end();
    };

    if (p.startsWith('/sim/')) {
      if (p === '/sim/trigger') return done(this.triggerColumn(q('column') - 1));
      if (p === '/sim/clip') return done(this.triggerClip(q('layer') - 1, q('column') - 1));
      if (p === '/sim/clear') {
        this.layers.forEach((_, l) => this.clearLayer(l));
        this.setColumn(null);
        this.flush();
        return done(true);
      }
      if (p === '/sim/deck') return done(this.selectDeck(q('deck') - 1));
      if (p === '/sim/add-column') return done((this.addColumn(q('n') || 1), true));
      if (p === '/sim/drop') {
        for (const peer of [...this.peers.keys()]) peer.close();
        return done(true);
      }
      if (p === '/sim/down') {
        this.downUntil = Date.now() + (q('ms') || 5000);
        for (const peer of [...this.peers.keys()]) peer.close();
        return done(true);
      }
      return done(false);
    }

    if (req.method === 'GET') {
      if (p === '/api/v1/product') return json({ name: 'Arena', major: 7, minor: 22, micro: 1, revision: 0 });
      if (p === '/api/v1/composition') return json(this.composition());
      const t = /^\/api\/v1\/composition\/layers\/(\d+)\/clips\/(\d+)\/thumbnail$/.exec(p);
      if (t) {
        const c = this.current.clips[Number(t[1]) - 1]?.[Number(t[2]) - 1];
        res.writeHead(200, { 'content-type': 'image/png' });
        return void res.end(c ? thumbnail(c.hue, c.id) : thumbnail(0, 0, 16, 9));
      }
      return json({ error: 'not found' }, 404);
    }

    if (req.method === 'POST') {
      this.writes.push({ how: 'POST', path: p });
      let m = /^\/api\/v1\/composition\/columns\/(\d+)\/connect$/.exec(p);
      if (m) return done(this.triggerColumn(Number(m[1]) - 1));
      m = /^\/api\/v1\/composition\/layers\/(\d+)\/clips\/(\d+)\/connect$/.exec(p);
      if (m) return done(this.triggerClip(Number(m[1]) - 1, Number(m[2]) - 1));
      m = /^\/api\/v1\/composition\/layers\/(\d+)\/clear$/.exec(p);
      if (m) return done(this.clear(Number(m[1]) - 1));
      return done(false);
    }
    json({ error: 'method' }, 405);
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    this.server = http.createServer((req, res) => this.http(req, res));
    this.server.on('upgrade', (req, socket) => {
      if (Date.now() < this.downUntil || new URL(req.url ?? '/', 'http://sim').pathname !== '/api/v1') return void socket.destroy();
      const peer = accept(req, socket);
      if (!peer) return;
      this.peers.set(peer, new Set());
      peer.onText = (t) => this.onWs(peer, t);
      peer.onClose = () => this.peers.delete(peer);
      peer.send(JSON.stringify(this.composition())); // as Resolume does on connect
    });
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    this.tick = setInterval(() => this.advance(), this.tickMs);
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    for (const peer of [...this.peers.keys()]) peer.close();
    this.peers.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server?.closeAllConnections?.();
    this.server = null;
  }

  /** Subscriptions the module holds right now, across its sockets. */
  get subscriptions(): number {
    let n = 0;
    for (const s of this.peers.values()) n += s.size;
    return n;
  }
}
