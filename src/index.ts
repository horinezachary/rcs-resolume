// Resolume Arena: trigger columns of a Resolume composition from the Stream Deck, and see every clip with its
// thumbnail, what is playing on each layer and how long it has left.
//
// Resolume is the source of truth. Everything read from it is kept only in memory: state holds which computer
// the panel shows and the column page; config holds the computer list, Allow controls and when time left
// turns amber. Starting, restoring a save, resuming after a power cut and reconnecting only read (and
// subscribe, which only asks Resolume to report values). A command goes out only on an operator's action,
// and only with Allow controls on.
//
// Resolume's web server has no login, so the module keeps no secrets.
//
// Stream Deck:
//   keys 1-10  columns of the selected deck, red while connected (key 10 pages when there are more than 10).
//              One press triggers the column (Zac's decision: no arming for column triggers).
//   key 11     deck: press to select Resolume's next deck (one press; changes what the columns hold, not
//              what is on the output)
//   key 12     previous column, key 13 next column (the column before or after the one playing; one press)
//   key 14     CLEAR ALL: arms on the first press, clears every layer on a second press within 3 s
//   key 15     time left on the longest playing clip; press for Now playing
//
// On a larger deck (controller 0.21.0+) columns fill every row but the bottom one, and the bottom row keeps
// DECK, PREV and NEXT first and CLEAR ALL and the time last, with more columns in between.

import { randomBytes } from 'node:crypto';
import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { Arena, CommandError, DEFAULT_PORT, type ArenaEntry, type ArenaView, type Command } from './resolume/client.js';
import { clock, currentColumn, liveByColumn, playing, timeLeft, type ClipState, type CompositionView } from './resolume/model.js';

export interface State {
  /** Id of the Resolume computer the panel and keys work on. */
  pc: string;
  /** Column page on the keys. */
  page: number;
}

export interface Config {
  computers: ArenaEntry[];
  /** Lets the operator send commands. Off: the module only reads. */
  allowControls: boolean;
  /** Time left turns amber below this many seconds. 0: never. */
  warnSeconds: number;
}

type C = Ctx<State, Config>;
export type View = 'clips' | 'playing' | 'layers' | 'setup';
const VIEWS: View[] = ['clips', 'playing', 'layers', 'setup'];

export const MAX_COMPUTERS = 2;
/** CLEAR ALL, a clip, a layer's Clear, Bypass or Solo fire on a second press within this time. */
export const CONFIRM_MS = 3000;
/** Times (positions) go to the screens at most this often. */
const TIMES_MS = () => Number(process.env.RCS_RESOLUME_TIMES_MS) || 250;
/** UI messages are capped at 64 KB; a thumbnail larger than this goes in parts. */
const THUMB_PART = 40_000;
const SNAPSHOT_MAX = 60_000;

const LIVE_BG = '#8A1C1C';
const PART_BG = '#4A2020';
const ARMED = '#3A2A0E';
const WARN_BG = '#7A5200';
const ON = '#FFFFFF';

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
  /** Column keys in order; the last one pages when there are more columns than keys. */
  columns: number[];
  deck: number;
  prev: number;
  next: number;
  clear: number;
  time: number;
}

/** Where everything goes on a deck of this size. On 5 × 3: columns 0-9, then 10-14 as in the header. */
export function layout(g: Grid): Layout {
  const keys = g.columns * g.rows;
  const bottom = (g.rows - 1) * g.columns;
  const columns = Array.from({ length: bottom }, (_, i) => i);
  for (let k = bottom + 3; k < keys - 2; k++) columns.push(k);
  return { keys, columns, deck: bottom, prev: bottom + 1, next: bottom + 2, clear: keys - 2, time: keys - 1 };
}
export const KEY = layout({ columns: 5, rows: 3 });

interface Armed {
  /** The key that armed it, or -1 for a tap on a screen. */
  key: number;
  pc: string;
  cmd: Command;
  what: string;
  timer: NodeJS.Timeout;
}

