// The module against the simulated Resolume and the SDK's fake controller: the source-of-truth rules (start,
// restore and reconnect only read; commands only on an operator action with Allow controls on), the keys,
// and what the screens are sent.
import net from 'node:net';
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { CONFIRM_MS, KEY, type Config, type State } from '../src/index.js';
import { ArenaSimulator } from '../src/sim/arena.js';

let t: TestModule<State, Config> | null = null;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(() => {
  process.env.RCS_RESOLUME_TIMES_MS = '50';
  process.env.RCS_RESOLUME_RETRY_MS = '100';
  process.env.RCS_RESOLUME_HEARTBEAT_MS = '200';
});

afterEach(async () => {
  await t?.close();
  t = null;
  while (cleanups.length) await cleanups.pop()!();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const last = () => (t ? [...t.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);

async function until(check: () => boolean, ms = 5000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}: ${JSON.stringify(last()?.computers)} ${t?.errors.map(String)}`);
    await sleep(10);
  }
}

async function arena(name = 'Main Show') {
  const sim = new ArenaSimulator({ name, tickMs: 50 });
  const port = await sim.listen(0);
  cleanups.push(() => sim.close());
  return { sim, port };
}

const entry = (id: string, port: number) => ({ id, host: '127.0.0.1', port, label: '' });

async function start(computers: Config['computers'], extra: { allow?: boolean; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number } } = {}) {
  const config: Config = { computers, allowControls: extra.allow ?? false, warnSeconds: 10 };
  t = await startTestModule(mod, { config, state: extra.state, reason: extra.reason, deck: extra.deck });
  await t.settle();
  await until(() => last()?.computers?.length === computers.length && last().computers.every((c: any) => c.read && c.reachable) && !!last().comp, 5000, 'for Resolume');
  await t.settle();
  return t;
}

const key = (i: number) => t!.keys[i];

describe('Resolume is the source of truth', () => {
  it.each(['boot', 'restore', 'user'] as const)('only reads on a %s start, whatever the save says', async (reason) => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true, reason, state: { pc: '00000001', page: 1 } });
    await sleep(300);
    expect(sim.writes).toEqual([]);
    // Every message it sent was a subscription: a read.
    expect(sim.received.every((m) => m.action === 'subscribe' || m.action === 'unsubscribe')).toBe(true);
    expect(sim.subscriptions).toBeGreaterThan(50);
    const s = last();
    expect(s.computers[0]).toMatchObject({ name: 'Main Show', product: 'Arena 7.22.1', reachable: true });
    // Nothing read from Resolume goes into state, config or secrets.
    expect(Object.keys(t!.state).sort()).toEqual(['page', 'pc']);
    expect(JSON.stringify(t!.config)).not.toMatch(/Main Show|Opener|Background/);
    expect(t!.secrets).toEqual({});
  });

  it('reconnects after a dropped socket, and only reads', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await fetch(`http://127.0.0.1:${port}/sim/drop`);
    await until(() => last().computers[0].reachable === false, 3000, 'to notice');
    await until(() => last().computers[0].reachable === true, 3000, 'to reconnect');
    await t!.sendUi({ type: 'reconnect' });
    await sleep(300);
    expect(sim.writes).toEqual([]);
  });

  it('shows changes made in Resolume itself as they are pushed', async () => {
    const { port } = await arena();
    await start([entry('00000001', port)]);
    await fetch(`http://127.0.0.1:${port}/sim/trigger?column=2`);
    await until(() => last().comp.columns[1].connected, 3000, 'for the column');
    expect(key(1)).toMatchObject({ label: 'OPENER', sublabel: 'LIVE' });
    // Positions arrive as times, and the time key counts down.
    await until(() => t!.uiMessages.some((m) => m.message?.type === 'times' && m.message.t.length === 3 && m.message.t[0][2] > 0), 3000, 'for times');
    expect(key(KEY.time)!.label).toMatch(/^\d:\d\d$/);
    // A new column in Resolume pushes the whole composition again.
    await fetch(`http://127.0.0.1:${port}/sim/add-column`);
    await until(() => last().comp.columns.length === 13, 3000, 'for the new column');
  });
});

