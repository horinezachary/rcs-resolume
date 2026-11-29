// Reads a real Resolume once, through the module's own client and parser, and prints what the module would show.
// Reads only: GET /api/v1/product and /api/v1/composition, then the WebSocket's subscriptions for a few
// seconds (subscribing only asks Resolume to report values). It sends no trigger, set or POST.
//   npx -y tsx scripts/read-check.ts <host> [port] [out.json]
import { writeFileSync } from 'node:fs';
import { Arena } from '../src/resolume/client.js';
import { clock, playing, timeLeft } from '../src/resolume/model.js';

const [host, portArg, out] = process.argv.slice(2);
if (!host) {
  console.error('usage: read-check <host> [port] [out.json]');
  process.exit(2);
}
const a = new Arena({ id: 'check', host, port: Number(portArg) || 0, label: '' });
let pushes = 0;
a.on('change', () => pushes++);
a.start();
await new Promise((r) => setTimeout(r, 4000));
const v = a.view;
const c = v.composition;
const first = c ? playing(c)[0] : undefined;
const thumbBytes = first ? (((await a.thumbnail(first.layer.index, first.clip.column))?.length ?? 0) * 3) / 4 : 0;
a.stop();
if (out) writeFileSync(out, JSON.stringify(v, null, 2));
if (!c) {
  console.log(`Could not read ${host}: ${v.lastError}`);
  process.exit(1);
}
const warn: string[] = [];
console.log(`${v.product} · composition "${c.name}" · ${c.tempo ?? '?'} BPM · master ${c.master ?? '?'}`);
console.log(`WebSocket: ${v.reachable ? 'open' : 'not open: ' + v.lastError} · ${pushes} updates · ${a.ticks} position updates in 4 s`);
console.log(`\n${c.decks.length} decks: ${c.decks.map((d) => (d.selected ? `[${d.name}]` : d.name)).join(', ')}`);
console.log(`${c.columns.length} columns: ${c.columns.map((x) => (x.connected ? `[${x.name}]` : x.name)).join(', ')}`);
console.log(`\n${c.layers.length} layers (top first)`);
for (const l of [...c.layers].reverse()) {
  const used = l.clips.filter((x) => x.state !== 'empty');
  console.log(`  ${l.index} ${l.name} · opacity ${l.opacity ?? '?'} master ${l.master ?? '?'}${l.bypassed ? ' BYPASSED' : ''}${l.solo ? ' SOLO' : ''} · ${used.length} clips`);
  for (const x of used) {
    console.log(`    ${x.column} ${x.name || '(no name)'} · ${x.state} · ${x.durationMs ? clock(x.durationMs) : 'no length'}${x.thumb ? '' : ' · default thumbnail'}`);
    if (!x.name) warn.push(`layer ${l.index} column ${x.column}: no name`);
  }
  if (l.clips.length !== c.columns.length) warn.push(`layer ${l.index}: ${l.clips.length} clips for ${c.columns.length} columns`);
}
console.log('\nPlaying');
for (const { layer, clip } of playing(c)) console.log(`  ${layer.name}: ${clip.name} · ${clock(clip.positionMs)} of ${clock(clip.durationMs)} · ${clock(timeLeft(clip))} left`);
if (playing(c).length && !a.ticks) warn.push('clips are playing but no position updates came: time left will not count');
if (first) console.log(`\nThumbnail of ${first.clip.name}: ${Math.round(thumbBytes)} bytes`);
if (first && !thumbBytes) warn.push('no thumbnail for a playing clip');
console.log(warn.length ? `\nWarnings:\n  ${warn.join('\n  ')}` : '\nNo warnings');