interface Runtime {
  arenas: Map<string, Arena>;
  view: View;
  armed: Armed | null;
  drawTimer: NodeJS.Timeout | null;
  timesTimer: NodeJS.Timeout;
  lastTicks: number;
  /** What each key shows now, so a time tick redraws only the keys that changed. */
  faces: Map<number, string>;
  clients: Set<string>;
}
let rt: Runtime | null = null;

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]+\]?$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && a !== '' && ADDRESS_RE.test(a);

function cleanEntry(e: any): ArenaEntry | null {
  if (!e || typeof e.id !== 'string' || !validAddress(e.host)) return null;
  const port = Number.isInteger(e.port) && e.port >= 0 && e.port <= 65535 ? e.port : 0;
  return { id: e.id, host: e.host, port, label: typeof e.label === 'string' ? e.label.slice(0, 40) : '' };
}

export function cfg(ctx: C): Config {
  const c = (ctx.config ?? {}) as Partial<Config>;
  const w = Number(c.warnSeconds);
  return {
    computers: Array.isArray(c.computers) ? c.computers.map(cleanEntry).filter((e): e is ArenaEntry => !!e).slice(0, MAX_COMPUTERS) : [],
    allowControls: c.allowControls ?? false,
    warnSeconds: Number.isInteger(w) && w >= 0 && w <= 600 ? w : 10
  };
}

const quiet = (p: Promise<unknown>): void => void p.catch(() => {});
const short = (s: string | undefined, n: number): string => [...(s ?? '')].slice(0, n).join('');
const views = (): ArenaView[] => (rt ? [...rt.arenas.values()].map((a) => a.view) : []);

function currentArena(ctx: C): Arena | undefined {
  if (!rt) return undefined;
  return rt.arenas.get(ctx.state.value.pc) ?? rt.arenas.values().next().value;
}

// ---- what the screens get ----------------------------------------------------------------------

const STATE_CODE: Record<ClipState, number> = { empty: 0, off: 1, live: 2, preview: 3, 'live-preview': 4 };

/** The composition in a compact form: a clip is [id, name, state, length ms, position ms, thumbnail version]. */
function compact(c: CompositionView, nameMax: number, columnMax: number) {
  return {
    name: c.name,
    master: c.master,
    tempo: c.tempo,
    decks: c.decks.map((d) => ({ index: d.index, name: short(d.name, nameMax), selected: d.selected })),
    columns: c.columns.slice(0, columnMax).map((x) => ({ index: x.index, name: short(x.name, nameMax), connected: x.connected })),
    columnCount: c.columns.length,
    layers: c.layers.map((l) => ({
      index: l.index,
      name: short(l.name, nameMax),
      master: l.master,
      opacity: l.opacity,
      bypassed: l.bypassed,
      solo: l.solo,
      clips: l.clips.slice(0, columnMax).map((x) => (x.state === 'empty' ? 0 : [x.id, short(x.name, nameMax), STATE_CODE[x.state], Math.round(x.durationMs), Math.round(x.positionMs), x.thumb]))
    }))
  };
}

/** Fits the composition under the UI message limit: shorter names first, then fewer columns. */
function fitComposition(c: CompositionView | null) {
  if (!c) return null;
  let names = 60;
  let cols = c.columns.length;
  for (;;) {
    const out = compact(c, names, cols);
    if (JSON.stringify(out).length < SNAPSHOT_MAX - 4000 || cols <= 1) return out;
    if (names > 16) names = 16;
    else cols = Math.max(1, Math.floor(cols * 0.8));
  }
}

function columnPaging(n: number, slots: number): { perPage: number; pages: number } {
  const perPage = n > slots ? slots - 1 : slots;
  return { perPage, pages: Math.max(1, Math.ceil(n / perPage)) };
}

