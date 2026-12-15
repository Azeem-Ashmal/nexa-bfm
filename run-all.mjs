// Runs the full pipeline, with the independent steps in parallel.
//   build, generate  ->  [test, backtest, shocktest, portfolio, nexacal, analyse, precompute] in parallel  ->  [report, book]  ->  audit
// report needs backtest, shocktest, portfolio and nexacal output; audit needs everything.
// Output of each parallel step is held and printed whole when it ends, so logs do not interleave.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

mkdirSync('out', { recursive: true });
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const run = (name) => new Promise((resolve) => {
  const t0 = Date.now();
  const p = spawn(npm, ['run', '--silent', name], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => {
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`::group::${name} (${code === 0 ? 'ok' : `FAILED ${code}`}, ${secs}s)\n${out.trimEnd()}\n::endgroup::`);
    resolve(code === 0);
  });
});

const stage = async (names) => {
  const results = await Promise.all(names.map(run));
  if (results.includes(false)) {
    console.error(`failed: ${names.filter((_, i) => !results[i]).join(', ')}`);
    process.exit(1);
  }
};

const t0 = Date.now();
await stage(['build']);
await stage(['generate']);
await stage(['test', 'backtest', 'shocktest', 'portfolio', 'nexacal', 'analyse', 'precompute']);
await stage(['report', 'book']);
await stage(['audit']);
console.log(`all steps passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