describe('the keys', () => {
  it('show columns, and say VIEW ONLY and send nothing without Allow controls', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)]);
    expect(key(0)).toMatchObject({ label: 'WALK IN', sublabel: 'COLUMN 1' });
    expect(key(2)).toMatchObject({ label: 'COLUMN 3', sublabel: '' });
    expect(key(9)).toMatchObject({ label: 'MORE ▶', sublabel: '1 of 2' }); // 12 columns, 9 a page
    expect(key(KEY.deck)).toMatchObject({ label: 'SHOW', sublabel: 'DECK 1/2 ▶' });
    expect(key(KEY.clear)).toMatchObject({ label: 'VIEW ONLY' });
    await t!.press(0);
    await t!.press(KEY.clear);
    await t!.press(KEY.clear);
    await t!.press(KEY.deck);
    await t!.settle();
    expect(sim.writes).toEqual([]);
    expect(t!.notifications.at(-1)?.text).toMatch(/only reads/);
  });

  it('trigger a column on one press, and step with PREV and NEXT', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await t!.press(1);
    await until(() => last().comp.columns[1].connected, 3000, 'for column 2');
    expect(sim.writes).toEqual([{ how: 'POST', path: '/api/v1/composition/columns/2/connect' }]);
    expect(sim.playing().map((p) => p.column)).toEqual([2, 2, 2]);
    expect(key(KEY.next)).toMatchObject({ label: 'NEXT ▶', sublabel: 'COLUMN 3' });
    await t!.press(KEY.next);
    await until(() => last().comp.columns[2].connected, 3000, 'for column 3');
    await t!.press(KEY.prev);
    await t!.press(KEY.prev);
    await until(() => last().comp.columns[0].connected, 3000, 'for column 1');
    expect(sim.writes.map((w) => w.path.split('/')[5])).toEqual(['2', '3', '2', '1']);
    expect(key(KEY.prev)).toMatchObject({ sublabel: '–' }); // nothing before column 1
  });

  it('page the columns, and the page is kept in state', async () => {
    const { port } = await arena();
    await start([entry('00000001', port)]);
    await t!.press(9);
    expect(key(0)).toMatchObject({ label: 'COLUMN 10' });
    expect(key(9)).toMatchObject({ sublabel: '2 of 2' });
    expect(t!.state.page).toBe(1);
  });

  it('arm CLEAR ALL first, and clear every layer on a second press', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await fetch(`http://127.0.0.1:${port}/sim/trigger?column=1`);
    await until(() => last().comp.columns[0].connected, 3000);
    await t!.press(KEY.clear);
    expect(key(KEY.clear)).toMatchObject({ sublabel: 'PRESS AGAIN' });
    expect(sim.writes).toEqual([]);
    await t!.press(KEY.clear);
    await until(() => sim.playing().length === 0, 3000, 'for the clear');
    expect(sim.writes.map((w) => w.path)).toEqual([1, 2, 3, 4].map((l) => `/api/v1/composition/layers/${l}/clear`));
  });

  it('let an armed CLEAR ALL lapse after 3 seconds', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await t!.press(KEY.clear);
    await sleep(CONFIRM_MS + 200);
    expect(key(KEY.clear)!.sublabel).not.toBe('PRESS AGAIN');
    await t!.press(KEY.clear);
    expect(sim.writes).toEqual([]);
  });

  it('select the next deck, and the grid follows what Resolume sends', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await t!.press(KEY.deck);
    await until(() => last().comp.decks[1].selected, 3000, 'for deck 2');
    expect(sim.writes).toEqual([{ how: 'trigger', path: '/composition/decks/2/select' }]);
    expect(last().comp.columns).toHaveLength(8);
    expect(key(7)).toMatchObject({ label: 'COLUMN 8' }); // 8 columns: no paging
    expect(key(9)).toEqual({});
  });

  it('use every key of a larger deck', async () => {
    const { port } = await arena();
    await start([entry('00000001', port)], { deck: { columns: 8, rows: 4 } });
    expect(key(11)).toMatchObject({ label: 'COLUMN 12' });
    expect(key(12)).toEqual({}); // only content that exists
    expect(key(24)).toMatchObject({ label: 'SHOW' });
    await t!.setDeck(5, 3);
    await t!.settle();
    expect(key(9)).toMatchObject({ label: 'MORE ▶' });
  });
});