function page(ctx: C): number {
  const n = currentArena(ctx)?.view.composition?.columns.length ?? 0;
  const { pages } = columnPaging(n, layout(grid(ctx)).columns.length);
  return Math.min(Math.max(0, Math.floor(Number(ctx.state.value.page) || 0)), pages - 1);
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const a = currentArena(ctx);
  const v = a?.view;
  const L = layout(grid(ctx));
  const { perPage, pages } = columnPaging(v?.composition?.columns.length ?? 0, L.columns.length);
  return {
    type: 'snapshot',
    view: rt?.view ?? 'clips',
    allowControls: c.allowControls,
    warnSeconds: c.warnSeconds,
    entries: c.computers,
    computers: views().map((x) => ({ id: x.id, name: x.name, host: x.host, port: x.port, product: x.product, reachable: x.reachable, read: x.read, lastError: x.lastError })),
    current: v?.id ?? '',
    reachable: v?.reachable ?? false,
    comp: fitComposition(v?.composition ?? null),
    keyPage: page(ctx),
    keyPages: pages,
    perPage,
    armed: rt?.armed ? { key: rt.armed.key, what: rt.armed.what, cmd: rt.armed.cmd } : null
  };
}

/** Clip positions of the current computer: [layer, column, position ms, length ms] for the playing clips. */
function times(ctx: C) {
  const a = currentArena(ctx);
  const c = a?.view.composition;
  return { type: 'times', pc: a?.view.id ?? '', t: c ? playing(c).map(({ clip }) => [clip.layer, clip.column, Math.round(clip.positionMs), Math.round(clip.durationMs)]) : [] };
}

// ---- keys --------------------------------------------------------------------------------------

/** The column number (1-based) on a key, or 0. */
function columnOnKey(ctx: C, index: number): number {
  const n = currentArena(ctx)?.view.composition?.columns.length ?? 0;
  const L = layout(grid(ctx));
  const { perPage } = columnPaging(n, L.columns.length);
  const slot = L.columns.indexOf(index);
  if (slot < 0 || slot >= perPage) return 0;
  const col = page(ctx) * perPage + slot + 1;
  return col <= n ? col : 0;
}

const hasClips = (c: CompositionView, col: number): boolean => c.layers.some((l) => l.clips[col - 1] && l.clips[col - 1]!.state !== 'empty');

/** The column PREV or NEXT would trigger: the nearest one with clips before or after the one playing. */
export function stepColumn(c: CompositionView, dir: 1 | -1): number {
  const cur = currentColumn(c);
  if (dir === 1) {
    for (let i = cur + 1; i <= c.columns.length; i++) if (hasClips(c, i)) return i;
  } else if (cur > 0) {
    for (let i = cur - 1; i >= 1; i--) if (hasClips(c, i)) return i;
  }
  return 0;
}

/** The playing clip with the most time left. */
function longest(c: CompositionView) {
  let best: ReturnType<typeof playing>[number] | null = null;
  for (const p of playing(c)) if (p.clip.durationMs > 0 && (!best || timeLeft(p.clip) > timeLeft(best.clip))) best = p;
  return best;
}

