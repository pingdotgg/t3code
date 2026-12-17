// Copied outside dist before building: this bootstrap must survive replacement of its own runtime.
export const SOURCE_REBUILD_WORKER = String.raw`
import { spawn, execFileSync } from 'node:child_process';
import { readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const job = JSON.parse(await readFile(new URL('./job.json', import.meta.url), 'utf8'));
const statusPath = new URL('./status.json', import.meta.url);
const status = (phase) => writeFile(statusPath, JSON.stringify({ phase }) + '\n', { mode: 0o600 });
let child;
const identity = async () => {
  const stat = await readFile('/proc/' + job.pid + '/stat', 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
};
const sameProcess = async () => {
  try { return await identity() === job.identity; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};
const run = (command, args, options) => new Promise((ok, fail) => {
  const process = spawn(command, args, { stdio: 'inherit', ...options });
  process.once('error', fail);
  process.once('exit', (code, signal) => code === 0 ? ok() : fail(new Error(command + ' failed (' + (signal ?? code) + ')')));
});
try {
  if (!await sameProcess()) throw new Error('The original server has already exited.');
  const cwd = await realpath('/proc/' + job.pid + '/cwd');
  const argv = (await readFile('/proc/' + job.pid + '/cmdline', 'utf8')).split('\0').filter(Boolean);
  const executable = await realpath('/proc/' + job.pid + '/exe');
  if (cwd !== join(job.repoPath, 'apps/server') || resolve(cwd, argv[1] ?? '') !== join(cwd, 'dist/bin.mjs')) {
    throw new Error('The original server is not running this source checkout.');
  }
  const environment = Object.fromEntries((await readFile('/proc/' + job.pid + '/environ', 'utf8'))
    .split('\0').filter(Boolean).map((entry) => { const at = entry.indexOf('='); return [entry.slice(0, at), entry.slice(at + 1)]; }));
  const options = { cwd: job.repoPath, env: environment };
  const git = (...args) => execFileSync('git', args, { ...options, encoding: 'utf8' }).trim();
  const head = git('rev-parse', '--verify', 'HEAD');
  const dirty = git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none');
  const stamp = join(cwd, 'dist/.t3-build-head');
  await rm(stamp, { force: true });
  await status('building');
  await run('vp', ['run', 'build'], options);
  await readFile(join(cwd, 'dist/bin.mjs'));
  await readFile(join(cwd, 'dist/client/index.html'));
  if (git('rev-parse', '--verify', 'HEAD') !== head) throw new Error('The checkout changed commits during the build.');
  if (!dirty && !git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')) {
    await writeFile(stamp, head + '\n');
  }
  await status('built');
  execFileSync('systemd-notify', ['--ready']);
  // Let the waiting command return the successful build before dropping its connection.
  await delay(5000);
  const runtime = JSON.parse(await readFile(job.runtimeStatePath, 'utf8'));
  if (!await sameProcess() || runtime.pid !== job.pid || runtime.startedAt !== job.startedAt) {
    throw new Error('The running server changed during the build; leaving it alone.');
  }
  await status('stopping');
  // Signal only the PID selected from this home's runtime record and checked against /proc.
  process.kill(job.pid, 'SIGTERM');
  const deadline = Date.now() + 90000;
  while (await sameProcess()) {
    if (Date.now() >= deadline) throw new Error('The original server did not stop; refusing to force kill it.');
    await delay(100);
  }
  await status('starting');
  const events = watch(dirname(job.runtimeStatePath));
  child = spawn(executable, argv.slice(1), { cwd, env: environment, stdio: 'inherit' });
  const exited = new Promise((ok, fail) => {
    child.once('error', fail);
    child.once('exit', (code, signal) => {
      events.close();
      code === 0 ? ok() : fail(new Error('Server exited (' + (signal ?? code) + ')'));
    });
  });
  const ready = new Promise((ok, fail) => {
    let checking = false;
    let pending = false;
    const check = async () => {
      if (checking) { pending = true; return; }
      checking = true;
      try {
        const runtime = JSON.parse(await readFile(job.runtimeStatePath, 'utf8'));
        if (runtime.pid === child.pid) {
          await status('ready');
          events.close();
          ok();
        }
      } catch (error) { if (error.code !== 'ENOENT') fail(error); }
      finally {
        checking = false;
        if (pending) { pending = false; void check(); }
      }
    };
    events.on('change', () => { void check(); });
    events.once('error', fail);
    void check();
  });
  // systemd owns both this launcher and its server, including when the requesting agent exits.
  await Promise.race([ready, exited]);
  await exited;
  await status('stopped');
} catch (error) {
  await status('failed');
  console.error('[source-rebuild]', error.message);
  if (child) child.kill('SIGTERM');
  process.exitCode = 1;
}
`;
