// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- these tests drive disposable Python, Git and HTTP processes, and broker tokens expire against the guest wall clock.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  boundedRunScript,
  brokerTokenScript,
  prepareRemoteHost,
  checkRemoteHost,
  diskGuardScript,
  remotePreparationScript,
  sealWarmBase,
  type RemotePreparationInput,
  type RemotePreparationPort,
} from "./remotePreparation.ts";
import type { ProvisionPhase } from "./provisionTiming.ts";
import { commandLine } from "./config.ts";
import { warmSealHomePaths } from "./E2bProvisionRuntime.ts";

const roots: string[] = [];
const pids = new Set<number>();
const sha256 = (value: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const localPort: RemotePreparationPort = {
  executePython: ({ script, stdin }) =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn("python3", ["-c", script], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => (stdout += data));
      child.stderr.setEncoding("utf8").on("data", (data: string) => (stderr += data));
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
      child.stdin.end(stdin);
    }),
};

const fixtureCli = String.raw`
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const args = process.argv.slice(2);
const home = args[args.indexOf('--base-dir') + 1];
const root = path.dirname(path.dirname(home));
if (args[0] === 'auth') {
  if (fs.existsSync(path.join(root, 'fail-auth-once'))) {
    fs.unlinkSync(path.join(root, 'fail-auth-once'));
    process.exit(1);
  }
  fs.appendFileSync(path.join(root, 'issued'), 'issue\n');
  fs.appendFileSync(path.join(root, 'issued-by'), path.relative(root, process.argv[1]) + '\n');
  const ttl = args[args.indexOf('--ttl') + 1];
  const iat = Date.now();
  const exp = iat + Number(ttl.slice(0, -1)) * { m: 60000, h: 3600000, d: 86400000 }[ttl.slice(-1)];
  process.stdout.write(Buffer.from(JSON.stringify({ iat, exp })).toString('base64url') + '.test-private-broker');
} else if (args[0] === 'project') {
  fs.writeFileSync(path.join(root, 'project-add-args'), JSON.stringify(args));
  process.exit(fs.existsSync(path.join(root, 'fail-project-add')) ? 1 : 0);
} else {
  fs.appendFileSync(path.join(root, 'started'), 'start\n');
  fs.writeFileSync(path.join(root, 'usage-host-id'), process.env.T3CODE_USAGE_HOST_ID ?? '');
  const unexpired = (authorization) => {
    const match = /^Bearer ([\w-]+)\.test-private-broker$/.exec(authorization ?? '');
    return match !== null && JSON.parse(Buffer.from(match[1], 'base64url').toString()).exp > Date.now();
  };
  fs.writeFileSync(path.join(root, 'auto-bootstrap'), JSON.stringify({ flag: args.includes('--auto-bootstrap-project-from-cwd'), env: process.env.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD ?? null }));
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/.well-known/t3/environment') {
      response.end(JSON.stringify({ environmentId: fs.existsSync(path.join(root, 'wrong-environment')) ? 'another-environment' : fs.readFileSync(path.join(home, 'userdata/environment-id'), 'utf8').trim() }));
    } else if (request.url === '/api/auth/session') {
      response.end(JSON.stringify({ authenticated: unexpired(request.headers.authorization) && !fs.existsSync(path.join(root, 'deny-auth')), sessionMethod: 'bearer-access-token', scopes: ['access:write'] }));
    } else if (request.url === '/stop') {
      response.end('stopped');
      server.close();
    } else {
      response.end('{}');
    }
  });
  server.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
}
`;

/** An hour-long broker token issued in 2000, long expired on the guest's clock. */
const expiredBroker = () => {
  const issuedAt = Date.parse("2000-01-01T00:00:00.000Z");
  return `${Buffer.from(JSON.stringify({ iat: issuedAt, exp: issuedAt + 3_600_000 })).toString("base64url")}.test-private-broker`;
};

/** What a pairing mint runs on the guest before it asks the server for a grant. */
const brokerToken = (root: string, proc = "/proc") =>
  localPort.executePython({
    script: `import base64,contextlib,fcntl,json,os,pathlib,subprocess,sys,time\n${brokerTokenScript}\nspec=json.load(sys.stdin)\nprint(broker_token(pathlib.Path(spec['root']), spec['proc']))`,
    stdin: JSON.stringify({ root, proc }),
  });

async function fixture(install = false): Promise<RemotePreparationInput> {
  const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-preparation-"));
  roots.push(base);
  const repository = NodePath.join(base, "source");
  await NodeFSP.mkdir(repository);
  git(repository, "init", "-q");
  await NodeFSP.writeFile(NodePath.join(repository, "README.md"), "base\n");
  git(repository, "add", ".");
  git(
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const bundle = NodePath.join(base, "bundle");
  await NodeFSP.mkdir(bundle);
  await NodeFSP.writeFile(NodePath.join(bundle, "cli.mjs"), fixtureCli);
  if (install) {
    await NodeFSP.mkdir(NodePath.join(bundle, "dependency"));
    await NodeFSP.writeFile(
      NodePath.join(bundle, "dependency/package.json"),
      JSON.stringify({ name: "fixture-dependency", version: "1.0.0", main: "index.js" }),
    );
    await NodeFSP.writeFile(NodePath.join(bundle, "dependency/index.js"), "module.exports = 1;\n");
    await NodeFSP.writeFile(
      NodePath.join(bundle, "package.json"),
      JSON.stringify({
        name: "fixture-runtime",
        version: "1.0.0",
        type: "module",
        dependencies: { "fixture-dependency": "file:./dependency" },
      }),
    );
    NodeChildProcess.execFileSync(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: bundle, stdio: "ignore" },
    );
  }
  const archivePath = NodePath.join(base, "t3.tar");
  NodeChildProcess.execFileSync("tar", [
    "-cf",
    archivePath,
    "-C",
    bundle,
    ...(install ? ["."] : ["cli.mjs"]),
  ]);
  const port = await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("No test port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
  return {
    requestId: "repair-1",
    resourceIdentity: "local:test-host",
    requestHash: "a".repeat(64),
    preparationHash: "b".repeat(64),
    root: NodePath.join(base, "prepared"),
    repository: { url: repository, revision: git(repository, "rev-parse", "HEAD") },
    artifact: {
      archivePath,
      sha256: sha256(await NodeFSP.readFile(archivePath)),
      revision: "c".repeat(40),
      entrypoint: "cli.mjs",
      ...(install ? { install: "npm" as const } : {}),
    },
    runtimeExecutable: process.execPath,
    port,
    readinessTimeoutSeconds: 2,
    brokerTtl: "1h",
    files: [
      {
        scope: "workspace",
        destination: ".evidence/report.json",
        sha256: sha256("private evidence"),
        contentsBase64: Buffer.from("private evidence").toString("base64"),
      },
    ],
  };
}

/** A second runtime build whose entrypoint bytes differ, so its archive digest differs too. */
async function secondBuild(input: RemotePreparationInput) {
  const base = NodePath.dirname(input.artifact.archivePath);
  const bundle = NodePath.join(base, "bundle-v2");
  await NodeFSP.mkdir(bundle);
  await NodeFSP.writeFile(NodePath.join(bundle, "cli.mjs"), `${fixtureCli}\n// build two\n`);
  const archivePath = NodePath.join(base, "t3-v2.tar");
  NodeChildProcess.execFileSync("tar", ["-cf", archivePath, "-C", bundle, "cli.mjs"]);
  return {
    archivePath,
    sha256: sha256(await NodeFSP.readFile(archivePath)),
    revision: "e".repeat(40),
    entrypoint: "cli.mjs",
  };
}

// The guest waits for the old server to release its lock before answering, so
// by the time prepareRemoteHost resolves the previous pid is already gone.
function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

afterEach(async () => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* The test may have stopped its child already. */
    }
  }
  pids.clear();
  for (const root of roots.splice(0)) await NodeFSP.rm(root, { recursive: true, force: true });
});