function keyFaces(ctx: C): KeySetParams[] {
  const c = cfg(ctx);
  const a = currentArena(ctx);
  const v = a?.view;
  const comp = v?.composition;
  const faces: KeySetParams[] = [];
  const blank = (index: number): KeySetParams => ({ index });
  const offline = !v?.reachable;
  const L = layout(grid(ctx));
  const n = comp?.columns.length ?? 0;
  const { perPage, pages } = columnPaging(n, L.columns.length);
  const pg = page(ctx);
  const live = comp ? liveByColumn(comp) : new Map<number, number>();

  for (const [i, k] of L.columns.entries()) {
    if (i === L.columns.length - 1 && pages > 1) {
      faces.push({ index: k, label: 'MORE ▶', sublabel: `${pg + 1} of ${pages}` });
      continue;
    }
    const col = comp?.columns[pg * perPage + i];
    if (!comp || !col) {
      faces.push(blank(k));
      continue;
    }
    // A column still called "Column 3" needs no second line saying so.
    const f: KeySetParams = { index: k, label: short(col.name.toUpperCase(), 10), sublabel: /^column\s*\d+$/i.test(col.name) ? '' : `COLUMN ${col.index}` };
    const playingHere = live.get(col.index) ?? 0;
    if (offline) f.sublabel = 'offline';
    else if (!hasClips(comp, col.index)) Object.assign(f, { sublabel: 'empty', color: '#7A7F87' });
    else if (col.connected) Object.assign(f, { sublabel: 'LIVE', background: LIVE_BG, color: ON });
    else if (playingHere) Object.assign(f, { sublabel: `${playingHere} LIVE`, background: PART_BG, color: ON });
    faces.push(f);
  }

  const decks = comp?.decks ?? [];
  const di = decks.findIndex((d) => d.selected);
  faces.push(decks.length > 1 ? { index: L.deck, label: short((decks[di]?.name ?? 'DECK').toUpperCase(), 10), sublabel: offline ? 'offline' : `DECK ${di + 1}/${decks.length} ▶` } : blank(L.deck));

  for (const [k, dir, label] of [[L.prev, -1, '◀ PREV'], [L.next, 1, 'NEXT ▶']] as const) {
    if (!comp) {
      faces.push(blank(k));
      continue;
    }
    const to = stepColumn(comp, dir);
    faces.push({ index: k, label, sublabel: offline ? 'offline' : to ? short(comp.columns[to - 1]!.name.toUpperCase(), 12) : '–' });
  }

  const armedClear = rt?.armed && rt.armed.pc === v?.id && rt.armed.cmd.action === 'clear-all';
  if (!comp) faces.push(blank(L.clear));
  else if (!c.allowControls) faces.push({ index: L.clear, label: 'VIEW ONLY', sublabel: 'see Setup' });
  else if (armedClear) faces.push({ index: L.clear, label: 'CLEAR ALL', sublabel: 'PRESS AGAIN', background: ARMED, color: '#FFE2B0' });
  else faces.push({ index: L.clear, label: 'CLEAR ALL', sublabel: offline ? 'offline' : '', ...(offline ? {} : { background: '#2A2F38', color: ON }) });

  const top = comp ? longest(comp) : null;
  if (!comp) faces.push(blank(L.time));
  else if (offline) faces.push({ index: L.time, label: '–', sublabel: 'offline' });
  else if (!top) faces.push({ index: L.time, label: '–', sublabel: playing(comp).length ? 'NO LENGTH' : 'NOTHING ON' });
  else {
    const left = timeLeft(top.clip);
    const warn = c.warnSeconds > 0 && left <= c.warnSeconds * 1000;
    faces.push({ index: L.time, label: clock(left), sublabel: short(top.clip.name.toUpperCase(), 12), ...(warn ? { background: WARN_BG, color: ON } : {}) });
  }
  return faces;
}

/** Sends the keys that changed (all of them when `all`). */
async function drawKeys(ctx: C, all = false): Promise<void> {
  if (!rt) return;
  if (all) rt.faces.clear();
  const changed = keyFaces(ctx).filter((f) => {
    const s = JSON.stringify(f);
    if (rt!.faces.get(f.index) === s) return false;
    rt!.faces.set(f.index, s);
    return true;
  });
  if (changed.length) await ctx.keys.setMany(changed);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  const snap = snapshot(ctx);
  if (!clientId) {
    if (rt?.drawTimer) clearTimeout(rt.drawTimer);
    if (rt) rt.drawTimer = null;
    await drawKeys(ctx);
  }
  await ctx.ui.send(snap, clientId);
  await ctx.ui.send(times(ctx), clientId);
}

function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  rt.drawTimer = setTimeout(() => {
    if (!rt) return;
    rt.drawTimer = null;
    quiet(reportStatus(ctx));
    quiet(draw(ctx));
  }, 60);
}