describe('the screens', () => {
  it('trigger a clip on a second tap, and clear, bypass and solo a layer the same way', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await t!.sendUi({ type: 'press', action: 'clip', layer: 2, column: 5 });
    await t!.settle();
    expect(last().armed).toMatchObject({ what: 'Trigger Starfield on Content' });
    expect(sim.writes).toEqual([]);
    await t!.sendUi({ type: 'press', action: 'clip', layer: 2, column: 5 });
    await until(() => sim.playing().length === 1, 3000);
    await t!.sendUi({ type: 'press', action: 'bypass', layer: 1, on: true });
    await t!.sendUi({ type: 'press', action: 'bypass', layer: 1, on: true });
    await until(() => last().comp.layers[0].bypassed, 3000, 'for bypass');
    await t!.sendUi({ type: 'press', action: 'clear-layer', layer: 2 });
    await t!.sendUi({ type: 'press', action: 'clear-layer', layer: 2 });
    await until(() => sim.playing().length === 0, 3000, 'for the clear');
    expect(sim.writes).toEqual([
      { how: 'POST', path: '/api/v1/composition/layers/2/clips/5/connect' },
      { how: 'set', path: '/composition/layers/1/bypassed', value: true },
      { how: 'POST', path: '/api/v1/composition/layers/2/clear' }
    ]);
  });

  it('a column name on the panel triggers at once; the web view sends after its own dialog', async () => {
    const { sim, port } = await arena();
    await start([entry('00000001', port)], { allow: true });
    await t!.sendUi({ type: 'press', action: 'column', column: 4 });
    await t!.sendUi({ type: 'control', from: 'web', id: '00000001', action: 'solo', layer: 3, on: true });
    await until(() => sim.writes.length === 2, 3000);
    expect(sim.writes.map((w) => w.path)).toEqual(['/api/v1/composition/columns/4/connect', '/composition/layers/3/solo']);
    // The web view is refused too once Allow controls is off.
    await t!.sendUi({ type: 'allow', on: false });
    await t!.sendUi({ type: 'control', from: 'web', id: '00000001', action: 'clear-all' });
    await t!.settle();
    expect(sim.writes).toHaveLength(2);
  });

  it('send thumbnails on request, in parts under the message limit', async () => {
    const { port } = await arena();
    await start([entry('00000001', port)]);
    await t!.sendUi({ type: 'thumbs', pc: '00000001', clips: [[1, 1], [4, 2], [2, 3]] }, 'c1');
    await until(() => t!.uiMessages.filter((m) => m.message?.type === 'thumb').length >= 2, 3000, 'for thumbnails');
    const got = t!.uiMessages.filter((m) => m.message?.type === 'thumb');
    expect(got.every((m) => m.clientId === 'c1' && m.message.data.length <= 40_000)).toBe(true);
    expect(got).toHaveLength(2); // layer 4, column 2 is empty
    expect(Buffer.from(got[0]!.message.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('keeps the snapshot under the UI message limit for a large composition', async () => {
    const { port } = await arena();
    await start([entry('00000001', port)]);
    await fetch(`http://127.0.0.1:${port}/sim/add-column?n=600`);
    await until(() => last().comp.columnCount === 612, 8000, 'for the columns');
    const s = last();
    expect(JSON.stringify(s).length).toBeLessThan(64 * 1024);
    expect(s.comp.columns.length).toBeLessThan(612);
    expect(s.comp.layers[0].clips).toHaveLength(s.comp.columns.length);
  });

  it('manages the computer list in config, and says why when Resolume is not there', async () => {
    const { port } = await arena();
    // A port with nothing listening on it.
    const closed = await new Promise<number>((resolve) => {
      const srv = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (srv.address() as net.AddressInfo).port;
        srv.close(() => resolve(p));
      });
    });
    t = await startTestModule(mod, { config: { computers: [], allowControls: false, warnSeconds: 10 } });
    await t.settle();
    expect(t.status?.text).toMatch(/Add a Resolume computer/);
    await t.sendUi({ type: 'add', host: '127.0.0.1', port });
    await t.sendUi({ type: 'add', host: '127.0.0.1', port: closed });
    await t.sendUi({ type: 'add', host: '127.0.0.1', port: closed + 1 });
    await t.settle();
    expect(t.config.computers).toHaveLength(2);
    expect(t.notifications.at(-1)?.text).toMatch(/Up to 2/);
    await until(() => last()?.computers?.[1]?.lastError?.includes(`Nothing on 127.0.0.1:${closed}`), 5000, 'for the error');
    await t.sendUi({ type: 'remove', id: t.config.computers[1]!.id });
    await t.settle();
    expect(t.config.computers).toHaveLength(1);
    expect(t.state.pc).toBe(t.config.computers[0]!.id);
  });
});
