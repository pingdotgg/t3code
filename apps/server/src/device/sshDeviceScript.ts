import { deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SSH_START_FAILURE_MARKER = "t3-device-start-failure ";

const SshStartFailure = Schema.fromJsonString(
  Schema.Struct({
    reason: Schema.Literals([
      "symlink",
      "not_directory",
      "foreign_owner",
      "shared_writable",
      "permissions",
      "daemon_not_ready",
    ]),
    path: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
);
const decodeSshStartFailure = Schema.decodeUnknownOption(SshStartFailure);

/** Maps the structured failure line `remoteDeviceScript` prints on start to a fixed message; other output is never shown. */
export const sshStartFailureMessage = (stderr: string): string | undefined => {
  const line = stderr.split(/\r?\n/u).find((entry) => entry.startsWith(SSH_START_FAILURE_MARKER));
  if (line === undefined) return undefined;
  const failure = Option.getOrUndefined(
    decodeSshStartFailure(line.slice(SSH_START_FAILURE_MARKER.length)),
  );
  if (!failure || failure.path.length > 1024 || /\p{Cc}/u.test(failure.path)) return undefined;
  const prefix = "Cannot prepare the device state directory: ";
  switch (failure.reason) {
    case "symlink":
      return `${prefix}${failure.path} is a symbolic link.`;
    case "not_directory":
      return `${prefix}${failure.path} is not a directory.`;
    case "foreign_owner":
      return `${prefix}${failure.path} is owned by another user.`;
    case "shared_writable":
      return `${prefix}${failure.path} is writable by group or others and is not owned by you.`;
    case "permissions":
      return `${prefix}could not create ${failure.path} or update its permissions.`;
    case "daemon_not_ready":
      return `The agent-device daemon did not become ready in ${failure.path}${
        failure.status === null ? "" : ` (exit status ${failure.status})`
      }.`;
  }
};

export const quoteRemoteArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export const remoteDeviceEnvironment = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -z "$ANDROID_HOME" ]; then
  if [ -n "$ANDROID_SDK_ROOT" ]; then export ANDROID_HOME="$ANDROID_SDK_ROOT";
  elif [ -d "$HOME/Library/Android/sdk" ]; then export ANDROID_HOME="$HOME/Library/Android/sdk";
  elif [ -d "$HOME/Android/Sdk" ]; then export ANDROID_HOME="$HOME/Android/Sdk"; fi
fi
if [ -n "$ANDROID_HOME" ]; then export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"; fi
if [ -z "$JAVA_HOME" ] && ! java -version >/dev/null 2>&1; then
  for device_java_home in "$HOME/.local/opt/android-studio/jbr" /opt/android-studio/jbr /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home "$HOME/Applications/Android Studio.app/Contents/jbr/Contents/Home"; do
    if [ -x "$device_java_home/bin/java" ]; then export JAVA_HOME="$device_java_home"; break; fi
  done
fi
if [ -n "$JAVA_HOME" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
`;

/** Runs on the host and returns host-local paths. */
export const remoteDeviceScript = (
  owner: string,
  mode: "probe" | "start" | "agent-start" | "stop-agent" | "stop",
) =>
  `
const owner = ${JSON.stringify(owner)};
const mode = ${JSON.stringify(mode)};
const hubVersion = ${JSON.stringify(DEVICE_HUB_VERSION)};
const agentVersion = ${JSON.stringify(AGENT_DEVICE_VERSION)};
const startFailureMarker = ${JSON.stringify(SSH_START_FAILURE_MARKER)};
` +
  deviceToolMaintenanceScript +
  String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const t3Dir = path.join(os.homedir(), '.t3');
const root = path.join(t3Dir, 'device');
const state = path.join(root, 'hosts', owner);
const daemonFile = path.join(state, 'daemon.json');
const mayHaveDaemon = () => {
  // A missing search bit can hide an existing daemon record until we repair the directory.
  try { return fs.statSync(daemonFile, { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
};
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', timeout: 30000, ...options });
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const write = (file, value) => { const tmp = file + '.' + process.pid; fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp, file); };
// The server shows only this structured line from a failed start, never other output.
const startFailure = (reason, dir, status = null) => { throw Error(startFailureMarker + JSON.stringify({ reason, path: dir, status })); };
// agent-device checks every ancestor and requires private state directories; mkdir mode leaves existing directories unchanged.
// Only strip group/other write on ~/.t3 (shared with non-device T3 data); never touch above ~/.t3 or unowned directories.
// A symlinked directory is accepted only when its target already passes, so no mode is ever changed through a link.
const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
const dirFlags = process.platform === 'win32' ? 0 : (fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
const openDir = (dir) => {
  try { return { fd: fs.openSync(dir, dirFlags), info: null, linked: false }; }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'EACCES') {
      let info;
      try { info = fs.lstatSync(dir, { throwIfNoEntry: false }); }
      catch { startFailure('permissions', dir); }
      if (!info) return null;
      if (info.isSymbolicLink()) {
        try { info = fs.statSync(dir); }
        catch { startFailure('symlink', dir); }
        if (!info.isDirectory()) startFailure('symlink', dir);
        return { fd: null, info, linked: true };
      }
      return { fd: null, info, linked: false };
    }
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
      let isLink = false;
      try { isLink = Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()); } catch {}
      if (!isLink) startFailure('not_directory', dir);
      try { return { fd: fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY), info: null, linked: true }; }
      catch (linkError) {
        if (linkError.code === 'EACCES') {
          let info;
          try { info = fs.statSync(dir); }
          catch { startFailure('symlink', dir); }
          if (!info.isDirectory()) startFailure('symlink', dir);
          return { fd: null, info, linked: true };
        }
        startFailure('symlink', dir);
      }
    }
    startFailure('permissions', dir);
  }
};
const ensureDir = (dir, policy) => {
  if (process.platform === 'win32') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return;
  }
  let opened = openDir(dir);
  if (opened === null) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
    catch { startFailure('permissions', dir); }
    opened = openDir(dir);
    if (opened === null) startFailure('permissions', dir);
  }
  const { fd, linked } = opened;
  const chmod = (nextMode) => {
    if (linked) startFailure('symlink', dir);
    if (fd === null) startFailure('permissions', dir);
    try { fs.fchmodSync(fd, nextMode); }
    catch { startFailure('permissions', dir); }
  };
  try {
    const info = fd !== null ? fs.fstatSync(fd) : opened.info;
    if (!info.isDirectory()) startFailure('not_directory', dir);
    const owned = currentUid === undefined || info.uid === currentUid;
    if (policy === 'strip-write') {
      if ((info.mode & 0o022) !== 0) {
        if (!owned) startFailure('shared_writable', dir);
        chmod((info.mode & 0o7777) & ~0o022);
      } else if (!owned && info.uid !== 0) {
        startFailure('foreign_owner', dir);
      }
      return;
    }
    if (!owned) {
      if (dir === state || info.uid !== 0) startFailure('foreign_owner', dir);
      if ((info.mode & 0o022) !== 0) startFailure('shared_writable', dir);
      return;
    }
    if ((info.mode & 0o777) !== 0o700) chmod(0o700);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};
const ensureStateDir = () => {
  if (process.platform === 'win32') {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    return;
  }
  ensureDir(t3Dir, 'strip-write');
  let current = t3Dir;
  for (const part of ['device', 'hosts', owner]) {
    current = path.join(current, part);
    ensureDir(current, 'private');
  }
};
const completeToolInstall = (dir, sentinel, file, version) => {
  if (process.platform === 'win32') {
    return fs.existsSync(file) && fs.existsSync(sentinel) && readInstalledVersion(sentinel) === version;
  }
  const checkPath = (target, kind) => {
    let info;
    try { info = fs.lstatSync(target, { throwIfNoEntry: false }); }
    catch { startFailure('permissions', target); }
    if (!info) return false;
    if (info.isSymbolicLink()) startFailure('symlink', target);
    if (currentUid !== undefined && info.uid !== currentUid) startFailure('foreign_owner', target);
    return kind === 'dir' ? info.isDirectory() : info.isFile();
  };
  if (!checkPath(dir, 'dir') || readInstalledVersion(sentinel) !== version) return false;
  let current = dir;
  const parts = path.relative(dir, file).split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (!checkPath(current, i === parts.length - 1 ? 'file' : 'dir')) return false;
  }
  return true;
};
const readInstalledVersion = sentinel => {
  if (process.platform === 'win32') return fs.readFileSync(sentinel, 'utf8').trim();
  let sentinelFd;
  try { sentinelFd = fs.openSync(sentinel, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') startFailure('symlink', sentinel);
    startFailure('permissions', sentinel);
  }
  try {
    const info = fs.fstatSync(sentinelFd);
    if (currentUid !== undefined && info.uid !== currentUid) startFailure('foreign_owner', sentinel);
    return info.isFile() ? fs.readFileSync(sentinelFd, 'utf8').trim() : null;
  } finally {
    fs.closeSync(sentinelFd);
  }
};
const toolVersions = (name, requiredVersion, entry, record) => {
  const directory = path.join(root, 'tools');
  const prefix = name + '@';
  let names = [];
  try { names = fs.readdirSync(directory); } catch (error) { if (error.code !== 'ENOENT') return null; }
  let unreadable = false;
  const installedVersions = names.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).filter(version => {
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) return false;
    const dir = path.join(directory, prefix + version);
    try { return readInstalledVersion(path.join(dir, '.install-complete')) === version && fs.existsSync(path.join(dir, 'node_modules', name, entry)); } catch (error) { if (error.code !== 'ENOENT') unreadable = true; return false; }
  }).sort();
  if (unreadable) return null;
  let runningVersion = null;
  if (record?.entryPath && record?.pid) {
    const command = run('ps', ['-p', String(record.pid), '-o', 'command=']).stdout || '';
    runningVersion = installedVersions.find(version => {
      const install = path.join(directory, prefix + version);
      return record.entryPath === path.join(install, 'node_modules', name, entry) && command.includes(install + path.sep);
    }) ?? null;
  }
  return { requiredVersion, installedVersions, runningVersion };
};
const versions = () => {
  const result = {
  hub: toolVersions('expo-device-hub', hubVersion, 'dist/server/cli.mjs', read(path.join(state, 'hub.json'))),
  agent: toolVersions('agent-device', agentVersion, 'bin/agent-device.mjs', { ...read(path.join(state, 'agent.json')), ...read(daemonFile) }),
  };
  return result.hub && result.agent ? result : undefined;
};
const running = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
// Callers delete or replace the hub's record next, so a hub still running after stop could never be found again.
// One that ignores or outlasts SIGTERM is killed; one that outlasts SIGKILL fails the stop and keeps its record.
const stopHub = async hub => {
  if (!hub || hub.owner !== owner) return;
  const command = run('ps', ['-p', String(hub.pid), '-o', 'command=']).stdout || '';
  if (!command.includes(hub.entryPath) || !command.includes(String(hub.port))) return;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(hub.pid, signal); } catch {}
    const deadline = Date.now() + 2000;
    while (running(hub.pid) && Date.now() < deadline) await sleep(50);
    if (!running(hub.pid)) return;
  }
  throw Error('Device hub ' + hub.pid + ' is still running after SIGKILL.');
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const healthy = async (port, route) => { try { return (await fetch('http://127.0.0.1:' + port + route, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
const port = () => new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(() => resolve(value)); }); });
async function acquireLock(lock, complete = () => false) {
  const deadline = Date.now() + 600000;
  const token = process.pid + ':' + require('node:crypto').randomUUID();
  const owner = () => { try { return fs.readlinkSync(lock); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  while (true) {
    try {
      // Publishing the PID and token is atomic; suspension cannot leave an incomplete owner.
      fs.symlinkSync(token, lock);
      return () => { if (owner() === token) fs.unlinkSync(lock); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (complete()) return null;
      const previous = owner();
      if (previous === null) continue;
      const pid = Number(previous.split(':')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid device lock at ' + lock);
      try { process.kill(pid, 0); } catch (error) {
        if (error.code === 'ESRCH' && owner() === previous) {
          try { fs.unlinkSync(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          continue;
        }
      }
      if (Date.now() > deadline) throw Error('Device operation is locked at ' + lock + '. Check the other installer before removing the lock.');
      await sleep(500);
    }
  }
}
async function install(name, version, entry) {
  const toolsDir = path.join(root, 'tools');
  const dir = path.join(toolsDir, name + '@' + version);
  const sentinel = path.join(dir, '.install-complete');
  const file = path.join(dir, 'node_modules', name, entry);
  ensureDir(root, 'private');
  ensureDir(toolsDir, 'private');
  const complete = () => completeToolInstall(dir, sentinel, file, version);
  if (complete()) return file;
  const lock = dir + '.lock';
  const release = await acquireLock(lock, complete);
  if (!release) return file;
  let staging;
  try {
    if (complete()) return file;
    staging = fs.mkdtempSync(path.join(toolsDir, '.install-'));
    const result = run('npm', ['install', '--prefix', staging, '--no-fund', '--no-audit', name + '@' + version], { timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) {
      const reason = result.error?.code ?? result.signal ?? 'exit status ' + result.status;
      throw Error('Installing ' + name + ' failed (' + reason + ').');
    }
    if (!fs.existsSync(path.join(staging, 'node_modules', name, entry))) throw Error('Missing installed entry for ' + name);
    fs.writeFileSync(path.join(staging, '.install-complete'), version, { mode: 0o600 });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    return file;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    release();
  }
}
(async () => {
  const ios = process.platform === 'darwin' && run('xcrun', ['simctl', 'help']).status === 0;
  // The SSH shell setup chose ANDROID_HOME, so later commands use the SDK accepted here.
  const sdk = process.env.ANDROID_HOME;
  const executable = (relative) => {
    try {
      const file = path.join(sdk, relative);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const androidReason = !sdk ? 'Android SDK was not found. Install it with Android Studio or set ANDROID_HOME on the SSH host.'
    : !executable('platform-tools/adb') ? 'Android SDK Platform-Tools are missing from ' + sdk + '. Install them in Android Studio SDK Manager.'
    : !executable('emulator/emulator') ? 'Android Emulator is missing from ' + sdk + '. Install it in Android Studio SDK Manager.'
    : !executable('cmdline-tools/latest/bin/avdmanager') ? 'Android SDK Command-line Tools (latest) are missing from ' + sdk + '. Install them in Android Studio SDK Manager.'
    : run(path.join(sdk, 'platform-tools', 'adb'), ['version']).status !== 0 ? 'adb in ' + sdk + ' failed to run. Reinstall Android SDK Platform-Tools.'
    : null;
  const android = androidReason === null;
  const platforms = [
    { platform: 'ios', available: ios, ...(!ios ? { reason: 'iOS needs macOS with Xcode and working xcrun simctl.' } : {}) },
    { platform: 'android', available: android, ...(!android ? { reason: androidReason } : {}) },
  ];
  if (mode === 'probe') {
    const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
    if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) throw Error('Node 22.12 or newer is required on the device host.');
    if (run('npm', ['--version']).status !== 0) throw Error('npm is missing from the non-interactive SSH PATH.');
    console.log(JSON.stringify({ nodePath: process.execPath, platforms, tools: versions() })); return;
  }
  // agent-device refuses unsafe state directories on stop too, so repair before any command reaches it.
  if (mode === 'agent-start' || (mode === 'start' && mayHaveDaemon())) ensureStateDir();
  else fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  // Serialize starts and stops for this environment/host owner, including agent startup.
  const hostLock = path.join(state, 'runtime.lock');
  const releaseHost = await acquireLock(hostLock);
  try {
  const hubFile = path.join(state, 'hub.json');
  const agentFile = path.join(state, 'agent.json');
  const stopAgent = () => {
    const entry = read(agentFile)?.entryPath || path.join(root, 'tools', 'agent-device@' + agentVersion, 'node_modules', 'agent-device', 'bin', 'agent-device.mjs');
    if (fs.existsSync(entry)) return run(process.execPath, [entry, 'daemon', 'stop', '--state-dir', state]).status === 0;
    // A running daemon outlives its deleted CLI, so without one only a recorded pid that is gone counts as stopped.
    const pid = read(daemonFile)?.pid;
    return Number.isSafeInteger(pid) && pid > 0 && !maintenanceAlive(pid);
  };
  if (mode === 'stop' || mode === 'stop-agent') {
    const hub = read(hubFile);
    try {
      if (mode === 'stop' && hub && hub.owner === owner) {
        await stopHub(hub);
        fs.rmSync(hubFile, { force: true });
      }
    } finally { stopAgent(); }
    return;
  }
  // A start without agent tools means the server holds no claims, so a daemon still here is
  // orphaned. Agent access was turned off while the tunnel was down, or a server crashed.
  // Close skips the release when start returns no endpoint, so the claims must end here.
  if (mode === 'start' && read(daemonFile)) {
    if (!stopAgent()) throw Error('Could not stop the agent-device daemon in ' + state);
    fs.rmSync(daemonFile, { force: true });
  }
  if (!ios && !android) throw Error(platforms.map(p => p.reason).join(' '));
  const hubEntry = await install('expo-device-hub', hubVersion, 'dist/server/cli.mjs');
  // Only a Mac can list Apple simulators. Recording the filter replaces hubs started without it.
  const hubPlatform = process.platform === 'darwin' ? undefined : 'android';
  const cameraArgs = android ? ['front', 'back'].flatMap(facing => {
    const emulator = process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'emulator', 'emulator') : 'emulator';
    const help = run(emulator, ['-help-camera-' + facing], { timeout: 5000 });
    const text = (help.stdout || '') + '\n' + (help.stderr || '');
    // The hub's imagefile camera mode is not supported by every installed SDK emulator.
    return help.status === 0 && /\bemulated\b/.test(text) && !/\bimagefile\b/.test(text) ? ['-camera-' + facing, 'emulated'] : [];
  }) : [];
  const emulatorExtraArgs = [cameraArgs.join(' '), process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS].filter(Boolean).join(' ');
  let hub = read(hubFile);
  // A hub recorded without a token predates --require-token and is replaced.
  if (!hub || hub.owner !== owner || !hub.token || hub.entryPath !== hubEntry || hub.platform !== hubPlatform || hub.emulatorExtraArgs !== emulatorExtraArgs || !await healthy(hub.port, '/readyz')) {
    await stopHub(hub);
    for (let attempt = 0; attempt < 5; attempt++) {
      const hubPort = await port();
      // The hub prints the session token it generates, so its log is private and read from here on.
      // It also records the token in its state folder, kept in this host's private folder.
      const logFile = path.join(state, 'hub.log');
      const log = fs.openSync(logFile, 'a', 0o600);
      fs.fchmodSync(log, 0o600);
      const logStart = fs.fstatSync(log).size;
      // logStart is a byte offset, so cut the log before decoding any multibyte text in it.
      const announcedToken = () => /\btoken=([\w.~-]+)/.exec(fs.readFileSync(logFile).subarray(logStart).toString('utf8'))?.[1];
      const child = spawn(process.execPath, [hubEntry, '--port', String(hubPort), '--host', '127.0.0.1', '--require-token', '--hide-sidebar', '--hide-boot-device', ...(hubPlatform ? ['--platform', hubPlatform] : [])], {
        cwd: state, detached: true, stdio: ['ignore', log, log], env: { ...process.env, EXPO_DEVICE_HUB_STATE_DIR: state, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: emulatorExtraArgs, FORCE_COLOR: '0', NO_COLOR: '1' },
      });
      try { await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); }
      finally { fs.closeSync(log); }
      child.unref();
      hub = { owner, pid: child.pid, port: hubPort, entryPath: hubEntry, platform: hubPlatform, emulatorExtraArgs };
      write(hubFile, hub);
      const deadline = Date.now() + 30000;
      let listening = false;
      while (child.exitCode === null && child.signalCode === null) {
        if (await healthy(hub.port, '/readyz') && (hub.token = announcedToken())) { write(hubFile, hub); listening = true; break; }
        if (Date.now() > deadline) { await stopHub(hub); throw Error('Device hub did not become ready. See ' + path.join(state, 'hub.log')); }
        await sleep(200);
      }
      if (listening) break;
      // Port reservation and binding happen in different processes. Retry an early exit with a fresh port.
      fs.rmSync(hubFile, { force: true });
      if (attempt === 4) throw Error('Device hub exited before becoming ready. See ' + path.join(state, 'hub.log'));
    }
  }
  let agentResult = {};
  if (mode === 'agent-start') {
  const agentEntry = await install('agent-device', agentVersion, 'bin/agent-device.mjs');
  const previousAgent = read(agentFile)?.entryPath;
  let daemon = read(daemonFile);
  if (daemon && (previousAgent !== agentEntry || !await healthy(daemon.httpPort, '/health'))) {
    const stopped = run(process.execPath, [previousAgent || agentEntry, 'daemon', 'stop', '--state-dir', state]);
    if (stopped.status !== 0) throw Error('Could not stop the previous agent-device version.');
    fs.rmSync(daemonFile, { force: true });
    daemon = null;
  }
  let startResult;
  if (!daemon) {
    fs.rmSync(daemonFile, { force: true });
    const env = { ...process.env, AGENT_DEVICE_STATE_DIR: state, AGENT_DEVICE_DAEMON_SERVER_MODE: 'http', AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0', AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' };
    delete env.AGENT_DEVICE_DAEMON_BASE_URL; delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN; delete env.AGENT_DEVICE_CONFIG;
    startResult = run(process.execPath, [agentEntry, 'devices', '--json'], { env });
    daemon = read(daemonFile);
  }
  if (!daemon || !await healthy(daemon.httpPort, '/health')) startFailure('daemon_not_ready', state, startResult?.status ?? null);
  write(agentFile, { entryPath: agentEntry });
  agentResult = { daemonPort: daemon.httpPort, token: daemon.token, entryPath: agentEntry };
  }
  const vendor = path.resolve(path.dirname(hubEntry), '../../vendor/serve-sim/dist');
  const optional = file => fs.existsSync(file) ? file : null;
  await pruneTools(path.join(root, 'tools'), [['expo-device-hub', hubVersion], ...(mode === 'agent-start' ? [['agent-device', agentVersion]] : [])], true).catch(() => {});
  console.log(JSON.stringify({ nodePath: process.execPath, platforms, tools: versions(), hubPort: hub.port, hubToken: hub.token, ...agentResult,
    helpers: { serveSimAxSettings: optional(path.join(vendor, 'simax/serve-sim-ax-settings')), serveSimCli: optional(path.join(vendor, 'serve-sim.js')) } }));
  } finally { releaseHost(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
