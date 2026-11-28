// What the module keeps of a Resolume composition, and how it is read from Resolume's JSON.
//
// Resolume's web server (Preferences › Webserver, port 8080) answers GET /api/v1/composition with the whole
// composition and pushes it again over the WebSocket at /api/v1 whenever its structure changes (a layer or
// column added, another deck selected). Single values change without a push unless a client subscribes to
// them, so the client subscribes to the handful each clip, column and layer needs (see client.ts) and applies
// each parameter_update here.
//
// Every parameter in the JSON is an object with an id and a value ({ id, valuetype, value, min?, max? }). The
// clip and column "connected" values are text: Empty, Disconnected, Previewing, Connected or "Connected &
// previewing". A clip's transport.position counts milliseconds, with max the clip's length. Only the clips of
// the selected deck are in the composition. A "#" in a name stands for the item's number, as Resolume shows it.
//
// These shapes come from the Resolume REST API and bitfocus/companion-module-resolume-arena. They have only
// been tried against the simulator here (src/sim/arena.ts); anything missing reads as empty or unknown.

export type ClipState = 'empty' | 'off' | 'live' | 'preview' | 'live-preview';

export interface ClipView {
  id: number;
  /** 1-based, as in Resolume's paths. */
  layer: number;
  column: number;
  name: string;
  state: ClipState;
  /** Length, ms. 0 when Resolume gives none (a generator, an empty slot). */
  durationMs: number;
  positionMs: number;
  /** Changes when Resolume redraws the thumbnail; '' while the clip has Resolume's default one. */
  thumb: string;
}

export interface LayerView {
  id: number;
  index: number;
  name: string;
  /** 0 to 1, or null when not reported. */
  master: number | null;
  opacity: number | null;
  bypassed: boolean;
  solo: boolean;
  /** One per column; empty slots are state 'empty'. */
  clips: ClipView[];
}

export interface ColumnView {
  id: number;
  index: number;
  name: string;
  connected: boolean;
}

export interface DeckView {
  id: number;
  index: number;
  name: string;
  selected: boolean;
}

export interface CompositionView {
  name: string;
  master: number | null;
  tempo: number | null;
  decks: DeckView[];
  columns: ColumnView[];
  layers: LayerView[];
}

/** Where a pushed parameter lands in the view. */
export type ParamRef =
  | { kind: 'clip-state' | 'clip-position' | 'clip-name'; layer: number; column: number }
  | { kind: 'column-state' | 'column-name'; column: number }
  | { kind: 'layer-bypassed' | 'layer-solo' | 'layer-master' | 'layer-opacity' | 'layer-name'; layer: number }
  | { kind: 'deck-selected' | 'deck-name'; deck: number }
  | { kind: 'master' | 'tempo' };

export interface Subscription {
  /** Subscribe by id where the JSON gives one: Resolume's own advice, and what Companion does for positions. */
  parameter: string;
  ref: ParamRef;
}

export interface Parsed {
  view: CompositionView;
  /** Parameter id → where it goes. */
  byId: Map<number, ParamRef>;
  /** Canonical path → where it goes, for updates that come without an id. */
  byPath: Map<string, ParamRef>;
  /** What to subscribe to: every clip's and column's connected state and name, layer switches, master, tempo. */
  subscriptions: Subscription[];
}

/** At most this many clips are followed one by one; past it the grid is still read on every structure push. */
export const MAX_CLIP_SUBSCRIPTIONS = 2048;

const obj = (x: unknown): Record<string, any> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, any>) : null);
const arr = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const idOf = (p: unknown): number | null => num(obj(p)?.id);
const valueOf = (p: unknown): unknown => obj(p)?.value;
const text = (p: unknown): string => {
  const v = valueOf(p);
  return typeof v === 'string' ? v : '';
};
const bool = (p: unknown): boolean => valueOf(p) === true;