/** Positions tick many times a second: the screens get them a few times a second, the time key once a second. */
function tickTimes(ctx: C): void {
  if (!rt) return;
  const a = currentArena(ctx);
  if (!a || a.ticks === rt.lastTicks) return;
  rt.lastTicks = a.ticks;
  quiet(drawKeys(ctx));
  if (rt.clients.size) quiet(ctx.ui.send(times(ctx)));
}

async function reportStatus(ctx: C): Promise<void> {
  const list = views();
  if (!list.length) return ctx.status('disconnected', 'Add a Resolume computer in Setup');
  const up = list.filter((s) => s.reachable).length;
  if (up === list.length) return ctx.status('connected', list.length === 1 ? '' : `${up} computers`);
  return ctx.status(up ? 'connecting' : 'disconnected', list.length === 1 ? list[0]!.lastError || 'Connecting' : `${up} of ${list.length} answering`);
}

// ---- the module's own state and config: no commands ----------------------------------------------

async function setView(ctx: C, v: unknown): Promise<void> {
  if (!rt || !VIEWS.includes(v as View)) return;
  rt.view = v as View;
  quiet(ctx.strip.select(rt.view));
  await draw(ctx);
}

async function selectComputer(ctx: C, id: unknown): Promise<void> {
  if (!rt || typeof id !== 'string' || !rt.arenas.has(id)) return;
  if (id !== ctx.state.value.pc) {
    disarm();
    await ctx.state.patch({ pc: id, page: 0 });
  }
  await draw(ctx);
}

async function setPage(ctx: C, p: unknown): Promise<void> {
  disarm();
  await ctx.state.patch({ page: Math.max(0, Math.floor(Number(p) || 0)) });
  await ctx.state.patch({ page: page(ctx) });
  await draw(ctx);
}

function newArena(ctx: C, e: ArenaEntry): Arena {
  const a = new Arena(e);
  a.on('change', () => {
    if (rt?.arenas.get(e.id) !== a) return;
    // A column that went away may leave an armed command pointing at nothing.
    soon(ctx);
  });
  return a;
}

/** Brings the running connections in line with the config. Reads only. */
function sync(ctx: C): void {
  if (!rt) return;
  const next = new Map<string, Arena>();
  for (const e of cfg(ctx).computers) {
    const old = rt.arenas.get(e.id);
    if (old && old.entry.host === e.host && old.entry.port === e.port && old.entry.label === e.label) next.set(e.id, old);
    else {
      old?.stop();
      const a = newArena(ctx, e);
      next.set(e.id, a);
      a.start();
    }
  }
  for (const [id, a] of rt.arenas) if (!next.has(id)) a.stop();
  rt.arenas = next;
  quiet(reportStatus(ctx));
}