describe("remote preparation subprocess", () => {
  it("installs runtime dependencies on the target host before starting", async () => {
    const input = await fixture(true);
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    expect(
      await NodeFSP.readFile(
        NodePath.join(input.root, "artifact/node_modules/fixture-dependency/package.json"),
        "utf8",
      ),
    ).toContain('"fixture-dependency"');
    const journal = JSON.parse(
      await NodeFSP.readFile(NodePath.join(input.root, "preparation.json"), "utf8"),
    );
    expect(journal.artifactLinks["node_modules/fixture-dependency"]).toBe("../dependency");
    expect((await prepareRemoteHost(localPort, input)).serverPid).toBe(ready.serverPid);
  });

  it("reports how long each remote step took and skips the clone once the workspace exists", async () => {
    const input = await fixture();
    const first: ProvisionPhase[] = [];
    const ready = await prepareRemoteHost(localPort, input, (phase) => {
      first.push(phase);
    });
    pids.add(ready.serverPid);
    expect(first.map((phase) => phase.phase)).toEqual(
      expect.arrayContaining([
        "remote.repositoryClone",
        "remote.serverStart",
        "remote.brokerToken",
      ]),
    );
    expect(first.every((phase) => typeof phase.durationMs === "number")).toBe(true);
    expect(
      JSON.parse(await NodeFSP.readFile(NodePath.join(input.root, "project-add-args"), "utf8")),
    ).toEqual([
      "project",
      "add",
      "--base-dir",
      expect.any(String),
      "--title",
      "source",
      ready.projectDir,
    ]);
    const converged: ProvisionPhase[] = [];
    await prepareRemoteHost(localPort, input, (phase) => {
      converged.push(phase);
    });
    expect(converged.map((phase) => phase.phase)).toContain("remote.projectAdd");
    expect(converged.map((phase) => phase.phase)).not.toContain("remote.repositoryClone");
  });

  it("runs the repository's setup in the checkout before the server answers", async () => {
    const input = await fixture();
    const prepared: RemotePreparationInput = {
      ...input,
      prepareCommands: ["pwd > prepared-in.txt", "echo toolchain > toolchain.txt"],
    };
    const ready = await prepareRemoteHost(localPort, prepared);
    pids.add(ready.serverPid);
    // Setup belongs to the checkout, not the isolated home: a repository's
    // install command means nothing anywhere else.
    expect(
      (await NodeFSP.readFile(NodePath.join(ready.projectDir, "prepared-in.txt"), "utf8")).trim(),
    ).toBe(await NodeFSP.realpath(ready.projectDir));
    expect(await NodeFSP.readFile(NodePath.join(ready.projectDir, "toolchain.txt"), "utf8")).toBe(
      "toolchain\n",
    );
  });

  it("runs the manager's current setup on a root frozen with other commands, with its variables", async () => {
    const input = {
      ...(await fixture()),
      prepareCommands: ["echo frozen > setup.txt"],
      prepareEnvironment: [{ name: "MIND_KEY", value: "frozen" }],
    };
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const again = await prepareRemoteHost(localPort, {
      ...input,
      setup: {
        commands: ['printf "%s %s" "$MIND_KEY" "$HOME" > setup.txt'],
        environment: [{ name: "MIND_KEY", value: "from-the-manager" }],
      },
    });
    expect([
      again.environmentId,
      again.refreshError,
      await NodeFSP.readFile(NodePath.join(first.projectDir, "setup.txt"), "utf8"),
    ]).toEqual([
      first.environmentId,
      null,
      `from-the-manager ${NodePath.join(input.root, "home")}`,
    ]);
  });

  it("refuses to call a box ready when its setup failed, on every retry", async () => {
    const input = { ...(await fixture()), prepareCommands: ["exit 3", "touch ../ran-after"] };
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow(/Preparation command failed/);
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow(/Preparation command failed/);
    await expect(NodeFSP.access(NodePath.join(input.root, "ran-after"))).rejects.toThrow();
  });

  const restoreOntoNewBox = async (root: string, port: number, pid: number) => {
    await fetch(`http://127.0.0.1:${port}/stop`);
    await localPort.executePython({
      script:
        "import fcntl,sys\nwith open(sys.stdin.read(), 'a') as lock: fcntl.flock(lock, fcntl.LOCK_EX)",
      stdin: NodePath.join(root, "server.lock"),
    });
    pids.delete(pid);
    await NodeFSP.rm(NodePath.join(root, "server.json"));
  };
  const dropPreparedFlag = async (root: string) => {
    const journal = NodePath.join(root, "preparation.json");
    const { prepared: _, ...older } = JSON.parse(await NodeFSP.readFile(journal, "utf8"));
    await NodeFSP.writeFile(journal, JSON.stringify(older));
  };

  it.each([
    ["it prepared", async () => {}],
    ["an older build prepared", dropPreparedFlag],
    ["a new box restored from", restoreOntoNewBox],
    [
      "an older build prepared, restored onto a new box from a snapshot without server.json,",
      async (root: string, port: number, pid: number) => {
        await dropPreparedFlag(root);
        await restoreOntoNewBox(root, port, pid);
        await NodeFSP.writeFile(NodePath.join(root, "home/.t3/userdata/statev2.sqlite"), "");
      },
    ],
  ] as const)(
    "upgrades a root %s whose setup now fails, reporting the failure",
    async (_, earlier) => {
      const input = {
        ...(await fixture()),
        prepareCommands: ["test ! -e ../setup-broken || { echo setup broke >&2; exit 3; }"],
      };
      const first = await prepareRemoteHost(localPort, input);
      pids.add(first.serverPid);
      await earlier(input.root, input.port, first.serverPid);
      await NodeFSP.writeFile(NodePath.join(input.root, "setup-broken"), "");
      const runtime = await secondBuild(input);
      const upgraded = await prepareRemoteHost(localPort, { ...input, runtime });
      pids.add(upgraded.serverPid);
      expect([upgraded.artifactSha256, upgraded.environmentId, upgraded.refreshError]).toEqual([
        runtime.sha256,
        first.environmentId,
        "Preparation command failed: setup broke",
      ]);
      expect(exited(first.serverPid)).toBe(true);
    },
  );

  it("keeps running a prepared root's setup past a failing command and tells the chat where to look", async () => {
    const broken = (name: string) =>
      `test ! -e ../setup-broken || { echo ${name} broke >&2; exit 3; }`;
    const input = {
      ...(await fixture()),
      prepareCommands: [broken("deps"), "echo ran >> ../services-started", broken("seed")],
    };
    const failureLog = NodePath.join(input.root, "home/.t3/setup-failure.log");
    pids.add((await prepareRemoteHost(localPort, input)).serverPid);
    await NodeFSP.writeFile(NodePath.join(input.root, "setup-broken"), "");
    const reopened = await prepareRemoteHost(localPort, input);
    expect(reopened.refreshError).toBe(
      "Preparation command failed: deps broke\nPreparation command failed: seed broke",
    );
    expect(await NodeFSP.readFile(NodePath.join(input.root, "services-started"), "utf8")).toBe(
      "ran\nran\n",
    );
    expect(await NodeFSP.readFile(failureLog, "utf8")).toBe(
      `Preparation command failed: deps broke\n$ ${broken("deps")}\n\n` +
        `Preparation command failed: seed broke\n$ ${broken("seed")}\n\n`,
    );
    await NodeFSP.rm(NodePath.join(input.root, "setup-broken"));
    expect((await prepareRemoteHost(localPort, input)).refreshError).toBeNull();
    await expect(NodeFSP.access(failureLog)).rejects.toThrow();
  });

  it("gives the repository's setup the operator's shell environment, which may change between opens", async () => {
    const input = {
      ...(await fixture()),
      prepareCommands: ['printf %s "$MIND_BEDROCK_AUTH_URL" > ../setup-saw'],
    };
    const seen = () => NodeFSP.readFile(NodePath.join(input.root, "setup-saw"), "utf8");
    const withValue = (value: string) => ({
      ...input,
      prepareEnvironment: [{ name: "MIND_BEDROCK_AUTH_URL", value }],
    });
    pids.add((await prepareRemoteHost(localPort, withValue("https://auth.one"))).serverPid);
    expect(await seen()).toBe("https://auth.one");
    await prepareRemoteHost(localPort, withValue("https://auth.two"));
    expect(await seen()).toBe("https://auth.two");
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        prepareEnvironment: [{ name: "HOME", value: "/elsewhere" }],
      }),
    ).rejects.toThrow(/Invalid prepare environment/);
  });

  it("keeps the operator's environment values out of everything a failed setup reports", async () => {
    const secret = "sk-bedrock-0123456789";
    const prepareEnvironment = [{ name: "MIND_KEY", value: secret }];
    const leak = 'echo "key $MIND_KEY rejected" >&2; exit 3';
    const reopening = await fixture();
    pids.add((await prepareRemoteHost(localPort, reopening)).serverPid);
    const reopened = await prepareRemoteHost(localPort, {
      ...reopening,
      setup: { commands: [leak], environment: prepareEnvironment },
    });
    expect(reopened.refreshError).toBe("Preparation command failed: key *** rejected");
    expect(
      await NodeFSP.readFile(NodePath.join(reopening.root, "home/.t3/setup-failure.log"), "utf8"),
    ).toBe(`Preparation command failed: key *** rejected\n$ ${leak}\n\n`);

    const fresh = { ...(await fixture()), prepareCommands: [leak], prepareEnvironment };
    const failure = await prepareRemoteHost(localPort, fresh).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failure).toContain("Preparation command failed: key *** rejected");
    expect(failure).not.toContain(secret);
  });

  it("reports a setup variable the manager could not read, by name, and runs setup without it", async () => {
    const input = { ...(await fixture()), prepareCommands: ["echo ran >> ../setup-ran"] };
    pids.add((await prepareRemoteHost(localPort, input)).serverPid);
    const reopened = await prepareRemoteHost(localPort, {
      ...input,
      setup: { commands: input.prepareCommands, environment: [], unreadable: ["MIND_KEY"] },
    });
    const warning = "Setup ran without MIND_KEY: its configured source could not be read";
    expect([
      reopened.refreshError,
      await NodeFSP.readFile(NodePath.join(input.root, "home/.t3/setup-failure.log"), "utf8"),
      await NodeFSP.readFile(NodePath.join(input.root, "setup-ran"), "utf8"),
    ]).toEqual([warning, `${warning}\n\n`, "ran\nran\n"]);
  });

  it("skips a prepared root's remaining setup once a command times out", async () => {
    const capped: RemotePreparationPort = {
      executePython: ({ script, stdin }) =>
        localPort.executePython({
          script: script.replace("PREPARE_COMMAND_SECONDS = 1800", "PREPARE_COMMAND_SECONDS = 1"),
          stdin,
        }),
    };
    const stall = "test ! -e ../setup-stalls || sleep 30";
    const input = {
      ...(await fixture()),
      prepareCommands: [stall, "echo ran >> ../after-stall"],
    };
    pids.add((await prepareRemoteHost(capped, input)).serverPid);
    await NodeFSP.writeFile(NodePath.join(input.root, "setup-stalls"), "");
    const reopened = await prepareRemoteHost(capped, input);
    expect(reopened.refreshError).toBe(
      `Preparation command timed out: sh -lc ${stall}\nSkipped the 1 setup command after it`,
    );
    expect(await NodeFSP.readFile(NodePath.join(input.root, "after-stall"), "utf8")).toBe("ran\n");
  });

  it("serializes concurrent retries and preserves agent commits, credentials and environment identity", async () => {
    const input = await fixture();
    const [first, concurrent] = await Promise.all([
      prepareRemoteHost(localPort, input),
      prepareRemoteHost(localPort, input),
    ]);
    pids.add(first.serverPid);
    expect(concurrent).toEqual(first);
    await NodeFSP.writeFile(NodePath.join(first.projectDir, "fix.txt"), "agent work");
    git(first.projectDir, "add", "fix.txt");
    git(
      first.projectDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fix",
    );
    await NodeFSP.writeFile(
      NodePath.join(first.projectDir, ".evidence/report.json"),
      "agent annotation",
    );
    const retry = await prepareRemoteHost(localPort, input);
    expect(retry.environmentId).toBe(first.environmentId);
    expect(retry.serverPid).toBe(first.serverPid);
    expect(retry.sourceRevision).toBe(input.repository?.revision);
    expect(retry.headRevision).toBe(git(first.projectDir, "rev-parse", "HEAD"));
    expect(retry.headRevision).not.toBe(retry.sourceRevision);
    expect(
      await NodeFSP.readFile(NodePath.join(first.projectDir, ".evidence/report.json"), "utf8"),
    ).toBe("agent annotation");
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
    expect(await NodeFSP.readFile(NodePath.join(input.root, "issued"), "utf8")).toBe("issue\n");
    expect((await NodeFSP.stat(first.brokerCredentialPath)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(retry)).not.toContain("test-private-broker");
    expect(
      await NodeFSP.readFile(NodePath.join(input.root, "preparation.json"), "utf8"),
    ).not.toContain("private evidence");
  });

  it("resumes an incomplete preparation without resetting the checkout", async () => {
    const input = await fixture();
    await NodeFSP.mkdir(input.root, { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(input.root, "fail-auth-once"), "1");
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow("Remote preparation failed");
    await NodeFSP.writeFile(NodePath.join(input.root, "workspace/unfinished.txt"), "keep");
    const id = await NodeFSP.readFile(
      NodePath.join(input.root, "home/.t3/userdata/environment-id"),
      "utf8",
    );
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    expect(ready.environmentId).toBe(id.trim());
    expect(await NodeFSP.readFile(NodePath.join(ready.projectDir, "unfinished.txt"), "utf8")).toBe(
      "keep",
    );
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("rejects changed intent and changed installed artifacts", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    await expect(
      prepareRemoteHost(localPort, { ...input, requestHash: "d".repeat(64) }),
    ).rejects.toThrow();
    // The build to converge to is runtime state, not identity: a journal
    // written before the field existed still matches.
    expect(
      (await prepareRemoteHost(localPort, { ...input, runtime: input.artifact })).serverPid,
    ).toBe(ready.serverPid);
    await NodeFSP.writeFile(NodePath.join(input.root, "artifact/cli.mjs"), "changed");
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow();
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("upgrades the running server to a new build and keeps the home data", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const marker = NodePath.join(input.root, "home/.t3/userdata/marker.txt");
    await NodeFSP.writeFile(marker, "threads live here");
    const runtime = await secondBuild(input);
    const phases: ProvisionPhase[] = [];
    const upgraded = await prepareRemoteHost(localPort, { ...input, runtime }, (phase) => {
      phases.push(phase);
    });
    pids.add(upgraded.serverPid);
    expect(upgraded.serverPid).not.toBe(first.serverPid);
    expect(upgraded.artifactSha256).toBe(runtime.sha256);
    expect(upgraded.t3Revision).toBe(runtime.revision);
    expect(upgraded.environmentId).toBe(first.environmentId);
    expect(phases.map((phase) => phase.phase)).toContain("remote.serverStart");
    expect(exited(first.serverPid)).toBe(true);
    expect(await NodeFSP.readFile(marker, "utf8")).toBe("threads live here");
    expect(
      await NodeFSP.readFile(
        NodePath.join(input.root, "runtime", runtime.sha256, "cli.mjs"),
        "utf8",
      ),
    ).toBe(`${fixtureCli}\n// build two\n`);
    expect(await NodeFSP.readFile(NodePath.join(input.root, "artifact/cli.mjs"), "utf8")).toBe(
      fixtureCli,
    );
    expect(
      JSON.parse(await NodeFSP.readFile(NodePath.join(input.root, "server.json"), "utf8")),
    ).toMatchObject({
      pid: upgraded.serverPid,
      sha256: runtime.sha256,
      revision: runtime.revision,
    });

    const again: ProvisionPhase[] = [];
    const converged = await prepareRemoteHost(localPort, { ...input, runtime }, (phase) => {
      again.push(phase);
    });
    expect(converged.serverPid).toBe(upgraded.serverPid);
    expect(again.map((phase) => phase.phase)).not.toContain("remote.serverStart");
  });

  it("requires authenticated readiness, even when the server answers HTTP 200", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    await NodeFSP.writeFile(NodePath.join(input.root, "deny-auth"), "1");
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow();
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("renews an expired broker token instead of failing readiness", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const expired = expiredBroker();
    await NodeFSP.writeFile(first.brokerCredentialPath, expired);

    const renewed = await prepareRemoteHost(localPort, input);
    const token = await NodeFSP.readFile(renewed.brokerCredentialPath, "utf8");
    const claims = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString());
    const session = await fetch(`http://127.0.0.1:${input.port}/api/auth/session`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect({
      serverPid: renewed.serverPid,
      issued: await NodeFSP.readFile(NodePath.join(input.root, "issued"), "utf8"),
      lifetimeMs: claims.exp - claims.iat,
      replaced: token !== expired,
      mode: (await NodeFSP.stat(renewed.brokerCredentialPath)).mode & 0o777,
      authenticated: ((await session.json()) as { authenticated: boolean }).authenticated,
    }).toEqual({
      serverPid: first.serverPid,
      issued: "issue\nissue\n",
      lifetimeMs: 3_600_000,
      replaced: true,
      mode: 0o600,
      authenticated: true,
    });
  });

  it("renews with the build that is serving, and names the new build only once it serves", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    await NodeFSP.writeFile(first.brokerCredentialPath, expiredBroker());
    const runtime = await secondBuild(input);
    const upgraded = await prepareRemoteHost(localPort, { ...input, runtime });
    pids.add(upgraded.serverPid);
    await NodeFSP.writeFile(upgraded.brokerCredentialPath, expiredBroker());
    const minted = await brokerToken(input.root);
    expect({
      exitCode: minted.exitCode,
      issuedBy: await NodeFSP.readFile(NodePath.join(input.root, "issued-by"), "utf8"),
    }).toEqual({
      exitCode: 0,
      issuedBy: `artifact/cli.mjs\nartifact/cli.mjs\nruntime/${runtime.sha256}/cli.mjs\n`,
    });
  });

  it("renews with the build a failed upgrade left serving", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const runtime = await secondBuild(input);
    await NodeFSP.writeFile(NodePath.join(input.root, "fail-project-add"), "1");
    await expect(prepareRemoteHost(localPort, { ...input, runtime })).rejects.toThrow(
      "Could not add the workspace as a project",
    );
    const serving = JSON.parse(
      await NodeFSP.readFile(NodePath.join(input.root, "server.json"), "utf8"),
    );
    pids.add(serving.pid);
    await NodeFSP.writeFile(first.brokerCredentialPath, expiredBroker());
    const minted = await brokerToken(input.root);
    expect({
      exitCode: minted.exitCode,
      serving: serving.sha256,
      issuedBy: await NodeFSP.readFile(NodePath.join(input.root, "issued-by"), "utf8"),
    }).toEqual({
      exitCode: 0,
      serving: runtime.sha256,
      issuedBy: `artifact/cli.mjs\nruntime/${runtime.sha256}/cli.mjs\n`,
    });
  });

  it("renews with the requested build when that build is already serving without a recorded recipe", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    // What a root prepared before renewal looks like: no recipe beside its running server.
    const forget = async () => {
      for (const name of ["server.json", "preparation.json"]) {
        const path = NodePath.join(input.root, name);
        const recorded = JSON.parse(await NodeFSP.readFile(path, "utf8"));
        delete recorded.brokerIssue;
        await NodeFSP.writeFile(path, JSON.stringify(recorded));
      }
    };
    await forget();
    await NodeFSP.writeFile(first.brokerCredentialPath, expiredBroker());
    const expired = await prepareRemoteHost(localPort, input);
    await forget();
    await NodeFSP.rm(first.brokerCredentialPath);
    const missing = await prepareRemoteHost(localPort, input);
    expect({
      serverPids: [expired.serverPid, missing.serverPid],
      issued: await NodeFSP.readFile(NodePath.join(input.root, "issued"), "utf8"),
    }).toEqual({
      serverPids: [first.serverPid, first.serverPid],
      issued: "issue\nissue\nissue\n",
    });
  });

  /** A root prepared before its server recorded a recipe, whose server /proc describes. */
  async function legacyRoot(serverHome?: string) {
    const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-broker-"));
    roots.push(base);
    const root = NodePath.join(base, "root");
    const t3home = NodePath.join(root, "home/.t3");
    const workspace = NodePath.join(root, "workspace");
    await NodeFSP.mkdir(t3home, { recursive: true });
    await NodeFSP.mkdir(workspace);
    const cli = NodePath.join(base, "cli.mjs");
    const issuedWith = NodePath.join(base, "issued-with");
    await NodeFSP.writeFile(
      cli,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(issuedWith)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), marker: process.env.SERVER_MARKER ?? null }));\nprocess.stdout.write('renewed-broker');\n`,
    );
    const expired = expiredBroker();
    await NodeFSP.writeFile(NodePath.join(root, "broker-token"), expired);
    await NodeFSP.writeFile(
      NodePath.join(root, "server.json"),
      JSON.stringify({ pid: 4242, sha256: "d".repeat(64), revision: "c".repeat(40) }),
    );
    const proc = NodePath.join(base, "proc");
    await NodeFSP.mkdir(NodePath.join(proc, "4242"), { recursive: true });
    const nul = (entries: string[]) => `${entries.join("\0")}\0`;
    await NodeFSP.writeFile(
      NodePath.join(proc, "4242/cmdline"),
      nul([
        process.execPath,
        cli,
        "start",
        "--base-dir",
        serverHome ?? t3home,
        "--no-browser",
        "--port",
        "1",
        workspace,
      ]),
    );
    await NodeFSP.writeFile(
      NodePath.join(proc, "4242/environ"),
      nul([`PATH=${process.env.PATH ?? ""}`, "SERVER_MARKER=from-server"]),
    );
    await NodeFSP.symlink(workspace, NodePath.join(proc, "4242/cwd"));
    return { root, t3home, workspace, proc, issuedWith, expired };
  }

  it("renews a root prepared before renewal existed with its running server's CLI", async () => {
    const legacy = await legacyRoot();
    const minted = await brokerToken(legacy.root, legacy.proc);
    expect({
      stdout: minted.stdout,
      issuedWith: JSON.parse(await NodeFSP.readFile(legacy.issuedWith, "utf8")),
      stored: await NodeFSP.readFile(NodePath.join(legacy.root, "broker-token"), "utf8"),
      mode: (await NodeFSP.stat(NodePath.join(legacy.root, "broker-token"))).mode & 0o777,
    }).toEqual({
      stdout: "renewed-broker\n",
      issuedWith: {
        args: [
          "auth",
          "session",
          "issue",
          "--base-dir",
          legacy.t3home,
          "--ttl",
          "7d",
          "--subject",
          "provision-broker",
          "--token-only",
        ],
        cwd: await NodeFSP.realpath(legacy.workspace),
        marker: "from-server",
      },
      stored: "renewed-broker",
      mode: 0o600,
    });
  });

  it("never renews through a recycled pid that serves another root", async () => {
    const legacy = await legacyRoot("/elsewhere/home/.t3");
    const minted = await brokerToken(legacy.root, legacy.proc);
    expect({
      stdout: minted.stdout,
      ran: await NodeFSP.access(legacy.issuedWith).then(
        () => true,
        () => false,
      ),
      stored: await NodeFSP.readFile(NodePath.join(legacy.root, "broker-token"), "utf8"),
    }).toEqual({ stdout: `${legacy.expired}\n`, ran: false, stored: legacy.expired });
  });

  it("recovers a lost readiness response and restarts an exited owned server", async () => {
    const input = await fixture();
    const lostResponse: RemotePreparationPort = {
      executePython: async (request) => {
        await localPort.executePython(request);
        throw new Error("Transport disconnected after completion");
      },
    };
    await expect(prepareRemoteHost(lostResponse, input)).rejects.toThrow("Transport disconnected");
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const response = await fetch(`http://127.0.0.1:${input.port}/stop`);
    expect(await response.text()).toBe("stopped");
    const released = await localPort.executePython({
      script:
        "import fcntl,sys\nwith open(sys.stdin.read(), 'a') as lock: fcntl.flock(lock, fcntl.LOCK_EX)",
      stdin: NodePath.join(input.root, "server.lock"),
    });
    expect(released.exitCode).toBe(0);
    pids.delete(first.serverPid);
    const restarted = await prepareRemoteHost(localPort, input);
    pids.add(restarted.serverPid);
    expect(restarted.environmentId).toBe(first.environmentId);
    expect(restarted.serverPid).not.toBe(first.serverPid);
    expect(await NodeFSP.readFile(NodePath.join(input.root, "issued"), "utf8")).toBe("issue\n");
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe(
      "start\nstart\n",
    );
  });

  it("starts a background setup command without waiting for it, and again once the server is gone", async () => {
    const input = await fixture();
    // The service answers one request through these, so a preparation that waited on it would hang.
    const gate = NodePath.join(NodePath.dirname(input.root), "gate");
    const reply = NodePath.join(NodePath.dirname(input.root), "reply");
    NodeChildProcess.execFileSync("mkfifo", [gate, reply]);
    const service = async (request: string) =>
      (await Promise.all([NodeFSP.writeFile(gate, request), NodeFSP.readFile(reply, "utf8")]))[1];
    const prepared: RemotePreparationInput = {
      ...input,
      setup: {
        commands: [commandLine({ command: `cat ${gate} > ${reply}`, background: true })],
        environment: [],
      },
    };
    const first = await prepareRemoteHost(localPort, prepared);
    pids.add(first.serverPid);
    const before = await service("first boot");
    // A box booted fresh from its disk has no server, so its resume prepares it again.
    await fetch(`http://127.0.0.1:${input.port}/stop`);
    await localPort.executePython({
      script:
        "import fcntl,sys\nwith open(sys.stdin.read(), 'a') as lock: fcntl.flock(lock, fcntl.LOCK_EX)",
      stdin: NodePath.join(input.root, "server.lock"),
    });
    pids.delete(first.serverPid);
    const again = await prepareRemoteHost(localPort, prepared);
    pids.add(again.serverPid);
    expect([before, await service("fresh boot")]).toEqual(["first boot", "fresh boot"]);
  });

  it("tells a resume whether the box's server still answers, without starting one", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect(await (await fetch(`http://127.0.0.1:${input.port}/stop`)).text()).toBe("stopped");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: false,
    });
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("finds a box that slept past its broker token's lifetime still serving, renewing the token", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    await NodeFSP.writeFile(ready.brokerCredentialPath, expiredBroker());
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect({
      issued: await NodeFSP.readFile(NodePath.join(input.root, "issued"), "utf8"),
      started: await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8"),
    }).toEqual({ issued: "issue\nissue\n", started: "start\n" });
  });

  it("refuses an archive whose content does not match the pinned digest", async () => {
    const input = await fixture();
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        artifact: { ...input.artifact, sha256: "0".repeat(64) },
      }),
    ).rejects.toThrow();
    await expect(NodeFSP.stat(NodePath.join(input.root, "started"))).rejects.toThrow();
  });

  it("recovers the preparation lock after its previous process crashes", async () => {
    const input = await fixture();
    await NodeFSP.mkdir(input.root, { mode: 0o700 });
    const child = NodeChildProcess.spawn("python3", [
      "-c",
      "import fcntl,sys\nwith open(sys.argv[1], 'a') as lock:\n fcntl.flock(lock, fcntl.LOCK_EX)\n print('locked', flush=True)\n sys.stdin.read()",
      NodePath.join(input.root, "prepare.lock"),
    ]);
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    const preparation = prepareRemoteHost(localPort, input);
    child.kill("SIGKILL");
    const ready = await preparation;
    pids.add(ready.serverPid);
    expect(ready.sourceRevision).toBe(input.repository?.revision);
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("names the guest's usage after its provision request", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    expect(await NodeFSP.readFile(NodePath.join(input.root, "usage-host-id"), "utf8")).toBe(
      "repair-1",
    );
  });

  it("starts the guest without its own startup thread, and adds the checkout as the project", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    expect(
      JSON.parse(await NodeFSP.readFile(NodePath.join(input.root, "auto-bootstrap"), "utf8")),
    ).toEqual({ flag: false, env: "0" });
    const added = JSON.parse(
      await NodeFSP.readFile(NodePath.join(input.root, "project-add-args"), "utf8"),
    ) as string[];
    expect(added.slice(0, 1).concat(added.slice(-3))).toEqual([
      "project",
      "--title",
      "source",
      ready.projectDir,
    ]);
  });

  it("rejects a responding server with a different environment identity", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, input);
    pids.add(ready.serverPid);
    await NodeFSP.writeFile(NodePath.join(input.root, "wrong-environment"), "1");
    await expect(prepareRemoteHost(localPort, input)).rejects.toThrow();
    expect(await NodeFSP.readFile(NodePath.join(input.root, "started"), "utf8")).toBe("start\n");
  });

  it("preserves an empty workspace when no repository was requested", async () => {
    const input = { ...(await fixture()), repository: null };
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    await NodeFSP.writeFile(NodePath.join(first.projectDir, "work.txt"), "keep");
    const retry = await prepareRemoteHost(localPort, input);
    expect(retry.sourceRevision).toBeNull();
    expect(retry.headRevision).toBe(first.headRevision);
    expect(retry.environmentId).toBe(first.environmentId);
    expect(await NodeFSP.readFile(NodePath.join(first.projectDir, "work.txt"), "utf8")).toBe(
      "keep",
    );
  });

  it("closes stdin and disables git prompts so a private clone cannot hang the preparer", () => {
    expect(remotePreparationScript).toContain("stdin=subprocess.DEVNULL");
    expect(remotePreparationScript).toContain("'GIT_TERMINAL_PROMPT': '0'");
    expect(remotePreparationScript).toContain("except subprocess.TimeoutExpired");
  });

  it("fetches the workspace as a shallow clone of the one requested commit", () => {
    expect(remotePreparationScript).toContain("'protocol.version=2'");
    expect(remotePreparationScript).toContain("'--depth=1'");
    expect(remotePreparationScript).toContain("'GIT_LFS_SKIP_SMUDGE': '1'");
  });

  it("rebuilds native runtime addons with node-gyp 11 instead of the Node 24-incompatible default", () => {
    expect(remotePreparationScript).toContain("'node-gyp@11'");
    expect(remotePreparationScript).toContain("'build-essential'");
    expect(remotePreparationScript).toContain("hasInstallScript");
    expect(remotePreparationScript).toContain("npm_config_nodedir");
    expect(remotePreparationScript).toContain("node.h");
  });

  it("builds native addons without downloading node-gyp when npm bundles a new enough one", async () => {
    const input = await fixture();
    const base = NodePath.dirname(input.artifact.archivePath);
    const bundle = NodePath.join(base, "native");
    await NodeFSP.mkdir(NodePath.join(bundle, "addon"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(bundle, "cli.mjs"), fixtureCli);
    await NodeFSP.writeFile(
      NodePath.join(bundle, "addon/package.json"),
      JSON.stringify({
        name: "fixture-addon",
        version: "1.0.0",
        scripts: {
          install:
            "node -e \"require('fs').writeFileSync(require('path').join(process.env.INIT_CWD, 'addon-built'), 'yes')\"",
        },
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(bundle, "package.json"),
      JSON.stringify({
        name: "fixture-runtime",
        version: "1.0.0",
        type: "module",
        dependencies: { "fixture-addon": "file:./addon" },
      }),
    );
    NodeChildProcess.execFileSync(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: bundle, stdio: "ignore" },
    );
    const archivePath = NodePath.join(base, "native.tar");
    NodeChildProcess.execFileSync("tar", ["-cf", archivePath, "-C", bundle, "."]);
    const tmpdir = NodePath.join(base, "tmp");
    await NodeFSP.mkdir(tmpdir);
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpdir;
    try {
      const ready = await prepareRemoteHost(localPort, {
        ...input,
        artifact: {
          ...input.artifact,
          archivePath,
          sha256: sha256(await NodeFSP.readFile(archivePath)),
          install: "npm",
        },
      });
      pids.add(ready.serverPid);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
    expect(await NodeFSP.readFile(NodePath.join(input.root, "artifact/addon-built"), "utf8")).toBe(
      "yes",
    );
    expect(await NodeFSP.readdir(tmpdir)).not.toContain("t3-node-gyp");
  });

  it("extracts contained relative artifact symlinks", async () => {
    const input = await fixture();
    const unpacked = NodePath.join(NodePath.dirname(input.artifact.archivePath), "with-link");
    await NodeFSP.mkdir(unpacked);
    NodeChildProcess.execFileSync("tar", ["-xf", input.artifact.archivePath, "-C", unpacked]);
    await NodeFSP.symlink("cli.mjs", NodePath.join(unpacked, "runtime"));
    const archivePath = NodePath.join(NodePath.dirname(input.artifact.archivePath), "linked.tar");
    NodeChildProcess.execFileSync("tar", ["-cf", archivePath, "-C", unpacked, "."]);
    const ready = await prepareRemoteHost(localPort, {
      ...input,
      artifact: {
        ...input.artifact,
        archivePath,
        sha256: sha256(await NodeFSP.readFile(archivePath)),
      },
    });
    pids.add(ready.serverPid);
    expect(await NodeFSP.readlink(NodePath.join(input.root, "artifact/runtime"))).toBe("cli.mjs");
  });

  it("rejects artifact symlinks that point outside the archive", async () => {
    const input = await fixture();
    const unpacked = NodePath.join(NodePath.dirname(input.artifact.archivePath), "escape");
    await NodeFSP.mkdir(unpacked);
    NodeChildProcess.execFileSync("tar", ["-xf", input.artifact.archivePath, "-C", unpacked]);
    await NodeFSP.symlink("/etc/passwd", NodePath.join(unpacked, "evil"));
    const archivePath = NodePath.join(NodePath.dirname(input.artifact.archivePath), "escape.tar");
    NodeChildProcess.execFileSync("tar", ["-cf", archivePath, "-C", unpacked, "."]);
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        artifact: {
          ...input.artifact,
          archivePath,
          sha256: sha256(await NodeFSP.readFile(archivePath)),
        },
      }),
    ).rejects.toThrow("Symlink destinations are not supported");
  });

  it("does not run npm ci when the archive already contains node_modules", async () => {
    const input = await fixture(true);
    const unpacked = NodePath.join(NodePath.dirname(input.artifact.archivePath), "prebuilt");
    await NodeFSP.mkdir(unpacked);
    NodeChildProcess.execFileSync("tar", ["-xf", input.artifact.archivePath, "-C", unpacked]);
    await NodeFSP.mkdir(NodePath.join(unpacked, "node_modules/prebuilt"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(unpacked, "node_modules/prebuilt/index.js"),
      "export default 1;\n",
    );
    const archivePath = NodePath.join(NodePath.dirname(input.artifact.archivePath), "prebuilt.tar");
    NodeChildProcess.execFileSync("tar", ["-cf", archivePath, "-C", unpacked, "."]);
    const fakeBin = NodePath.join(NodePath.dirname(input.artifact.archivePath), "fake-bin");
    await NodeFSP.mkdir(fakeBin);
    const npmShim = NodePath.join(fakeBin, "npm");
    await NodeFSP.writeFile(
      npmShim,
      `#!/bin/sh\necho invoked > "$(dirname "$0")/invoked"\nexit 1\n`,
    );
    await NodeFSP.chmod(npmShim, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${NodePath.delimiter}${previousPath}`;
    try {
      const ready = await prepareRemoteHost(localPort, {
        ...input,
        artifact: {
          ...input.artifact,
          archivePath,
          sha256: sha256(await NodeFSP.readFile(archivePath)),
        },
      });
      pids.add(ready.serverPid);
    } finally {
      process.env.PATH = previousPath;
    }
    await expect(NodeFSP.stat(NodePath.join(fakeBin, "invoked"))).rejects.toThrow();
    expect(
      await NodeFSP.readFile(
        NodePath.join(input.root, "artifact/node_modules/prebuilt/index.js"),
        "utf8",
      ),
    ).toBe("export default 1;\n");
  });

  it("does not start T3 when the repository revision cannot be fetched", async () => {
    const input = await fixture();
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        repository: { url: input.repository!.url, revision: "d".repeat(40) },
      }),
    ).rejects.toThrow(/Preparation command failed/);
    await expect(NodeFSP.access(NodePath.join(input.root, "started"))).rejects.toThrow();
    await expect(NodeFSP.access(NodePath.join(input.root, "workspace"))).rejects.toThrow();
  });

  it("resumes a leftover workspace.partial clone instead of deleting it", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const response = await fetch(`http://127.0.0.1:${input.port}/stop`);
    expect(await response.text()).toBe("stopped");
    const released = await localPort.executePython({
      script:
        "import fcntl,sys\nwith open(sys.stdin.read(), 'a') as lock: fcntl.flock(lock, fcntl.LOCK_EX)",
      stdin: NodePath.join(input.root, "server.lock"),
    });
    expect(released.exitCode).toBe(0);
    pids.delete(first.serverPid);
    const stage = NodePath.join(input.root, "workspace.partial");
    await NodeFSP.rename(first.projectDir, stage);
    await NodeFSP.writeFile(NodePath.join(stage, "partial-marker"), "keep");
    const retry = await prepareRemoteHost(localPort, input);
    pids.add(retry.serverPid);
    expect(retry.environmentId).toBe(first.environmentId);
    expect(await NodeFSP.readFile(NodePath.join(retry.projectDir, "partial-marker"), "utf8")).toBe(
      "keep",
    );
  });

  it("installs the selected provider CLI into the isolated home before starting T3", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, {
      ...input,
      providerInstall:
        'printf "$NPM_CONFIG_PREFIX\\n$PATH" > "$HOME/install-env" && ' +
        'printf "#!/bin/sh\\nexit 0\\n" > "$HOME/.local/bin/codex" && chmod 700 "$HOME/.local/bin/codex"',
    });
    pids.add(ready.serverPid);
    const recorded = (
      await NodeFSP.readFile(NodePath.join(input.root, "home/install-env"), "utf8")
    ).split("\n");
    expect(recorded[0]).toBe(NodePath.join(input.root, "home/.local"));
    expect(recorded[1]?.split(NodePath.delimiter)[0]).toBe(
      NodePath.join(input.root, "home/.local/bin"),
    );
    await expect(
      NodeFSP.access(NodePath.join(input.root, "home/.local/bin/codex")),
    ).resolves.toBeUndefined();
  });

  it("finishes installing provider CLIs before the repository's setup calls them", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, {
      ...input,
      providerInstall:
        'sleep 3 && printf "#!/bin/sh\\necho installed-cli\\n" > "$HOME/.local/bin/fixture-cli" && ' +
        'chmod 700 "$HOME/.local/bin/fixture-cli"',
      prepareCommands: ['"$HOME/.local/bin/fixture-cli" > setup-saw.txt'],
    });
    pids.add(ready.serverPid);
    expect(await NodeFSP.readFile(NodePath.join(ready.projectDir, "setup-saw.txt"), "utf8")).toBe(
      "installed-cli\n",
    );
  });

  it("installs box tools on a root prepared before they existed without changing its identity", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    const second = await prepareRemoteHost(localPort, {
      ...input,
      toolInstall:
        'printf "#!/bin/sh\\n" > "$HOME/.local/bin/aws" && chmod 700 "$HOME/.local/bin/aws"',
    });
    expect(second.environmentId).toBe(first.environmentId);
    await expect(
      NodeFSP.access(NodePath.join(input.root, "home/.local/bin/aws")),
    ).resolves.toBeUndefined();
  });

  it("installs box tools only after the agent CLIs are in", async () => {
    const input = await fixture();
    const ready = await prepareRemoteHost(localPort, {
      ...input,
      providerInstall: 'sleep 1 && touch "$HOME/agent-clis"',
      toolInstall: 'test -e "$HOME/agent-clis" && touch "$HOME/box-tools"',
    });
    pids.add(ready.serverPid);
    await expect(
      NodeFSP.access(NodePath.join(input.root, "home/box-tools")),
    ).resolves.toBeUndefined();
  });

  it("finishes preparing with a warning when the box tools fail to install", async () => {
    const input = await fixture();
    const phases: ProvisionPhase[] = [];
    const ready = await prepareRemoteHost(
      localPort,
      { ...input, toolInstall: "printf 'aws download failed' >&2; exit 7" },
      (phase) => phases.push(phase),
    );
    pids.add(ready.serverPid);
    expect(phases.map(({ phase }) => phase)).toContain("remote.toolInstallFailed");
    expect(await NodeFSP.readFile(NodePath.join(input.root, "tool-install.log"), "utf8")).toBe(
      "Preparation command failed: aws download failed\n",
    );
    const retry = await prepareRemoteHost(
      localPort,
      { ...input, toolInstall: 'touch "$HOME/box-tools"' },
      (phase) => phases.push(phase),
    );
    expect(retry.environmentId).toBe(ready.environmentId);
    expect(phases.map(({ phase }) => phase)).toContain("remote.toolInstall");
    await expect(NodeFSP.access(NodePath.join(input.root, "tool-install.log"))).rejects.toThrow();
  });

  it("stops a stalled box tool install at its cap instead of holding preparation", async () => {
    const input = await fixture();
    const phases: ProvisionPhase[] = [];
    const capped: RemotePreparationPort = {
      executePython: ({ script, stdin }) =>
        localPort.executePython({
          script: script.replace("TOOL_INSTALL_SECONDS = 180", "TOOL_INSTALL_SECONDS = 1"),
          stdin,
        }),
    };
    const ready = await prepareRemoteHost(
      capped,
      { ...input, toolInstall: 'sleep 30; touch "$HOME/box-tools"' },
      (phase) => phases.push(phase),
    );
    pids.add(ready.serverPid);
    expect(phases.map(({ phase }) => phase)).toContain("remote.toolInstallFailed");
    expect(await NodeFSP.readFile(NodePath.join(input.root, "tool-install.log"), "utf8")).toBe(
      'Preparation command timed out: sh -c sleep 30; touch "$HOME/box-tools"\n',
    );
  });

  it("does not start T3 when guest provider install fails", async () => {
    const input = await fixture();
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        providerInstall: "printf 'install failed' >&2; exit 7",
      }),
    ).rejects.toThrow("install failed");
    await expect(NodeFSP.access(NodePath.join(input.root, "started"))).rejects.toThrow();
  });
});

