import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, totalmem } from 'node:os';
import { scenarios } from './scenarios.ts';

const RESULTS = new URL('../../../results/', import.meta.url);

const output = (command: string, args: string[]) => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

const name = process.argv[2];
if (!scenarios[name]) {
  console.error(`Usage: pnpm load <${Object.keys(scenarios).join(' | ')}>`);
  process.exit(1);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

const power = output('pmset', ['-g', 'batt']);
const environment = {
  commit: output('git', ['rev-parse', '--short', 'HEAD']),
  uncommittedChanges: output('git', ['status', '--porcelain', '--', 'src', '../fake-provider/src']) !== '',
  cpu: cpus()[0].model,
  cores: cpus().length,
  memoryGb: Math.round(totalmem() / 2 ** 30),
  node: process.version,
  power: power ? (power.includes('AC Power') ? 'plugged in' : 'battery') : 'unknown',
  loadAverageBefore: Number(loadavg()[0].toFixed(1)),
};
const startedAt = new Date().toISOString();
const result = await scenarios[name]();
const text = JSON.stringify({ scenario: name, startedAt, environment, ...result }, null, 2);
mkdirSync(RESULTS, { recursive: true });
writeFileSync(new URL(`${name}.json`, RESULTS), `${text}\n`);
console.log(text);
// Open connections would keep the process alive for a few seconds.
process.exit(0);