async function addComputer(ctx: C, m: any): Promise<void> {
  const host = typeof m.host === 'string' ? m.host.trim() : '';
  if (!validAddress(host)) return ctx.notify('That is not an IP address or host name', 'warning');
  const port = m.port === undefined || m.port === '' || m.port === null ? 0 : Number(m.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return ctx.notify(`Port must be 1 to 65535, or empty for ${DEFAULT_PORT}`, 'warning');
  const c = cfg(ctx);
  if (c.computers.some((s) => s.host === host && (s.port || DEFAULT_PORT) === (port || DEFAULT_PORT))) return ctx.notify(`${host} is already in the list`);
  if (c.computers.length >= MAX_COMPUTERS) return ctx.notify(`Up to ${MAX_COMPUTERS} Resolume computers`, 'warning');
  const id = randomBytes(4).toString('hex');
  const label = typeof m.label === 'string' ? m.label.trim().slice(0, 40) : '';
  await ctx.setConfig({ ...c, computers: [...c.computers, { id, host, port, label }] });
  await ctx.log('info', `Added Resolume ${host}${port ? `:${port}` : ''}`);
  sync(ctx);
  if (!rt?.arenas.has(ctx.state.value.pc)) await ctx.state.patch({ pc: id, page: 0 });
  await draw(ctx);
}

async function editComputer(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const e = c.computers.find((s) => s.id === m.id);
  if (!e || typeof m.label !== 'string') return;
  await ctx.setConfig({ ...c, computers: c.computers.map((s) => (s.id === e.id ? { ...s, label: m.label.trim().slice(0, 40) } : s)) });
  sync(ctx);
  await draw(ctx);
}

async function removeComputer(ctx: C, id: unknown): Promise<void> {
  const c = cfg(ctx);
  const e = c.computers.find((s) => s.id === id);
  if (!e) return;
  await ctx.setConfig({ ...c, computers: c.computers.filter((s) => s.id !== e.id) });
  if (rt?.armed?.pc === e.id) disarm();
  await ctx.log('info', `Removed Resolume ${e.host}`);
  sync(ctx);
  if (ctx.state.value.pc === e.id) await ctx.state.patch({ pc: cfg(ctx).computers[0]?.id ?? '', page: 0 });
  await draw(ctx);
}

async function setAllow(ctx: C, on: unknown): Promise<void> {
  await ctx.setConfig({ ...cfg(ctx), allowControls: !!on });
  if (!on) disarm();
  await ctx.log('info', on ? 'Controls allowed' : 'Controls turned off: the module only reads');
  await draw(ctx);
}

async function setWarn(ctx: C, s: unknown): Promise<void> {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 600) return ctx.notify('Warn at 0 to 600 seconds left (0: never)', 'warning');
  await ctx.setConfig({ ...cfg(ctx), warnSeconds: n });
  rt?.faces.clear();
  await draw(ctx);
}

/** A screen asks for the thumbnails of the clips it shows. Fetching one is a read (a GET). */
async function sendThumbs(ctx: C, clientId: string, m: any): Promise<void> {
  const a = rt && typeof m.pc === 'string' ? rt.arenas.get(m.pc) : undefined;
  const c = a?.view.composition;
  if (!a || !c || !Array.isArray(m.clips)) return;
  const wanted = m.clips.filter((x: unknown) => Array.isArray(x) && Number.isInteger(x[0]) && Number.isInteger(x[1])).slice(0, 96) as [number, number][];
  // Two at a time, so a full grid doesn't queue dozens of requests on Resolume at once.
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < wanted.length) {
      const [layer, column] = wanted[next++]!;
      const clip = c.layers[layer - 1]?.clips[column - 1];
      if (!clip || clip.state === 'empty') continue;
      const data = await a.thumbnail(layer, column);
      if (!data || !rt) continue;
      const parts = Math.ceil(data.length / THUMB_PART);
      for (let i = 0; i < parts; i++) {
        await ctx.ui.send({ type: 'thumb', pc: a.view.id, id: clip.id, v: clip.thumb, part: i, parts, data: data.slice(i * THUMB_PART, (i + 1) * THUMB_PART) }, clientId);
      }
    }
  };
  await Promise.all([worker(), worker()]);
}

// ---- operator actions: the only things that change Resolume ---------------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

function describe(cmd: Command, c: CompositionView): string {
  switch (cmd.action) {
    case 'column':
      return `Trigger ${c.columns[cmd.column - 1]?.name ?? 'column'}`;
    case 'clip': {
      const clip = c.layers[cmd.layer - 1]?.clips[cmd.column - 1];
      return `Trigger ${clip?.name || 'clip'} on ${c.layers[cmd.layer - 1]?.name ?? 'the layer'}`;
    }
    case 'clear-layer':
      return `Clear ${c.layers[cmd.layer - 1]?.name ?? 'the layer'}`;
    case 'clear-all':
      return 'Clear every layer';
    case 'deck':
      return `Select ${c.decks[cmd.deck - 1]?.name ?? 'the deck'}`;
    case 'bypass':
    case 'solo':
      return `${cmd.on ? 'Turn on' : 'Turn off'} ${cmd.action} on ${c.layers[cmd.layer - 1]?.name ?? 'the layer'}`;
  }
}

