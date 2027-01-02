// @effect-diagnostics-next-line nodeBuiltinImport:off -- Integration test runs a temporary local sshd and checks its listener.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Integration test checks whether local sshd exists and adjusts key file modes.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- beforeAll fixture constructs temporary paths outside Effect.
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SshAuth from "./auth.ts";
import { baseSshArgs, resolveSshTarget, runSshCommand } from "./command.ts";
import { SshCommandError } from "./errors.ts";

const SSHD_CANDIDATES = ["/usr/bin/sshd", "/usr/sbin/sshd"] as const;
const SSHD_BINARY =
  HostProcess.Platform.defaultValue() === "win32"
    ? null
    : (SSHD_CANDIDATES.find((candidate) => NodeFS.existsSync(candidate)) ?? null);

const LIVE_LAYER = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

interface RealSshdFixture {
  readonly tmpDir: string;
  readonly sshPort: number;
  readonly user: string;
  readonly certKey: string;
  readonly customCertPath: string;
  readonly encKey: string;
  readonly badPermKey: string;
  readonly expiredKey: string;
  readonly knownHosts: string;
  readonly proc: NodeChildProcess.ChildProcess;
}

function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not reserve free port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function waitForStderrMatch(
  proc: NodeChildProcess.ChildProcess,
  pattern: RegExp,
  label: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const stderr = proc.stderr;
    if (stderr === null) {
      reject(new Error(`${label} had no stderr stream`));
      return;
    }
    const cleanup = () => {
      stderr.off("data", onData);
      proc.off("exit", onExit);
      proc.off("error", onError);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (pattern.test(buffer)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`${label} exited (${String(code)}) before ready: ${buffer.trim()}`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stderr.on("data", onData);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });
}

function sshKeygen(args: ReadonlyArray<string>): void {
  NodeChildProcess.execFileSync("ssh-keygen", ["-q", ...args], { stdio: "ignore" });
}

function generateKey(filePath: string, passphrase = ""): void {
  sshKeygen(["-t", "ed25519", "-N", passphrase, "-f", filePath]);
}

function signCert(
  caKey: string,
  id: string,
  user: string,
  keyPath: string,
  validity?: string,
): void {
  sshKeygen([
    "-s",
    caKey,
    "-I",
    id,
    "-n",
    user,
    ...(validity ? ["-V", validity] : []),
    `${keyPath}.pub`,
  ]);
}

