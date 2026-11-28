'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 5 * 1024 * 1024;
// An extension stuck in an error loop can print thousands of lines a second; past this many per
// second the rest are counted and summarized instead of written.
const MAX_LINES_PER_SECOND = 200;

function format(part) {
  if (part instanceof Error) return part.stack || part.message;
  if (typeof part === 'string') return part;
  try {
    return JSON.stringify(part);
  } catch {
    return String(part);
  }
}

function createLogger({ file, level = 'info', console: toConsole = true, scope = 'host' }) {
  let bytes = 0;
  const rotate = () => {
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {}
    bytes = 0;
  };
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      bytes = fs.statSync(file).size;
    } catch {}
    if (bytes > MAX_BYTES) rotate();
  }
  const threshold = LEVELS[level] ?? LEVELS.info;
  let windowStart = 0;
  let windowLines = 0;
  let dropped = 0;

  function append(line) {
    if (!file) return;
    if (bytes > MAX_BYTES) rotate();
    try {
      fs.appendFileSync(file, line);
      bytes += Buffer.byteLength(line);
    } catch {}
  }

  function write(lvl, name, parts) {
    if (LEVELS[lvl] < threshold) return;
    const now = Date.now();
    if (now - windowStart >= 1000) {
      if (dropped) append(`${new Date(now).toISOString()} WARN  [${scope}] Skipped ${dropped} log line(s) during a burst of output\n`);
      windowStart = now;
      windowLines = 0;
      dropped = 0;
    }
    if (++windowLines > MAX_LINES_PER_SECOND) {
      dropped++;
      return;
    }
    const line = `${new Date(now).toISOString()} ${lvl.toUpperCase().padEnd(5)} [${name}] ${parts.map(format).join(' ')}\n`;
    append(line);
    if (toConsole) {
      try {
        (LEVELS[lvl] >= LEVELS.warn ? process.stderr : process.stdout).write(line);
      } catch {}
    }
  }

  function scoped(name) {
    return {
      debug: (...parts) => write('debug', name, parts),
      info: (...parts) => write('info', name, parts),
      warn: (...parts) => write('warn', name, parts),
      error: (...parts) => write('error', name, parts),
      child: (childName) => scoped(childName),
      isDebug: threshold <= LEVELS.debug,
    };
  }

  return scoped(scope);
}

module.exports = { createLogger };
