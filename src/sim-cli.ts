// Starts a simulated Resolume Arena web server for development. Nothing here talks to real equipment.
//
//   npm run sim
//
// Then add 127.0.0.1 (port 8080) in Setup. A second computer: RCS_RESOLUME_SIM_COUNT=2 adds one on 8081.
// Development hooks, as if someone worked Resolume itself: curl 'http://127.0.0.1:8080/sim/trigger?column=2'
// (see src/sim/arena.ts for the rest).
import { ArenaSimulator } from './sim/arena.js';

const host = process.env.RCS_RESOLUME_SIM_HOST ?? '127.0.0.1';
const base = Number(process.env.RCS_RESOLUME_SIM_PORT) || 8080;
const count = Math.min(2, Math.max(1, Number(process.env.RCS_RESOLUME_SIM_COUNT) || 1));
const sims: ArenaSimulator[] = [];
for (let i = 0; i < count; i++) {
  const sim = new ArenaSimulator({ name: i ? 'Backup Show' : 'Main Show' });
  const port = await sim.listen(base + i, host);
  sims.push(sim);
  console.log(`Resolume Arena "${sim.name}"  http://${host}:${port}/api/v1`);
}

const stop = async () => {
  await Promise.all(sims.map((s) => s.close()));
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
