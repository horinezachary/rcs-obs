#!/usr/bin/env node
// npm run sim -- [--port 4455] [--host 127.0.0.1] [--password <pw>] [--scenes 11] [--studio] [--bare] [--count 1]
// Starts simulated OBS Studio computers (obs-websocket 5). Point the module at 127.0.0.1 and the port.

import { parseArgs } from 'node:util';
import { SimObs } from './sim/obs.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4455' },
    host: { type: 'string', default: '127.0.0.1' },
    password: { type: 'string', default: '' },
    scenes: { type: 'string', default: '11' },
    studio: { type: 'boolean', default: false },
    bare: { type: 'boolean', default: false },
    count: { type: 'string', default: '1' }
  }
});

const count = Math.max(1, Math.min(4, Number(values.count) || 1));
const sims: SimObs[] = [];
for (let n = 0; n < count; n++) {
  const sim = new SimObs({ password: values.password, scenes: Number(values.scenes), studio: values.studio, bare: values.bare });
  const port = await sim.listen(Number(values.port) + n, values.host);
  sims.push(sim);
  const base = `http://${values.host}:${port}`;
  console.log(`Simulated OBS ${n + 1} on ws://${values.host}:${port}${values.password ? ` (password "${values.password}")` : ''}: ${sim.scenes.length} scenes, Studio Mode ${sim.studio ? 'on' : 'off'}.`);
  if (n === 0) {
    console.log(`Someone switches scene in OBS: curl '${base}/sim/scene?name=Slides'   Studio Mode: curl '${base}/sim/studio?on=1'`);
    console.log(`Stream trouble: curl '${base}/sim/drop?frames=90'  '${base}/sim/reconnecting?on=1'  '${base}/sim/lag?frames=30'  '${base}/sim/disk?mb=3000'`);
    console.log(`OBS closes: curl '${base}/sim/quit'   More scenes: curl '${base}/sim/scenes?n=24'   (see the top of src/sim/obs.ts)`);
  }
}
const last = sims.map(() => 0);
setInterval(() => {
  sims.forEach((sim, n) => {
    const c = sim.commands.length;
    if (c !== last[n]) console.log(`OBS ${n + 1}: ${c} command(s) received; last: ${JSON.stringify(sim.commands.at(-1))}`);
    last[n] = c;
  });
}, 500);