const NOT_ALLOWED = 'This module only reads. Turn on Allow controls in Setup to send commands.';

async function send(ctx: C, id: string, cmd: Command, who: string): Promise<boolean> {
  if (!rt) return false;
  const a = rt.arenas.get(id);
  if (!a) return false;
  if (!cfg(ctx).allowControls) {
    await ctx.notify(NOT_ALLOWED, 'warning');
    return false;
  }
  try {
    const done = await a.send(cmd);
    await ctx.log('info', `${a.view.name}: ${done} (${who})`);
    if (cmd.action === 'clear-all') await ctx.notify(`${a.view.name}: ${done}`);
    return true;
  } catch (e) {
    await ctx.notify(e instanceof CommandError ? e.message : `Not sent: ${(e as Error).message}`, 'error');
    return false;
  } finally {
    await draw(ctx);
  }
}

/** A command that asks first: arms on the first press, sends on a second press within CONFIRM_MS. */
async function pressArmed(ctx: C, key: number, cmd: Command, who: string): Promise<void> {
  if (!rt) return;
  const a = currentArena(ctx);
  const c = a?.view.composition;
  if (!a?.view.reachable || !c) return;
  if (!cfg(ctx).allowControls) {
    disarm();
    await ctx.notify(NOT_ALLOWED, 'warning');
    return;
  }
  const armed = rt.armed;
  if (armed && armed.pc === a.view.id && JSON.stringify(armed.cmd) === JSON.stringify(cmd)) {
    disarm();
    await send(ctx, a.view.id, cmd, who);
    return;
  }
  disarm();
  const r = rt;
  const timer = setTimeout(() => {
    if (rt !== r || r.armed?.timer !== timer) return;
    r.armed = null;
    quiet(draw(ctx));
  }, CONFIRM_MS);
  r.armed = { key, pc: a.view.id, cmd, what: describe(cmd, c), timer };
  await draw(ctx); // the key and the screen say "press again"; nothing is sent yet
}

/** A command that acts on one press (column triggers, PREV and NEXT, the deck). */
async function pressNow(ctx: C, cmd: Command, who: string): Promise<void> {
  const a = currentArena(ctx);
  if (!a?.view.reachable) return;
  disarm();
  await send(ctx, a.view.id, cmd, who);
}

function commandOf(m: any): Command | null {
  const int = (x: unknown) => Number.isInteger(x) && (x as number) > 0;
  switch (m?.action) {
    case 'column':
      return int(m.column) ? { action: 'column', column: m.column } : null;
    case 'clip':
      return int(m.layer) && int(m.column) ? { action: 'clip', layer: m.layer, column: m.column } : null;
    case 'clear-layer':
      return int(m.layer) ? { action: 'clear-layer', layer: m.layer } : null;
    case 'clear-all':
      return { action: 'clear-all' };
    case 'deck':
      return int(m.deck) ? { action: 'deck', deck: m.deck } : null;
    case 'bypass':
    case 'solo':
      return int(m.layer) && typeof m.on === 'boolean' ? { action: m.action, layer: m.layer, on: m.on } : null;
  }
  return null;
}

