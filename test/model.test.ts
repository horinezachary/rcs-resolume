// Reading Resolume's composition JSON, applying pushed values, and the key layout.
import { describe, expect, it } from 'vitest';
import { layout, stepColumn } from '../src/index.js';
import { applyUpdate, clipState, clock, currentColumn, displayName, parseComposition, playing, positionSubscriptions, timeLeft } from '../src/resolume/model.js';
import { ArenaSimulator } from '../src/sim/arena.js';

describe('the composition', () => {
  const sim = new ArenaSimulator();
  const raw = sim.composition() as any;

  it('reads layers, columns, clips and decks, numbering "#" names as Resolume shows them', () => {
    const { view } = parseComposition(raw);
    expect(view.name).toBe('Main Show');
    expect(view.layers.map((l) => l.name)).toEqual(['Background', 'Content', 'Lower thirds', 'Layer 4']);
    expect(view.columns.map((c) => c.name).slice(0, 3)).toEqual(['Walk in', 'Opener', 'Column 3']);
    expect(view.decks.map((d) => [d.name, d.selected])).toEqual([['Show', true], ['Backup looks', false]]);
    expect(view.layers[3]!.clips[1]!.state).toBe('empty');
    expect(view.layers[0]!.clips[0]).toMatchObject({ layer: 1, column: 1, state: 'off' });
    expect(view.layers[0]!.clips[0]!.durationMs).toBeGreaterThan(0);
    expect(view.layers[2]!.opacity).toBe(0.8);
    expect(view.tempo).toBe(120);
  });

  it('follows parameters by id, and positions only for playing clips', () => {
    const p = parseComposition(raw);
    expect(p.subscriptions.every((s) => s.parameter.startsWith('/parameter/by-id/'))).toBe(true);
    expect(p.subscriptions.some((s) => s.ref.kind === 'clip-state' && s.ref.layer === 4 && s.ref.column === 2)).toBe(false); // empty slot
    expect(positionSubscriptions(raw, p.view)).toEqual([]);
    sim.triggerColumn(1);
    const raw2 = sim.composition() as any;
    const p2 = parseComposition(raw2);
    expect(positionSubscriptions(raw2, p2.view)).toHaveLength(3); // the logo layer has no clip in column 2
    expect(currentColumn(p2.view)).toBe(2);
  });

  it('applies pushed values, found by id or by path', () => {
    const { view, byId, byPath } = parseComposition(raw);
    const clip = raw.layers[0].clips[2];
    expect(applyUpdate(view, byId.get(clip.connected.id)!, { value: 'Connected' })).toBe(true);
    expect(view.layers[0]!.clips[2]!.state).toBe('live');
    expect(applyUpdate(view, byId.get(clip.connected.id)!, { value: 'Connected' })).toBe(false); // no change
    expect(applyUpdate(view, byPath.get('/composition/layers/1/bypassed')!, { value: true })).toBe(true);
    expect(view.layers[0]!.bypassed).toBe(true);
    // Positions are applied but don't count as a change of the grid.
    expect(applyUpdate(view, byId.get(clip.transport.position.id)!, { value: 1500, max: 9000 })).toBe(false);
    expect(timeLeft(view.layers[0]!.clips[2]!)).toBe(7500);
    expect(playing(view).map((x) => x.clip.column)).toEqual([3]);
    // A deck selected elsewhere unselects the others.
    applyUpdate(view, byPath.get('/composition/decks/2/selected')!, { value: true });
    expect(view.decks.map((d) => d.selected)).toEqual([false, true]);
  });

  it('copes with what it does not know', () => {
    const { view } = parseComposition({ layers: [{ clips: [{}, null] }], columns: [{}], decks: 'x' });
    expect(view.layers[0]!.name).toBe('Layer 1');
    expect(view.layers[0]!.clips.map((c) => c.state)).toEqual(['empty', 'empty']);
    expect(view.columns[0]!.name).toBe('Column 1');
    expect(view.decks).toEqual([]);
    expect(parseComposition(null).view.layers).toEqual([]);
  });
});

describe('helpers', () => {
  it('reads every clip state Resolume reports', () => {
    expect(['Empty', 'Disconnected', 'Previewing', 'Connected', 'Connected & previewing', 42].map(clipState)).toEqual(['empty', 'off', 'preview', 'live', 'live-preview', 'empty']);
  });

  it('writes times rounded up', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(1)).toBe('0:01');
    expect(clock(65_000)).toBe('1:05');
    expect(clock(3_723_000)).toBe('1:02:03');
    expect(displayName('', 4, 'Deck #')).toBe('Deck 4');
  });

  it('steps to the nearest column with clips, never wrapping', () => {
    const sim = new ArenaSimulator();
    const { view } = parseComposition(sim.composition());
    expect(stepColumn(view, 1)).toBe(1); // nothing playing: NEXT starts at the first
    expect(stepColumn(view, -1)).toBe(0);
    view.columns[11]!.connected = true;
    expect(stepColumn(view, 1)).toBe(0);
    expect(stepColumn(view, -1)).toBe(11);
  });

  it('lays the keys out for every deck size', () => {
    expect(layout({ columns: 5, rows: 3 })).toEqual({ keys: 15, columns: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], deck: 10, prev: 11, next: 12, clear: 13, time: 14 });
    const xl = layout({ columns: 8, rows: 4 });
    expect(xl.columns).toHaveLength(24 + 3);
    expect([xl.deck, xl.prev, xl.next, xl.clear, xl.time]).toEqual([24, 25, 26, 30, 31]);
  });
});