function startTcpResponder(
  reply: string,
): Promise<{ readonly server: NodeNet.Server; readonly port: number }> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((socket) => socket.end(reply));
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("no backend port"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function readSocketPayload(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    const sock = NodeNet.createConnection({ host, port });
    sock.on("data", (chunk) => chunks.push(chunk));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
}

const runWithBroker = (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly cache?: Map<string, string>;
  readonly onPrompt: (prompt: string) => string | null;
  readonly preHostArgs: ReadonlyArray<string>;
  readonly remoteCommandArgs: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly commitOnSuccess?: boolean;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const askpass = yield* SshAuth.startSshAskpassBroker({
        target: input.target,
        cache: input.cache ?? new Map(),
        allowPrompt: true,
        promptService: {
          isAvailable: true,
          request: (req) => Effect.sync(() => input.onPrompt(req.prompt)),
        },
      });
      const result = yield* runSshCommand(input.target, {
        batchMode: "no",
        interactiveAuth: true,
        askpass,
        preHostArgs: input.preHostArgs,
        remoteCommandArgs: input.remoteCommandArgs,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
      if (input.commitOnSuccess) {
        askpass.commitSecrets();
      }
      return result;
    }),
  );

function sshdSupportsPerSourcePenalties(sshdBinary: string): boolean {
  const result = NodeChildProcess.spawnSync(sshdBinary, ["-V"], { encoding: "utf8" });
  const match = /OpenSSH_(\d+)\.(\d+)/u.exec(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 9 || (major === 9 && minor >= 8);
}

async function createRealSshdFixture(): Promise<RealSshdFixture> {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-real-sshd-"));
  NodeFS.chmodSync(tmpDir, 0o700);
  const sshPort = await reserveFreePort();
  const user = NodeOS.userInfo().username;
  const spacedDir = NodePath.join(tmpDir, "my keys dir");
  NodeFS.mkdirSync(spacedDir, { recursive: true });
  NodeFS.chmodSync(spacedDir, 0o700);

  const hostKey = NodePath.join(tmpDir, "ssh_host_ed25519_key");
  const caKey = NodePath.join(tmpDir, "user_ca");
  const certKey = NodePath.join(spacedDir, "my cert key.pem");
  const encKey = NodePath.join(tmpDir, "id_enc");
  const badPermKey = NodePath.join(tmpDir, "id_badperm");
  const expiredKey = NodePath.join(tmpDir, "id_expired");

  generateKey(hostKey);
  generateKey(caKey);
  generateKey(certKey);
  signCert(caKey, "cert-ok", user, certKey);
  const customCertPath = NodePath.join(spacedDir, "custom cert.pub");
  NodeFS.renameSync(`${certKey}-cert.pub`, customCertPath);

  generateKey(encKey, "key-secret");
  signCert(caKey, "enc-cert", user, encKey);

  generateKey(badPermKey);
  NodeFS.chmodSync(badPermKey, 0o644);

  generateKey(expiredKey);
  signCert(caKey, "cert-expired", user, expiredKey, "20200101:20200102");

  const authKeys = NodePath.join(tmpDir, "authorized_keys");
  NodeFS.writeFileSync(authKeys, NodeFS.readFileSync(`${badPermKey}.pub`, "utf8"), { mode: 0o600 });

  const knownHosts = NodePath.join(tmpDir, "known_hosts");
  const [hostKeyType, hostKeyBlob] = NodeFS.readFileSync(`${hostKey}.pub`, "utf8")
    .trim()
    .split(/\s+/u);
  NodeFS.writeFileSync(knownHosts, `[127.0.0.1]:${sshPort} ${hostKeyType} ${hostKeyBlob}\n`);

  const sshdConfig = NodePath.join(tmpDir, "sshd_config");
  NodeFS.writeFileSync(
    sshdConfig,
    [
      `Port ${sshPort}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${authKeys}`,
      `TrustedUserCAKeys ${caKey}.pub`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PubkeyAuthentication yes",
      "AllowTcpForwarding yes",
      ...(sshdSupportsPerSourcePenalties(SSHD_BINARY!) ? ["PerSourcePenalties no"] : []),
      "StrictModes no",
      `PidFile ${tmpDir}/sshd.pid`,
      "UsePAM no",
    ].join("\n") + "\n",
  );

  const proc = NodeChildProcess.spawn(SSHD_BINARY!, ["-D", "-e", "-f", sshdConfig], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  await waitForStderrMatch(proc, /Server listening on 127\.0\.0\.1 port/u, "sshd");

  return {
    tmpDir,
    sshPort,
    user,
    certKey,
    customCertPath,
    encKey,
    badPermKey,
    expiredKey,
    knownHosts,
    proc,
  };
}

describe.skipIf(SSHD_BINARY === null)("real OpenSSH sshd integration", () => {
  let fixture!: RealSshdFixture;

  beforeAll(async () => {
    fixture = await createRealSshdFixture();
  });

  afterAll(() => {
    fixture?.proc.kill("SIGTERM");
    if (fixture?.tmpDir) {
      NodeFS.rmSync(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  const targetFor = (
    overrides?: Partial<Pick<DesktopSshEnvironmentTarget, "identityFile" | "certificateFile">>,
  ): DesktopSshEnvironmentTarget => ({
    alias: "127.0.0.1",
    hostname: "127.0.0.1",
    username: fixture.user,
    port: fixture.sshPort,
    ...overrides,
  });
  const certTarget = () =>
    targetFor({ identityFile: fixture.certKey, certificateFile: fixture.customCertPath });
  const knownHostArgs = () => ["-F", "/dev/null", "-o", `UserKnownHostsFile=${fixture.knownHosts}`];

  it.live(
    "authenticates with explicit identityFile and spaced CertificateFile on a non-default port",
    () =>
      Effect.gen(function* () {
        const result = yield* runSshCommand(certTarget(), {
          preHostArgs: knownHostArgs(),
          remoteCommandArgs: ["echo", "CERT_OK"],
        });
        assert.equal(result.stdout.trim(), "CERT_OK");
      }).pipe(Effect.provide(LIVE_LAYER)),
  );

  it.live("resolves Match host+user non-default Port and forwards auth options via ssh -G", () =>
    Effect.gen(function* () {
      const matchConfig = NodePath.join(fixture.tmpDir, "ssh_match_config");
      NodeFS.writeFileSync(
        matchConfig,
        [
          `Match host matchbox user ${fixture.user}`,
          "  HostName 127.0.0.1",
          `  Port ${fixture.sshPort}`,
          `  UserKnownHostsFile ${fixture.knownHosts}`,
          "Host matchbox",
          "  HostName 127.0.0.1",
          "  Port 22",
        ].join("\n") + "\n",
      );
      const matchProbe = yield* runSshCommand(
        { alias: "matchbox", hostname: "matchbox", username: fixture.user, port: null },
        { preHostArgs: ["-F", matchConfig, "-G"] },
      );
      assert.match(matchProbe.stdout, new RegExp(`^port ${fixture.sshPort}\\r?$`, "mu"));

      const resolvedDirect = yield* resolveSshTarget(certTarget());
      assert.equal(resolvedDirect.port, fixture.sshPort);
      assert.equal(resolvedDirect.identityFile, fixture.certKey);
      assert.equal(resolvedDirect.certificateFile, fixture.customCertPath);
    }).pipe(Effect.provide(LIVE_LAYER)),
  );

  it.live(
    "prompts for an encrypted key passphrase, does not cache wrong passphrases, and reuses committed passphrases",
    () =>
      Effect.gen(function* () {
        const prompted: Array<string> = [];
        const encCache = new Map<string, string>();
        const target = targetFor({ identityFile: fixture.encKey });
        const preHostArgs = knownHostArgs();

        // Wrong passphrases on a failed attempt must not poison encCache.
        const wrongErr = yield* runWithBroker({
          target,
          cache: encCache,
          onPrompt: (prompt) => {
            prompted.push(prompt);
            return "wrong-secret";
          },
          preHostArgs,
          remoteCommandArgs: ["echo", "NO"],
        }).pipe(Effect.flip);
        assert.instanceOf(wrongErr, SshCommandError);
        assert.equal(encCache.size, 0);

        prompted.length = 0;
        const firstResult = yield* runWithBroker({
          target,
          cache: encCache,
          onPrompt: (prompt) => {
            prompted.push(prompt);
            return "key-secret";
          },
          preHostArgs,
          remoteCommandArgs: ["echo", "ENC_OK"],
          commitOnSuccess: true,
        });
        assert.equal(firstResult.stdout.trim(), "ENC_OK");
        assert.lengthOf(prompted, 1);
        assert.include(prompted[0] ?? "", "Enter passphrase for key");

        // Second run reuses the committed passphrase synchronously with zero prompts.
        const cachedResult = yield* runWithBroker({
          target,
          cache: encCache,
          onPrompt: (prompt) => {
            prompted.push(prompt);
            return "unexpected";
          },
          preHostArgs,
          remoteCommandArgs: ["echo", "ENC_CACHED_OK"],
        });
        assert.equal(cachedResult.stdout.trim(), "ENC_CACHED_OK");
        assert.lengthOf(prompted, 1);
      }).pipe(Effect.provide(LIVE_LAYER)),
  );

  it.live("surfaces bad key permissions and expired certificate stderr with zero prompts", () =>
    Effect.gen(function* () {
      for (const [label, keyPath, expectedStderr] of [
        ["bad perms", fixture.badPermKey, "UNPROTECTED PRIVATE KEY FILE"],
        ["expired cert", fixture.expiredKey, "Permission denied (publickey)"],
      ] as const) {
        const failurePrompts: Array<string> = [];
        const err = yield* runWithBroker({
          target: targetFor({ identityFile: keyPath }),
          onPrompt: (prompt) => {
            failurePrompts.push(prompt);
            return "never-used";
          },
          preHostArgs: knownHostArgs(),
          remoteCommandArgs: ["echo", "NO"],
        }).pipe(Effect.flip);
        assert.instanceOf(err, SshCommandError, label);
        assert.deepEqual(failurePrompts, [], label);
        assert.include(err.message, expectedStderr, label);
      }
    }).pipe(Effect.provide(LIVE_LAYER)),
  );

  it.live(
    "refuses unknown host keys under BatchMode=no + askpass broker without looping or auto-accepting",
    () =>
      Effect.gen(function* () {
        const emptyKnownHosts = NodePath.join(fixture.tmpDir, "empty_known_hosts");
        const prompted: Array<string> = [];
        const hostKeyErr = yield* runWithBroker({
          target: certTarget(),
          onPrompt: (prompt) => {
            prompted.push(prompt);
            return "yes";
          },
          timeoutMs: 5_000,
          preHostArgs: [
            "-F",
            "/dev/null",
            "-o",
            `UserKnownHostsFile=${emptyKnownHosts}`,
            "-o",
            "GlobalKnownHostsFile=/dev/null",
          ],
          remoteCommandArgs: ["echo", "SHOULD_NOT_RUN"],
        }).pipe(Effect.flip);
        assert.instanceOf(hostKeyErr, SshCommandError);
        assert.deepEqual(prompted, []);
        assert.include(hostKeyErr.stderr, "Host key verification failed");
        assert.isFalse(NodeFS.existsSync(emptyKnownHosts));
      }).pipe(Effect.provide(LIVE_LAYER)),
  );

  it.live(
    "forwards exclusively on 127.0.0.1 even under ClearAllForwardings=yes and GatewayPorts=yes",
    () =>
      Effect.gen(function* () {
        const hardenedConfig = NodePath.join(fixture.tmpDir, "hardened_ssh_config");
        NodeFS.writeFileSync(
          hardenedConfig,
          [
            "Host *",
            "  ClearAllForwardings yes",
            "  GatewayPorts yes",
            `  UserKnownHostsFile ${fixture.knownHosts}`,
          ].join("\n") + "\n",
        );
        const backendServer = yield* Effect.acquireRelease(
          Effect.promise(() => startTcpResponder("TUNNEL_OK")),
          ({ server }) =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void));
            }),
        );
        const localForwardPort = yield* Effect.promise(() => reserveFreePort());
        const tunnelProc = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const proc = NodeChildProcess.spawn(
              "ssh",
              [
                "-v",
                "-F",
                hardenedConfig,
                ...baseSshArgs(certTarget(), { batchMode: "yes" }),
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ClearAllForwardings=no",
                "-o",
                "ControlMaster=no",
                "-o",
                "ControlPath=none",
                "-n",
                "-N",
                "-L",
                `127.0.0.1:${localForwardPort}:127.0.0.1:${backendServer.port}`,
                "--",
                `${fixture.user}@127.0.0.1`,
              ],
              { stdio: ["ignore", "ignore", "pipe"] },
            );
            yield* Effect.promise(() =>
              waitForStderrMatch(
                proc,
                /Entering interactive session|pledge: fork|Local connections to 127\.0\.0\.1:/u,
                "ssh tunnel",
              ),
            );
            return proc;
          }),
          (proc) =>
            Effect.sync(() => {
              proc.kill("SIGTERM");
            }),
        );
        assert.isNull(tunnelProc.exitCode);
        assert.equal(
          yield* Effect.promise(() => readSocketPayload("127.0.0.1", localForwardPort)),
          "TUNNEL_OK",
        );
        // On Linux, 127.0.0.2 is distinct from 127.0.0.1; refusing it proves GatewayPorts=yes did not widen to 0.0.0.0.
        if (HostProcess.Platform.defaultValue() === "linux") {
          const reachableOnOtherLoopback = yield* Effect.promise(() =>
            readSocketPayload("127.0.0.2", localForwardPort).then(
              () => true,
              () => false,
            ),
          );
          assert.isFalse(reachableOnOtherLoopback);
        }
      }).pipe(Effect.provide(LIVE_LAYER), Effect.scoped),
  );
});