/** Serves one artifact the way a signed Namespace download does: a URL, no other credential. */
async function artifactServer(body: Buffer) {
  let requests = 0;
  const server = NodeHttp.createServer((request, response) => {
    requests += 1;
    if (request.url !== "/baseline.bin") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No artifact port");
  return {
    url: `http://127.0.0.1:${address.port}/baseline.bin`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("remote preparation artifacts", () => {
  it("fetches a configured artifact into the isolated home once, before setup consumes it", async () => {
    const body = NodeCrypto.randomBytes(3 * 1024 * 1024 + 17);
    const served = await artifactServer(body);
    try {
      const input = await fixture();
      const withArtifact: RemotePreparationInput = {
        ...input,
        artifacts: [
          { path: "baseline/xcode.bin", destination: "baseline/xcode.bin", sha256: sha256(body) },
        ],
        artifactSources: [{ path: "baseline/xcode.bin", url: served.url }],
        prepareCommands: ['test -s "$HOME/baseline/xcode.bin" && echo consumed > consumed.txt'],
      };
      const phases: ProvisionPhase[] = [];
      const ready = await prepareRemoteHost(localPort, withArtifact, (phase) => {
        phases.push(phase);
      });
      pids.add(ready.serverPid);
      const landed = NodePath.join(input.root, "home/baseline/xcode.bin");
      expect((await NodeFSP.readFile(landed)).equals(body)).toBe(true);
      expect((await NodeFSP.stat(landed)).mode & 0o777).toBe(0o600);
      expect(await NodeFSP.readFile(NodePath.join(ready.projectDir, "consumed.txt"), "utf8")).toBe(
        "consumed\n",
      );
      expect(phases.map((phase) => phase.phase)).toContain("remote.artifacts");
      expect(served.requests()).toBe(1);
      await served.close();
      // A resumed Mac keeps its volume, so the bytes it already holds are not
      // fetched again, whatever URL this attempt resolved.
      const resumed = await prepareRemoteHost(localPort, {
        ...withArtifact,
        artifactSources: [{ path: "baseline/xcode.bin", url: "http://127.0.0.1:1/expired" }],
      });
      expect(resumed.environmentId).toBe(ready.environmentId);
      expect((await NodeFSP.readFile(landed)).equals(body)).toBe(true);
    } finally {
      await served.close();
    }
  });

  it("refuses an artifact whose bytes do not match the descriptor and leaves nothing behind", async () => {
    const served = await artifactServer(Buffer.from("not the baseline"));
    try {
      const input = await fixture();
      await expect(
        prepareRemoteHost(localPort, {
          ...input,
          artifacts: [
            { path: "baseline/xcode.bin", destination: "baseline.bin", sha256: "0".repeat(64) },
          ],
          artifactSources: [{ path: "baseline/xcode.bin", url: served.url }],
        }),
      ).rejects.toThrow("Artifact download digest mismatch");
      await expect(NodeFSP.readdir(NodePath.join(input.root, "home"))).resolves.not.toContain(
        "baseline.bin.preparing",
      );
      await expect(
        NodeFSP.access(NodePath.join(input.root, "home/baseline.bin")),
      ).rejects.toThrow();
      await expect(NodeFSP.access(NodePath.join(input.root, "started"))).rejects.toThrow();
    } finally {
      await served.close();
    }
  });

  it("refuses an artifact this attempt resolved no source for", async () => {
    const input = await fixture();
    await expect(
      prepareRemoteHost(localPort, {
        ...input,
        artifacts: [
          { path: "baseline/xcode.bin", destination: "baseline.bin", sha256: "0".repeat(64) },
        ],
      }),
    ).rejects.toThrow("Artifact has no download source");
  });
});

/** Commits once on the fixture's source repository and returns the new SHA. */
function advance(repository: string, message: string) {
  git(
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  );
  return git(repository, "rev-parse", "HEAD");
}

async function following() {
  const input = await fixture();
  const source = input.repository!.url;
  const branch = git(source, "symbolic-ref", "--short", "HEAD");
  return { input: { ...input, follow: "HEAD" }, source, tracking: `refs/remotes/origin/${branch}` };
}

describe("remote branch refresh", () => {
  it("starts on the default branch by name and keeps agent commits through a refresh", async () => {
    const { input, source } = await following();
    git(source, "branch", "-M", "main");
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    advance(first.projectDir, "agent work");
    const agentHead = git(first.projectDir, "rev-parse", "HEAD");
    const pushed = advance(source, "pushed while open");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect([
      git(first.projectDir, "symbolic-ref", "--short", "HEAD"),
      git(first.projectDir, "rev-parse", "--abbrev-ref", "@{upstream}"),
      git(first.projectDir, "rev-parse", "HEAD"),
      git(first.projectDir, "rev-parse", "origin/main"),
      git(first.projectDir, "rev-list", "--left-right", "--count", "HEAD...@{upstream}"),
    ]).toEqual(["main", "origin/main", agentHead, pushed, "1\t1"]);
  });

  it("starts on a requested branch by name, and a pinned revision stays detached", async () => {
    const { input: followed, source } = await following();
    git(source, "checkout", "-q", "-b", "feature");
    const featureTip = advance(source, "feature work");
    const input = {
      ...followed,
      follow: "feature",
      repository: { ...followed.repository!, revision: featureTip },
    };
    const onFeature = await prepareRemoteHost(localPort, input);
    pids.add(onFeature.serverPid);
    expect([
      git(onFeature.projectDir, "symbolic-ref", "--short", "HEAD"),
      git(onFeature.projectDir, "rev-parse", "--abbrev-ref", "@{upstream}"),
      onFeature.headRevision,
    ]).toEqual(["feature", "origin/feature", featureTip]);

    const pinned = await prepareRemoteHost(localPort, await fixture());
    pids.add(pinned.serverPid);
    expect(git(pinned.projectDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  });

  it("shows every open what was pushed, without moving HEAD or rerunning setup", async () => {
    const { input: followed, source, tracking } = await following();
    const input = { ...followed, prepareCommands: ["echo ran >> ../setup-runs"] };
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    expect(git(first.projectDir, "rev-parse", tracking)).toBe(first.headRevision);
    const pushed = advance(source, "pushed while open");
    const reopened = await prepareRemoteHost(localPort, input);
    expect([reopened.headRevision, git(first.projectDir, "rev-parse", tracking)]).toEqual([
      first.headRevision,
      pushed,
    ]);
    const later = advance(source, "pushed while paused");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect([
      git(first.projectDir, "rev-parse", "HEAD"),
      git(first.projectDir, "rev-parse", tracking),
      await NodeFSP.readFile(NodePath.join(input.root, "setup-runs"), "utf8"),
    ]).toEqual([first.headRevision, later, "ran\nran\n"]);
  });

  it("fetches past a shallow.lock a killed fetch left behind", async () => {
    const { input, source, tracking } = await following();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    await NodeFSP.writeFile(NodePath.join(first.projectDir, ".git/shallow.lock"), "");
    const pushed = advance(source, "pushed");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect(git(first.projectDir, "rev-parse", tracking)).toBe(pushed);
  });

  it("retries a partial clone whose killed fetch left shallow.lock behind", async () => {
    const input = await fixture();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    await fetch(`http://127.0.0.1:${input.port}/stop`);
    await localPort.executePython({
      script:
        "import fcntl,sys\nwith open(sys.stdin.read(), 'a') as lock: fcntl.flock(lock, fcntl.LOCK_EX)",
      stdin: NodePath.join(input.root, "server.lock"),
    });
    pids.delete(first.serverPid);
    const stage = NodePath.join(input.root, "workspace.partial");
    await NodeFSP.rename(first.projectDir, stage);
    await NodeFSP.writeFile(NodePath.join(stage, ".git/shallow.lock"), "");
    const retry = await prepareRemoteHost(localPort, input);
    pids.add(retry.serverPid);
    expect(retry.headRevision).toBe(input.repository!.revision);
  });

  it("still opens and resumes when the remote cannot be reached", async () => {
    const { input, source } = await following();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    await NodeFSP.rename(source, `${source}-gone`);
    const reopened = await prepareRemoteHost(localPort, input);
    expect(reopened.headRevision).toBe(first.headRevision);
    expect(reopened.refreshError).toMatch(/Preparation command failed/);
    expect((await checkRemoteHost(localPort, input)).refreshError).toMatch(
      /Preparation command failed/,
    );
  });

  it("fetches only what is new since the checkout, not the whole snapshot", async () => {
    const { input, source, tracking } = await following();
    for (let index = 0; index < 40; index++)
      await NodeFSP.writeFile(NodePath.join(source, `file-${index}.txt`), `${index}\n`);
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--amend",
      "-m",
      "base",
    );
    // A root revision leaves no shallow boundary to stand in for a "have", and
    // dropping the remote ref matches a box prepared before refs were fetched:
    // HEAD is then the only commit the server can be told about.
    const opened = {
      ...input,
      repository: { ...input.repository!, revision: git(source, "rev-parse", "HEAD") },
    };
    const first = await prepareRemoteHost(localPort, opened);
    pids.add(first.serverPid);
    git(first.projectDir, "update-ref", "-d", tracking);
    // Keep each fetch's pack as received: no unpacking, and no background gc
    // folding it away while the test reads it.
    git(first.projectDir, "config", "fetch.unpackLimit", "1");
    git(first.projectDir, "config", "gc.auto", "0");
    git(first.projectDir, "config", "maintenance.auto", "false");
    const packs = async () =>
      new Set(
        (await NodeFSP.readdir(NodePath.join(first.projectDir, ".git/objects/pack"))).filter(
          (name) => name.endsWith(".idx"),
        ),
      );
    // Pushes one file and returns how many objects the refresh received.
    const pushAndRefresh = async (name: string) => {
      const before = await packs();
      await NodeFSP.writeFile(NodePath.join(source, name), `${name}\n`);
      git(source, "add", ".");
      const pushed = advance(source, name);
      expect(await checkRemoteHost(localPort, opened)).toEqual({
        refreshError: null,
        serverReady: true,
      });
      expect(git(first.projectDir, "rev-parse", tracking)).toBe(pushed);
      return [...(await packs())]
        .filter((pack) => !before.has(pack))
        .map(
          (pack) =>
            git(first.projectDir, "verify-pack", "-v", `.git/objects/pack/${pack}`)
              .split("\n")
              .filter((line) => /^[0-9a-f]{40} /.test(line)).length,
        );
    };
    // Each push is one commit, tree and blob plus the thin pack's base: not the
    // 42 objects the checkout holds, nor, on the second, the first push again.
    expect(await pushAndRefresh("first.txt")).toEqual([4]);
    expect(await pushAndRefresh("second.txt")).toEqual([4]);
  });

  it("fetches while a thread sits on an unborn orphan branch", async () => {
    const { input, source, tracking } = await following();
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    git(first.projectDir, "switch", "-q", "--orphan", "scratch");
    const pushed = advance(source, "pushed");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
    expect(git(first.projectDir, "rev-parse", tracking)).toBe(pushed);
  });

  it("stays quiet when the followed branch was deleted upstream", async () => {
    const { input: followed, source } = await following();
    git(source, "checkout", "-q", "-b", "feature");
    const input = { ...followed, follow: "feature" };
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);
    git(source, "checkout", "-q", "-");
    git(source, "branch", "-D", "feature");
    expect(await checkRemoteHost(localPort, input)).toEqual({
      refreshError: null,
      serverReady: true,
    });
  });
});

describe("box disk guard", () => {
  it("gives back its reserve and clears package caches when the disk runs low, and keeps the work", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "disk-guard-"));
    try {
      const home = NodePath.join(root, "home");
      await NodeFSP.mkdir(NodePath.join(home, ".npm", "_cacache"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, ".npm", "_cacache", "index"), "cached");
      await NodeFSP.mkdir(NodePath.join(home, ".cache", "pip"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "disk-reserve"), "held");
      await NodeFSP.mkdir(NodePath.join(root, "workspace"));
      await NodeFSP.writeFile(NodePath.join(root, "workspace", "notes.md"), "work");
      // A threshold above any disk's free space makes this disk read as nearly full.
      const guarded = NodeChildProcess.spawnSync(
        "python3",
        ["-c", diskGuardScript, root, home, "once"],
        {
          encoding: "utf8",
          env: { ...process.env, T3_DISK_GUARD_LOW_BYTES: String(2 ** 60) },
        },
      );

      expect(guarded.status).toBe(0);
      expect((await NodeFSP.readdir(root)).toSorted()).toEqual(["home", "workspace"]);
      expect(await NodeFSP.readdir(NodePath.join(home, ".npm"))).toEqual([]);
      expect(await NodeFSP.readdir(NodePath.join(home, ".cache"))).toEqual([]);
      expect(await NodeFSP.readFile(NodePath.join(root, "workspace", "notes.md"), "utf8")).toBe(
        "work",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  /** Checkouts the way an agent leaves them: committed source, an untracked note, installed dependencies. */
  const checkoutTree = async () => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "disk-guard-")),
    );
    roots.push(root);
    const checkout = async (relative: string, options: { idle: boolean; tracked?: boolean }) => {
      const path = NodePath.join(root, relative);
      await NodeFSP.mkdir(NodePath.join(path, "src"), { recursive: true });
      git(path, "init", "-q");
      await NodeFSP.writeFile(NodePath.join(path, "src", "index.ts"), "export {};\n");
      if (!options.tracked)
        await NodeFSP.writeFile(NodePath.join(path, ".gitignore"), "node_modules\n");
      await NodeFSP.mkdir(NodePath.join(path, "node_modules", "left-pad"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(path, "node_modules", "left-pad", "index.js"), "");
      git(path, "add", "-A");
      git(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
      await NodeFSP.writeFile(NodePath.join(path, "notes.txt"), "mine\n");
      if (!options.idle) return;
      // Untouched since 2000: idle far past the guard's hour on any clock.
      const longAgo = new Date("2000-01-01T00:00:00.000Z");
      const age = async (target: string): Promise<void> => {
        const entry = await NodeFSP.lstat(target);
        if (entry.isDirectory())
          for (const name of await NodeFSP.readdir(target)) await age(NodePath.join(target, name));
        await NodeFSP.utimes(target, longAgo, longAgo);
      };
      await age(path);
    };
    await checkout("wt/idle", { idle: true });
    await checkout("wt/fresh", { idle: false });
    await checkout("wt/busy", { idle: true });
    await checkout("wt/fixture", { idle: true, tracked: true });
    await checkout("workspace", { idle: true });
    // Package stores and tool homes are never scanned.
    await checkout("home/.cache/tool", { idle: true });
    await NodeFSP.writeFile(NodePath.join(root, "disk-reserve"), "held");
    const present = async (relative: string) =>
      NodeFSP.access(NodePath.join(root, relative)).then(
        () => true,
        () => false,
      );
    const survivors = async () => ({
      idleModules: await present("wt/idle/node_modules"),
      idleSource: await present("wt/idle/src/index.ts"),
      idleGit: await present("wt/idle/.git/HEAD"),
      idleNotes: await present("wt/idle/notes.txt"),
      freshModules: await present("wt/fresh/node_modules"),
      busyModules: await present("wt/busy/node_modules"),
      trackedModules: await present("wt/fixture/node_modules/left-pad/index.js"),
      workspaceModules: await present("workspace/node_modules"),
      storeModules: await present("home/.cache/tool/node_modules"),
      reserve: await present("disk-reserve"),
    });
    return { root, survivors };
  };

  /** Runs the guard in `mode`: `sweep` frees dependencies once; `watch` with a stopped server exits. */
  const guard = async (root: string, depsBytes: number, mode: "sweep" | "watch" = "sweep") => {
    const stopped = NodeChildProcess.spawnSync("true");
    await NodeFSP.writeFile(
      NodePath.join(root, "server.json"),
      JSON.stringify({ pid: stopped.pid }),
    );
    const lock = await NodeFSP.open(NodePath.join(root, "disk-guard.lock"), "w");
    try {
      return NodeChildProcess.spawnSync(
        "python3",
        [
          "-c",
          diskGuardScript,
          root,
          NodePath.join(root, "home"),
          mode,
          NodePath.join(root, "disk-guard.lock"),
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe", lock.fd],
          env: {
            ...process.env,
            HOME: NodePath.join(root, "home"),
            T3_DISK_GUARD_LOW_BYTES: "0",
            T3_DISK_GUARD_DEPS_BYTES: String(depsBytes),
          },
        },
      );
    } finally {
      await lock.close();
    }
  };

  it("removes node_modules from checkouts idle for an hour once free space drops under the threshold", async () => {
    const { root, survivors } = await checkoutTree();
    // A process working in a checkout keeps its dependencies.
    const worker = NodeChildProcess.spawn("sleep", ["60"], {
      cwd: NodePath.join(root, "wt", "busy"),
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => worker.once("spawn", resolve));
      // A threshold above any disk's free space makes this disk read as under it.
      const guarded = await guard(root, 2 ** 60);

      expect(guarded.status).toBe(0);
      expect(await survivors()).toEqual({
        idleModules: false,
        idleSource: true,
        idleGit: true,
        idleNotes: true,
        freshModules: true,
        busyModules: true,
        trackedModules: true,
        workspaceModules: true,
        storeModules: true,
        reserve: true,
      });
      expect(guarded.stdout).toMatch(
        new RegExp(`^disk guard: removed ${root}/wt/idle/node_modules, freed \\d+ bytes$`, "m"),
      );
      expect(guarded.stdout.match(/removed/g)).toHaveLength(1);
    } finally {
      worker.kill();
    }
  });

  it("leaves every checkout alone while free space is above the threshold", async () => {
    const { root, survivors } = await checkoutTree();
    const guarded = await guard(root, 0);

    expect(guarded.status).toBe(0);
    expect(guarded.stdout).toBe("");
    expect(await survivors()).toEqual({
      idleModules: true,
      idleSource: true,
      idleGit: true,
      idleNotes: true,
      freshModules: true,
      busyModules: true,
      trackedModules: true,
      workspaceModules: true,
      storeModules: true,
      reserve: true,
    });
  });

  it("deletes nothing once the server has stopped, as the box may be sealing its workspace", async () => {
    const { root, survivors } = await checkoutTree();
    const guarded = await guard(root, 2 ** 60, "watch");

    expect(guarded.status).toBe(0);
    expect(guarded.stdout).toBe("");
    expect((await survivors()).idleModules).toBe(true);
  });
});

describe("bounded preparation commands", () => {
  it("returns on time even when a grandchild outlives the timed-out shell", async () => {
    const marker = NodePath.join(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-bounded-")),
      "survived",
    );
    roots.push(NodePath.dirname(marker));
    // The grandchild would touch the marker after 6 s if it outlived the timeout.
    const result = await localPort.executePython({
      script: [
        "import contextlib, json, os, pathlib, subprocess, sys, time",
        boundedRunScript,
        "marker = json.load(sys.stdin)",
        "started = time.monotonic()",
        "try:",
        `    run_bounded(['sh', '-c', 'sh -c "sleep 6; touch $0" & sleep 25', marker], None, None, 1)`,
        "except RuntimeError as error:",
        "    failure = str(error)",
        "elapsed = time.monotonic() - started",
        "time.sleep(7)",
        "print(json.dumps({'failure': failure, 'onTime': elapsed < 11, 'survived': pathlib.Path(marker).exists()}))",
      ].join("\n"),
      stdin: JSON.stringify(marker),
    });
    expect(JSON.parse(result.stdout)).toEqual({
      failure: expect.stringMatching(/timed out/),
      onTime: true,
      survived: false,
    });
  });
});

describe("warm base", () => {
  const exists = (path: string) =>
    NodeFSP.access(path).then(
      () => true,
      () => false,
    );
  const commit = (repository: string, message: string) => {
    git(repository, "add", ".");
    git(
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      message,
    );
    return git(repository, "rev-parse", "HEAD");
  };
  const homeFile = (contents: string) => ({
    scope: "home" as const,
    destination: ".config/agent/credential",
    sha256: sha256(contents),
    contentsBase64: Buffer.from(contents).toString("base64"),
  });

  it("removes every login a build left in its home, whoever wrote it", async () => {
    const input = await fixture();
    const logins = [
      ".codex/auth.json",
      ".config/cursor/auth.json",
      ".cursor/auth.json",
      ".claude/.credentials.json",
      ".claude.json",
      ".git-credentials",
      ".gitconfig",
      ".config/gh/hosts.yml",
    ];
    const build = await prepareRemoteHost(localPort, {
      ...input,
      prepareCommands: logins.map(
        (path) => `mkdir -p "$(dirname "$HOME/${path}")" && echo build > "$HOME/${path}"`,
      ),
    });
    pids.add(build.serverPid);
    await sealWarmBase(localPort, {
      root: input.root,
      files: input.files.map(({ scope, destination }) => ({ scope, destination })),
      homePaths: warmSealHomePaths(),
    });
    const chat = await prepareRemoteHost(localPort, {
      ...input,
      requestId: "repair-2",
      resourceIdentity: "local:warm-child",
      requestHash: "d".repeat(64),
      files: [
        ...input.files,
        ...[".codex/auth.json", ".gitconfig"].map((destination) => ({
          scope: "home" as const,
          destination,
          sha256: sha256("chat"),
          contentsBase64: Buffer.from("chat").toString("base64"),
        })),
      ],
    });
    pids.add(chat.serverPid);
    const home = NodePath.join(input.root, "home");
    expect(
      await Promise.all(
        logins.map((path) =>
          NodeFSP.readFile(NodePath.join(home, path), "utf8").catch(() => "absent"),
        ),
      ),
    ).toEqual(["chat", "absent", "absent", "absent", "absent", "absent", "chat", "absent"]);
  });

  it("keeps no identity from a rehearsal between two seals, and hands the next chat its own", async () => {
    const { input: followed, source } = await following();
    git(source, "branch", "-M", "main");
    const input = {
      ...followed,
      files: [...followed.files, homeFile("build account")],
      prepareCommands: ["mkdir -p node_modules && touch node_modules/marker"],
    };
    const seal = {
      root: input.root,
      files: input.files.map(({ scope, destination }) => ({ scope, destination })),
      homePaths: warmSealHomePaths(),
    };
    // What the fixture runtime logs about itself, and its own source, which names its token.
    const fixture = new Set([
      "artifact",
      "auto-bootstrap",
      "issued",
      "issued-by",
      "project-add-args",
      "started",
      "usage-host-id",
    ]);
    /** Every path under the root outside Git's bookkeeping and the fixture's, with its contents. */
    const tree = async () => {
      const entries: Record<string, string> = {};
      const walk = async (directory: string) => {
        for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
          const path = NodePath.join(directory, entry.name);
          const relative = NodePath.relative(input.root, path);
          if (entry.name === ".git" || fixture.has(relative)) continue;
          if (entry.isDirectory()) await walk(path);
          else entries[relative] = await NodeFSP.readFile(path, "utf8");
        }
      };
      await walk(input.root);
      return entries;
    };
    const build = await prepareRemoteHost(localPort, input);
    pids.add(build.serverPid);
    await sealWarmBase(localPort, seal);
    const sealed = await tree();
    const rehearsal = await prepareRemoteHost(localPort, input);
    pids.add(rehearsal.serverPid);
    await sealWarmBase(localPort, seal);
    const resealed = await tree();
    const contents = Object.values(resealed).join("\n");

    const chat = await prepareRemoteHost(localPort, {
      ...input,
      requestId: "repair-2",
      resourceIdentity: "local:warm-child",
      requestHash: "d".repeat(64),
      files: [...followed.files, homeFile("chat account")],
    });
    pids.add(chat.serverPid);
    expect({
      identical: resealed,
      rehearsedAsNew: rehearsal.environmentId !== build.environmentId,
      identity: [build.environmentId, rehearsal.environmentId].some((id) => contents.includes(id)),
      broker: contents.includes("test-private-broker"),
      credential: contents.includes("build account"),
      stopped: [exited(build.serverPid), exited(rehearsal.serverPid)],
      chatIdentity: [build.environmentId, rehearsal.environmentId].includes(chat.environmentId),
      chatCredential: await NodeFSP.readFile(
        NodePath.join(input.root, "home/.config/agent/credential"),
        "utf8",
      ),
    }).toEqual({
      identical: sealed,
      rehearsedAsNew: true,
      identity: false,
      broker: false,
      credential: false,
      stopped: [true, true],
      chatIdentity: false,
      chatCredential: "chat account",
    });
  });

  it("hands a sealed checkout to a new box with its own identity, on the requested revision", async () => {
    const { input: followed, source } = await following();
    git(source, "branch", "-M", "main");
    await NodeFSP.writeFile(NodePath.join(source, ".gitignore"), "node_modules/\n");
    const base = commit(source, "ignore dependencies");
    const input = {
      ...followed,
      repository: { ...followed.repository!, revision: base },
      files: [...followed.files, homeFile("first account")],
      // A prepared tree carries ignored dependencies and may touch tracked files.
      prepareCommands: [
        "mkdir -p node_modules && touch node_modules/marker",
        "echo local >> README.md",
      ],
    };
    const first = await prepareRemoteHost(localPort, input);
    pids.add(first.serverPid);

    const seal = {
      root: input.root,
      files: input.files.map(({ scope, destination }) => ({ scope, destination })),
      homePaths: warmSealHomePaths(),
    };
    await sealWarmBase(localPort, seal);
    const sealed = (await NodeFSP.readdir(input.root)).toSorted();
    await sealWarmBase(localPort, seal);
    expect(
      await Promise.all(
        [
          "preparation.json",
          "warm.json",
          "workspace",
          "workspace.partial",
          "broker-token",
          "server.json",
          "home/.t3",
        ].map((name) => exists(NodePath.join(input.root, name))),
      ),
    ).toEqual([false, true, false, true, false, false, false]);
    expect([exited(first.serverPid), (await NodeFSP.readdir(input.root)).toSorted()]).toEqual([
      true,
      sealed,
    ]);

    await NodeFSP.writeFile(NodePath.join(source, "README.md"), "moved on\n");
    const next = commit(source, "move on");
    const phases: ProvisionPhase[] = [];
    const chat = {
      ...input,
      requestId: "repair-2",
      resourceIdentity: "local:warm-child",
      requestHash: "d".repeat(64),
      repository: { ...input.repository, revision: next },
      files: [...followed.files, homeFile("second account")],
    };
    const second = await prepareRemoteHost(localPort, chat, (phase) => {
      phases.push(phase);
    });
    pids.add(second.serverPid);
    const reopened = async () => {
      const again: ProvisionPhase[] = [];
      await prepareRemoteHost(localPort, chat, (phase) => {
        again.push(phase);
      });
      return again.some((phase) => phase.phase === "remote.artifactVerify");
    };
    const described = await fetch(`http://127.0.0.1:${input.port}/.well-known/t3/environment`);
    expect({
      newIdentity: second.environmentId !== first.environmentId,
      served:
        ((await described.json()) as { environmentId: string }).environmentId ===
        second.environmentId,
      branch: git(second.projectDir, "symbolic-ref", "--short", "HEAD"),
      head: second.headRevision,
      readme: await NodeFSP.readFile(NodePath.join(second.projectDir, "README.md"), "utf8"),
      dependencies: await exists(NodePath.join(second.projectDir, "node_modules/marker")),
      credential: await NodeFSP.readFile(
        NodePath.join(input.root, "home/.config/agent/credential"),
        "utf8",
      ),
      extracted: phases.some((phase) => phase.phase === "remote.artifactExtract"),
      // The base recorded its runtime from this disk, so the box that adopts
      // it does not hash it again; a later open of that box does.
      verified: phases.some((phase) => phase.phase === "remote.artifactVerify"),
      verifiedOnReopen: await reopened(),
      warmLeft: await exists(NodePath.join(input.root, "warm.json")),
    }).toEqual({
      newIdentity: true,
      served: true,
      branch: "main",
      head: next,
      readme: "moved on\nlocal\n",
      dependencies: true,
      credential: "second account",
      extracted: false,
      verified: false,
      verifiedOnReopen: true,
      warmLeft: false,
    });
  });
});