/** Column triggers, PREV/NEXT and the deck act on one press; everything else asks first. */
const oneShot = (cmd: Command): boolean => cmd.action === 'column' || cmd.action === 'deck';

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more columns per page. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: an armed key may have moved and the pages changed.
  async deck(ctx) {
    if (!rt) return;
    disarm();
    await ctx.state.patch({ page: 0 });
    await ctx.keys.clear();
    await drawKeys(ctx, true);
    await draw(ctx);
  },

  async keysOwned(ctx, owned) {
    if (owned) await drawKeys(ctx, true);
  },

  async start(ctx) {
    if (rt) {
      for (const a of rt.arenas.values()) a.stop();
      clearInterval(rt.timesTimer);
    }
    rt = { arenas: new Map(), view: 'clips', armed: null, drawTimer: null, timesTimer: setInterval(() => tickTimes(ctx), TIMES_MS()), lastTicks: -1, faces: new Map(), clients: new Set() };
    await ctx.state.init({ pc: '', page: 0 });
    await ctx.strip.set([
      { id: 'clips', label: 'Clips', icon: 'assets/clips.svg' },
      { id: 'playing', label: 'Playing', icon: 'assets/playing.svg' },
      { id: 'layers', label: 'Layers', icon: 'assets/layers.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    sync(ctx); // reads only: nothing is sent on start, whatever the reason
    const first = cfg(ctx).computers[0];
    if (!rt.arenas.has(ctx.state.value.pc) && first) await ctx.state.patch({ pc: first.id });
    await reportStatus(ctx);
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    clearInterval(rt.timesTimer);
    disarm();
    for (const a of rt.arenas.values()) a.stop();
    rt = null;
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const a = currentArena(ctx);
    const comp = a?.view.composition;
    if (L.columns.includes(index)) {
      const n = comp?.columns.length ?? 0;
      const { pages } = columnPaging(n, L.columns.length);
      if (index === L.columns.at(-1) && pages > 1) return setPage(ctx, (page(ctx) + 1) % pages);
      const col = columnOnKey(ctx, index);
      if (col && comp && hasClips(comp, col)) await pressNow(ctx, { action: 'column', column: col }, 'the panel keys');
      return;
    }
    if (index === L.time) return setView(ctx, 'playing');
    if (!comp) return;
    if (index === L.deck) {
      if (comp.decks.length < 2) return;
      const i = comp.decks.findIndex((d) => d.selected);
      return pressNow(ctx, { action: 'deck', deck: ((i + 1) % comp.decks.length) + 1 }, 'the panel keys');
    }
    if (index === L.prev || index === L.next) {
      const to = stepColumn(comp, index === L.next ? 1 : -1);
      if (to) await pressNow(ctx, { action: 'column', column: to }, 'the panel keys');
      return;
    }
    if (index === L.clear) return pressArmed(ctx, index, { action: 'clear-all' }, 'the panel keys');
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (!rt) return;
    if (action === 'connect') {
      rt.clients.add(clientId);
      await draw(ctx, clientId);
    }
    if (action === 'disconnect') rt.clients.delete(clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        rt.clients.add(clientId);
        return draw(ctx, clientId);
      case 'view':
        return setView(ctx, m.view);
      case 'select':
        return selectComputer(ctx, m.id);
      case 'page':
        return setPage(ctx, m.page);
      case 'thumbs':
        return sendThumbs(ctx, clientId, m);
      case 'press': {
        // A tap on the panel: column triggers and the deck at once, the rest on a second tap.
        const cmd = commandOf(m);
        if (!cmd) return;
        return oneShot(cmd) ? pressNow(ctx, cmd, 'the panel') : pressArmed(ctx, -1, cmd, 'the panel');
      }
      case 'disarm':
        disarm();
        return draw(ctx);
      case 'control': {
        // The web view, after its own confirmation dialog (or at once for a column trigger).
        const cmd = commandOf(m);
        const id = typeof m.id === 'string' ? m.id : currentArena(ctx)?.view.id;
        if (!cmd || !id) return;
        disarm();
        await send(ctx, id, cmd, 'the web view');
        return;
      }
      case 'add':
        return addComputer(ctx, m);
      case 'edit':
        return editComputer(ctx, m);
      case 'remove':
        return removeComputer(ctx, m.id);
      case 'allow':
        return setAllow(ctx, m.on);
      case 'warn':
        return setWarn(ctx, m.seconds);
      case 'reconnect':
        for (const a of rt.arenas.values()) a.reconnect();
        return;
    }
  }
});