/** Resolume shows "#" in a name as the item's number ("Column #" → "Column 3"). */
export function displayName(name: string, n: number, fallback: string): string {
  const s = name.trim();
  return (s || fallback).replace(/#/g, String(n)).slice(0, 80);
}

export function clipState(v: unknown): ClipState {
  if (typeof v !== 'string') return 'empty';
  const s = v.toLowerCase();
  if (s === 'empty' || s === '') return 'empty';
  if (s.includes('connected') && !s.includes('disconnected')) return s.includes('preview') ? 'live-preview' : 'live';
  if (s.includes('preview')) return 'preview';
  return 'off';
}

const liveState = (s: ClipState): boolean => s === 'live' || s === 'live-preview';
export const isLive = (c: ClipView): boolean => liveState(c.state);

/** Reads a composition. Anything it doesn't recognise is left out rather than guessed. */
export function parseComposition(raw: unknown): Parsed {
  const c = obj(raw) ?? {};
  const byId = new Map<number, ParamRef>();
  const byPath = new Map<string, ParamRef>();
  const subscriptions: Subscription[] = [];
  const follow = (param: unknown, path: string, ref: ParamRef, subscribe = true): void => {
    byPath.set(path, ref);
    const id = idOf(param);
    if (id !== null) byId.set(id, ref);
    if (subscribe) subscriptions.push({ parameter: id !== null ? `/parameter/by-id/${id}` : path, ref });
  };

  const columns: ColumnView[] = arr(c.columns).map((col, i) => {
    const n = i + 1;
    follow(col?.connected, `/composition/columns/${n}/connect`, { kind: 'column-state', column: n });
    follow(col?.name, `/composition/columns/${n}/name`, { kind: 'column-name', column: n });
    return { id: num(col?.id) ?? -n, index: n, name: displayName(text(col?.name), n, 'Column #'), connected: liveState(clipState(valueOf(col?.connected))) };
  });

  let followedClips = 0;
  const layers: LayerView[] = arr(c.layers).map((l, i) => {
    const n = i + 1;
    follow(l?.bypassed, `/composition/layers/${n}/bypassed`, { kind: 'layer-bypassed', layer: n });
    follow(l?.solo, `/composition/layers/${n}/solo`, { kind: 'layer-solo', layer: n });
    follow(l?.master, `/composition/layers/${n}/master`, { kind: 'layer-master', layer: n });
    follow(l?.video?.opacity, `/composition/layers/${n}/video/opacity`, { kind: 'layer-opacity', layer: n });
    follow(l?.name, `/composition/layers/${n}/name`, { kind: 'layer-name', layer: n });
    const clips: ClipView[] = arr(l?.clips).map((clip, j) => {
      const col = j + 1;
      const state = clipState(valueOf(clip?.connected));
      const pos = obj(clip?.transport?.position);
      // An empty slot has nothing to follow: loading a clip into it is a structure change, which Resolume pushes.
      const sub = state !== 'empty' && followedClips++ < MAX_CLIP_SUBSCRIPTIONS;
      follow(clip?.connected, `/composition/layers/${n}/clips/${col}/connect`, { kind: 'clip-state', layer: n, column: col }, sub);
      follow(clip?.name, `/composition/layers/${n}/clips/${col}/name`, { kind: 'clip-name', layer: n, column: col }, sub);
      // Positions change many times a second: only the playing clips' are subscribed (see positionSubscriptions).
      follow(pos, `/composition/layers/${n}/clips/${col}/transport/position`, { kind: 'clip-position', layer: n, column: col }, false);
      const t = obj(clip?.thumbnail);
      return {
        id: num(clip?.id) ?? -(n * 10000 + col),
        layer: n,
        column: col,
        name: state === 'empty' ? '' : text(clip?.name).slice(0, 80),
        state,
        durationMs: Math.max(0, num(pos?.max) ?? 0),
        positionMs: Math.max(0, num(pos?.value) ?? 0),
        thumb: t && t.is_default !== true ? String(t.last_update ?? t.size ?? '1') : ''
      };
    });
    return {
      id: num(l?.id) ?? -n,
      index: n,
      name: displayName(text(l?.name), n, 'Layer #'),
      master: num(valueOf(l?.master)),
      opacity: num(valueOf(l?.video?.opacity)),
      bypassed: bool(l?.bypassed),
      solo: bool(l?.solo),
      clips
    };
  });

  const decks: DeckView[] = arr(c.decks).map((d, i) => {
    const n = i + 1;
    // Companion reads this as both .../select and .../selected; either lands here.
    follow(d?.selected, `/composition/decks/${n}/select`, { kind: 'deck-selected', deck: n });
    byPath.set(`/composition/decks/${n}/selected`, { kind: 'deck-selected', deck: n });
    follow(d?.name, `/composition/decks/${n}/name`, { kind: 'deck-name', deck: n });
    return { id: num(d?.id) ?? -n, index: n, name: displayName(text(d?.name), n, 'Deck #'), selected: bool(d?.selected) };
  });

  follow(c.master, '/composition/master', { kind: 'master' });
  follow(c.tempocontroller?.tempo, '/composition/tempocontroller/tempo', { kind: 'tempo' });

  return {
    view: { name: text(c.name) || 'Composition', master: num(valueOf(c.master)), tempo: num(valueOf(c.tempocontroller?.tempo)), decks, columns, layers },
    byId,
    byPath,
    subscriptions
  };
}

/** The position parameters to follow: those of the clips playing now. */
export function positionSubscriptions(raw: unknown, view: CompositionView): string[] {
  const layers = arr(obj(raw)?.layers);
  const out: string[] = [];
  for (const l of view.layers) {
    for (const c of l.clips) {
      if (!isLive(c)) continue;
      const id = idOf(layers[l.index - 1]?.clips?.[c.column - 1]?.transport?.position);
      out.push(id !== null ? `/parameter/by-id/${id}` : `/composition/layers/${l.index}/clips/${c.column}/transport/position`);
    }
  }
  return out;
}

/**
 * Applies one pushed value. Returns true when the view changed in a way the grid or keys show (not a position
 * tick, which the caller counts separately).
 */
export function applyUpdate(view: CompositionView, ref: ParamRef, msg: { value?: unknown; max?: unknown }): boolean {
  const layer = 'layer' in ref ? view.layers[ref.layer - 1] : undefined;
  const clip = 'column' in ref && layer ? layer.clips[ref.column - 1] : undefined;
  switch (ref.kind) {
    case 'clip-state': {
      if (!clip) return false;
      const s = clipState(msg.value);
      if (s === clip.state) return false;
      clip.state = s;
      if (s === 'empty') clip.name = '';
      return true;
    }
    case 'clip-name':
      if (!clip || typeof msg.value !== 'string' || clip.state === 'empty' || clip.name === msg.value.slice(0, 80)) return false;
      clip.name = msg.value.slice(0, 80);
      return true;
    case 'clip-position':
      if (!clip) return false;
      if (num(msg.value) !== null) clip.positionMs = Math.max(0, msg.value as number);
      if (num(msg.max) !== null) clip.durationMs = Math.max(0, msg.max as number);
      return false;
    case 'column-state': {
      const col = view.columns[ref.column - 1];
      if (!col) return false;
      const on = liveState(clipState(msg.value));
      if (on === col.connected) return false;
      col.connected = on;
      return true;
    }
    case 'column-name': {
      const col = view.columns[ref.column - 1];
      if (!col || typeof msg.value !== 'string' || col.name === displayName(msg.value, col.index, 'Column #')) return false;
      col.name = displayName(msg.value, col.index, 'Column #');
      return true;
    }
    case 'layer-bypassed':
    case 'layer-solo':
      if (!layer || typeof msg.value !== 'boolean' || layer[ref.kind === 'layer-solo' ? 'solo' : 'bypassed'] === msg.value) return false;
      layer[ref.kind === 'layer-solo' ? 'solo' : 'bypassed'] = msg.value;
      return true;
    case 'layer-master':
    case 'layer-opacity':
      if (!layer || num(msg.value) === null || layer[ref.kind === 'layer-master' ? 'master' : 'opacity'] === msg.value) return false;
      layer[ref.kind === 'layer-master' ? 'master' : 'opacity'] = msg.value as number;
      return true;
    case 'layer-name':
      if (!layer || typeof msg.value !== 'string' || layer.name === displayName(msg.value, layer.index, 'Layer #')) return false;
      layer.name = displayName(msg.value, layer.index, 'Layer #');
      return true;
    case 'deck-selected': {
      const d = view.decks[ref.deck - 1];
      if (!d || typeof msg.value !== 'boolean' || d.selected === msg.value) return false;
      if (msg.value) for (const x of view.decks) x.selected = x === d;
      else d.selected = false;
      return true;
    }
    case 'deck-name': {
      const d = view.decks[ref.deck - 1];
      if (!d || typeof msg.value !== 'string' || d.name === displayName(msg.value, d.index, 'Deck #')) return false;
      d.name = displayName(msg.value, d.index, 'Deck #');
      return true;
    }
    case 'master':
    case 'tempo':
      if (num(msg.value) === null || view[ref.kind] === msg.value) return false;
      view[ref.kind] = msg.value as number;
      return true;
  }
}

/** The clip playing on each layer (the first live one, as Resolume plays one clip per layer). */
export function playing(view: CompositionView): { layer: LayerView; clip: ClipView }[] {
  const out: { layer: LayerView; clip: ClipView }[] = [];
  for (const layer of view.layers) {
    const clip = layer.clips.find(isLive);
    if (clip) out.push({ layer, clip });
  }
  return out;
}

/** Milliseconds to the end of the clip, at normal speed. */
export const timeLeft = (c: ClipView): number => Math.max(0, c.durationMs - c.positionMs);

/** Which columns have a playing clip, column number → how many layers play from it. */
export function liveByColumn(view: CompositionView): Map<number, number> {
  const m = new Map<number, number>();
  for (const { clip } of playing(view)) m.set(clip.column, (m.get(clip.column) ?? 0) + 1);
  return m;
}

/** The column Resolume shows as connected, else the one most layers play from. 0: none. */
export function currentColumn(view: CompositionView): number {
  const c = view.columns.find((x) => x.connected);
  if (c) return c.index;
  let best = 0;
  let count = 0;
  for (const [col, n] of liveByColumn(view)) if (n > count) [best, count] = [col, n];
  return best;
}

/** "1:05" or "12:00:03" for a time in ms, rounded up so 0:00 means the clip has ended. */
export function clock(ms: number): string {
  const t = Math.ceil(Math.max(0, ms) / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
