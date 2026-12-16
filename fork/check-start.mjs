// Fails a built server that doesn't start and stay up in a scratch home, as a zone runs it: a build breaks where source
// tests can't see (it renames upstream's `t3_*` tools, never a fork/ file). It needs loopback: Ultra's build passes
// check-dist --own-loopback (a bwrap network of its own, as tests.sh). Locally, build apps/web first (`vp build`): with
// no web client the server answers `/` with 503. usage: node fork/check-start.mjs <dist>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a server prints can hold its pairing link, token and QR code, and check-dist's output lands in public CI logs. So
// a failure says why, and at most the first line naming an error, never one that could carry any of those.
const SECRETISH = /token|pair|#|[▀▄█]/i;
const explained = (why, printed) => {
  const error = printed
    .split(/\r?\n/)
    .find((line) => /\b[A-Z]\w*Error: /.test(line) && !SECRETISH.test(line));
  return error === undefined ? why : `${why}: ${error.trim().slice(0, 300)}`;
};

// Ultra's deploy job runs check-dist with a zone's own variables set (INVAPP_HOME, INVAPP_ZONE, …): the server started
// here must never take one, or it would run in, or as, that zone. PATH and the rest pass through.
const outsideAnyZone = (env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:INVAPP|T3CODE)_/.test(name)));

/**
 * Whether the server in `dist` answers and is still running `settleMs` after it first did: `{ ok, said }`, where
 * `said` is why not and the end of what it printed.
 */
export async function startsAndStaysUp(dist, { timeoutMs = 90_000, settleMs = 5_000 } = {}) {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-start-"));
  const port = await freePort();
  let printed = "";
  let exited = null;
  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      NodePath.join(dist, "bin.mjs"),
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
      "--base-dir",
      NodePath.join(scratch, "base"),
    ],
    {
      env: {
        ...outsideAnyZone(process.env),
        HOME: NodePath.join(scratch, "home"),
        DO_NOT_TRACK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so stopping it stops what it started.
      detached: true,
    },
  );
  const keep = (chunk) => (printed = (printed + chunk).slice(-4_000));
  server.stdout.on("data", keep);
  server.stderr.on("data", keep);
  server.once("exit", (code, signal) => (exited = signal ?? code));
  // Any HTTP answer under 500 from `/` is a server up: the check needs no route a build might serve differently, and a
  // request of its own (no agent, so no proxy this process has) that only ever reaches loopback.
  const answers = () =>
    new Promise((resolve) => {
      const request = NodeHttp.get(
        { host: "127.0.0.1", port, path: "/", agent: false, timeout: 2_000 },
        (response) => {
          response.resume();
          resolve(response.statusCode !== undefined && response.statusCode < 500);
        },
      );
      request.once("timeout", () => request.destroy());
      request.once("error", () => resolve(false));
    });
  const verdict = async () => {
    const until = Date.now() + timeoutMs;
    while (!(await answers())) {
      if (exited !== null) return `it exited (${exited}) before it answered`;
      if (Date.now() > until) return `it didn't answer in ${timeoutMs / 1000} s`;
      await pause(250);
    }
    await pause(settleMs);
    if (exited !== null) return `it answered, then exited (${exited})`;
    if (!(await answers())) return "it answered, then stopped answering";
    return null;
  };
  try {
    const why = await verdict();
    return { ok: why === null, said: why === null ? "" : explained(why, printed) };
  } finally {
    if (exited === null) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {}
      for (let waited = 0; exited === null && waited < 10_000; waited += 100) await pause(100);
    }
    // What the server started is in its group, and may outlive it: stop all of it before its home goes.
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {}
    await pause(200);
    try {
      NodeFS.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A scratch folder left in the temp dir costs nothing; a thrown cleanup would hide the verdict.
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { ok, said } = await startsAndStaysUp(process.argv[2]);
  console.log(ok ? "starts" : `doesn't stay up: ${said}`);
  process.exit(ok ? 0 : 1);
}
