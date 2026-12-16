// Run: node --test fork/check-dist.test.ts
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const CHECK = NodePath.join(import.meta.dirname, "check-dist.mjs");

/** check-dist.mjs over a folder holding one bundle file with `text`: its exit code and what it printed. */
function look(text: string): { readonly status: number | null; readonly said: string } {
  const dist = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-"));
  try {
    NodeFS.writeFileSync(NodePath.join(dist, "index.js"), text);
    const run = NodeChildProcess.spawnSync(process.execPath, [CHECK, dist], { encoding: "utf8" });
    return { status: run.status, said: run.stdout };
  } finally {
    NodeFS.rmSync(dist, { recursive: true, force: true });
  }
}

NodeTest.test("a bundle with no telemetry host is clean", () => {
  const { status, said } = look('fetch("http://127.0.0.1:7480/api/health");');
  NodeAssert.equal(status, 0, said);
});

// Where the analytics, crash and tracing SDKs a sync could bring in send what they collect.
for (const host of [
  "o450.ingest.sentry.io",
  "o450.ingest.us.sentry.io",
  "us.i.posthog.com",
  "api-js.mixpanel.com",
  "api2.amplitude.com",
  "api.segment.io",
  "cdn.segment.com",
  "notify.bugsnag.com",
  "sessions.bugsnag.com",
  "browser-intake-datadoghq.com",
  "www.google-analytics.com",
  "www.googletagmanager.com",
]) {
  NodeTest.test(`a bundle that sends to ${host} fails`, () => {
    const { status, said } = look(`navigator.sendBeacon("https://${host}/e", body);`);
    NodeAssert.equal(status, 1, said);
    NodeAssert.match(said, /^host\t/m);
  });
}

// Ultra's build user is walled off loopback, so its build asks for the start check in a bwrap network of its own.
const serverDist = () => {
  const dist = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-server-"));
  NodeFS.writeFileSync(
    NodePath.join(dist, "bin.mjs"),
    'import * as NodeHttp from "node:http";\nconst port = Number(process.argv[process.argv.indexOf("--port") + 1]);\nNodeHttp.createServer((q, r) => r.end("{}")).listen(port, "127.0.0.1");\n',
  );
  return dist;
};

NodeTest.test(
  "--own-loopback runs the start check through bwrap's own network, as tests.sh does",
  () => {
    const dist = serverDist();
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-bwrap-"));
    const called = NodePath.join(bin, "called");
    // A bwrap that notes its flags and runs what follows `--`, as the real one would inside its namespace.
    NodeFS.writeFileSync(
      NodePath.join(bin, "bwrap"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(called)}\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
      { mode: 0o755 },
    );
    try {
      const run = NodeChildProcess.spawnSync(process.execPath, [CHECK, "--own-loopback", dist], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      NodeAssert.equal(run.status, 0, run.stdout);
      NodeAssert.match(run.stdout, /: starts$/m);
      const flags = NodeFS.readFileSync(called, "utf8").split("\n");
      for (const flag of ["--unshare-net", "--unshare-user", "--die-with-parent"])
        NodeAssert.ok(flags.includes(flag), `bwrap got ${flags.join(" ")}`);
    } finally {
      NodeFS.rmSync(dist, { recursive: true, force: true });
      NodeFS.rmSync(bin, { recursive: true, force: true });
    }
  },
);

NodeTest.test("--own-loopback with no bwrap fails, never passing unchecked", () => {
  const dist = serverDist();
  const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-nobwrap-"));
  NodeFS.symlinkSync(process.execPath, NodePath.join(bin, "node"));
  try {
    const run = NodeChildProcess.spawnSync(process.execPath, [CHECK, "--own-loopback", dist], {
      encoding: "utf8",
      env: { ...process.env, PATH: bin },
    });
    NodeAssert.equal(run.status, 1, run.stdout);
    NodeAssert.match(run.stdout, /bwrap can't make a network of its own here/);
  } finally {
    NodeFS.rmSync(dist, { recursive: true, force: true });
    NodeFS.rmSync(bin, { recursive: true, force: true });
  }
});
