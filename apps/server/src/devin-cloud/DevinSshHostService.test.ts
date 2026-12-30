import type { DevinSshHost } from "@t3tools/contracts/devinCloud";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodePath from "node:path";

import * as DevinSsh from "./DevinSshHostService.ts";

interface RecordedRun {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string | undefined;
  killed: boolean;
}

type Reply = (run: RecordedRun) => {
  readonly exitCode: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  /** Stay running until killed, for terminate/lifecycle tests. */
  readonly hang?: boolean;
};

/** Mock ssh: records argv/stdin, never touches the network. */
const mockRunner =
  (runs: Array<RecordedRun>, reply: Reply): DevinSsh.SshRunner =>
  (input) => {
    const run: RecordedRun = {
      command: input.command,
      args: input.args,
      stdin: input.stdin,
      killed: false,
    };
    runs.push(run);
    const outcome = reply(run);
    if (outcome.stdout !== undefined) input.onOutput?.(outcome.stdout);
    if (outcome.stderr !== undefined) input.onOutput?.(outcome.stderr);
    let resolveDone: (result: DevinSsh.SshRunResult) => void = () => {};
    const done = new Promise<DevinSsh.SshRunResult>((resolve) => {
      resolveDone = resolve;
      if (outcome.hang !== true) {
        resolve({
          exitCode: outcome.exitCode,
          stdout: outcome.stdout ?? "",
          stderr: outcome.stderr ?? "",
        });
      }
    });
    return {
      done,
      kill: () => {
        run.killed = true;
        resolveDone({
          exitCode: null,
          stdout: outcome.stdout ?? "",
          stderr: outcome.stderr ?? "",
        });
      },
    };
  };

const host: DevinSshHost = {
  id: "desktop",
  label: "Desktop",
  host: "desktop.local",
  user: "marcus",
  port: 2222,
  identityFile: "/home/marcus/.ssh/id_ed25519",
  remoteCwd: "/srv/repo",
};

const remoteCommandOf = (run: RecordedRun): string => run.args[run.args.length - 1] ?? "";

const withService = <A, E>(
  hosts: ReadonlyArray<DevinSshHost>,
  runner: DevinSsh.SshRunner,
  use: (
    service: DevinSsh.DevinSshHostService["Service"],
  ) => Effect.Effect<A, E, DevinSsh.DevinSshHostService>,
) =>
  Effect.gen(function* () {
    const service = yield* DevinSsh.DevinSshHostService;
    return yield* use(service);
  }).pipe(Effect.provide(DevinSsh.layer(hosts, runner)));

/** Declared SRP repo whose contract covers packages/contracts/ (same fixture as the cloud tests). */
const makeDeclaredRepo = (): string => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devin-ssh-"));
  NodeFS.mkdirSync(NodePath.join(root, ".srp", "contracts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "manifest.yaml"),
    "repository:\n  id: urn:srp:example.org:repository:fixture\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "contracts", "contracts.json"),
    JSON.stringify({
      identity: "urn:srp:example.org:contract:fixture-contracts",
      compatibility: "unknown",
      "x-paths": ["packages/contracts/"],
    }),
  );
  return root;
};

/** Let the mock child's completion land in the session record. */
const settle = Effect.promise(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

describe("DevinSshHostService ssh argv", () => {
  it("is BatchMode publickey-only, args array, no password anywhere", () => {
    const args = DevinSsh.buildDevinSshArgs(host, "'devin' -p");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("PasswordAuthentication=no");
    expect(args).toContain("KbdInteractiveAuthentication=no");
    expect(args).toContain("PreferredAuthentications=publickey");
    expect(args).toContain("-i");
    expect(args).toContain("/home/marcus/.ssh/id_ed25519");
    expect(args).toContain("-p");
    expect(args).toContain("2222");
    const separator = args.indexOf("--");
    expect(args[separator + 1]).toBe("marcus@desktop.local");
    expect(args[separator + 2]).toBe("'devin' -p");
    expect(args.join(" ")).not.toMatch(/password(?!Authentication=no)/i);
  });

  it.effect("refuses injection-shaped hosts before any ssh runs", () =>
    Effect.gen(function* () {
      const runs: Array<RecordedRun> = [];
      const evil: Array<DevinSshHost> = [
        { id: "a", label: "A", host: "-oProxyCommand=touch /tmp/pwned" },
        { id: "b", label: "B", host: "ok.local", user: "-oProxyCommand=x" },
        { id: "c", label: "C", host: "ok.local", devinCommand: "devin; rm -rf /" },
        { id: "d", label: "D", host: "ok.local;id" },
        { id: "e", label: "E", host: "ok.local", remoteCwd: "/srv\nrm -rf /" },
      ];
      for (const candidate of evil) {
        const result = yield* withService(
          [candidate],
          mockRunner(runs, () => ({ exitCode: 0 })),
          (service) => service.testHost(candidate.id),
        );
        expect(result.ok).toBe(false);
        expect(result.detail).toContain("Refused before connecting");
        const started = yield* Effect.exit(
          withService(
            [candidate],
            mockRunner(runs, () => ({ exitCode: 0 })),
            (service) => service.startSession({ hostId: candidate.id, prompt: "hi" }),
          ),
        );
        expect(started._tag).toBe("Failure");
        if (started._tag === "Failure") expect(String(started.cause)).toContain("invalid");
      }
      expect(runs).toEqual([]);
    }),
  );
});

describe("DevinSshHostService.testHost", () => {
  it.effect("reports version and auth status from the host CLI", () =>
    Effect.gen(function* () {
      const runs: Array<RecordedRun> = [];
      const result = yield* withService(
        [host],
        mockRunner(runs, (run) =>
          remoteCommandOf(run).includes("auth status")
            ? { exitCode: 0, stdout: "Logged in as marcus\n" }
            : { exitCode: 0, stdout: "devin 1.2.3\n" },
        ),
        (service) => service.testHost("desktop"),
      );
      expect(result).toMatchObject({
        ok: true,
        devinVersion: "devin 1.2.3",
        authStatus: "Logged in as marcus",
      });
      expect(runs.map(remoteCommandOf)).toEqual(["'devin' --version", "'devin' auth status"]);
      expect(runs.every((run) => run.command === "ssh" && run.stdin === undefined)).toBe(true);
    }),
  );

  it.effect("a connection failure is a clear ok:false, not a throw", () =>
    Effect.gen(function* () {
      const result = yield* withService(
        [host],
        mockRunner([], () => ({
          exitCode: 255,
          stderr: "ssh: connect to host desktop.local port 2222: Connection refused\n",
        })),
        (service) => service.testHost("desktop"),
      );
      expect(result.ok).toBe(false);
      expect(result.detail).toContain("SSH connection to desktop.local failed");
      expect(result.detail).toContain("Connection refused");
    }),
  );

  it.effect("unknown host id is an error naming the missing configuration", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        withService(
          [host],
          mockRunner([], () => ({ exitCode: 0 })),
          (service) => service.testHost("nope"),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(String(result.cause)).toContain('no Devin SSH host "nope"');
      }
    }),
  );
});

describe("DevinSshHostService sessions", () => {
  it.effect("starts devin -p in the remote cwd with the SRP block on stdin, then completes", () =>
    Effect.gen(function* () {
      const root = makeDeclaredRepo();
      const runs: Array<RecordedRun> = [];
      const session = yield* withService(
        [host],
        mockRunner(runs, () => ({ exitCode: 0, stdout: "done: changed src/index.ts\n" })),
        (service) =>
          Effect.gen(function* () {
            const started = yield* service.startSession({
              hostId: "desktop",
              prompt: "Fix the bug",
              repositoryRoot: root,
            });
            expect(started.status).toBe("running");
            yield* settle;
            return yield* service.getSession(started.sessionId);
          }),
      );
      expect(session.status).toBe("completed");
      expect(session.exitCode).toBe(0);
      expect(session.output).toContain("done: changed src/index.ts");
      expect(runs).toHaveLength(1);
      expect(remoteCommandOf(runs[0]!)).toBe("cd '/srv/repo' && exec 'devin' -p");
      expect(runs[0]!.stdin).toContain("Fix the bug");
      expect(runs[0]!.stdin).toContain("<srp>");
      expect(runs[0]!.stdin).toContain("do not commit, push, or merge");
      // The instruction travels on stdin, never in argv.
      expect(runs[0]!.args.join(" ")).not.toContain("Fix the bug");
    }),
  );

  it.effect("a failed remote run lands as failed with the diagnostic", () =>
    Effect.gen(function* () {
      const session = yield* withService(
        [host],
        mockRunner([], () => ({ exitCode: 1, stderr: "not logged in\n" })),
        (service) =>
          Effect.gen(function* () {
            const started = yield* service.startSession({ hostId: "desktop", prompt: "hi" });
            yield* settle;
            return yield* service.getSession(started.sessionId);
          }),
      );
      expect(session.status).toBe("failed");
      expect(session.error).toContain("not logged in");
    }),
  );

  it.effect("terminate kills the ssh child and sticks", () =>
    Effect.gen(function* () {
      const runs: Array<RecordedRun> = [];
      const { terminated, after } = yield* withService(
        [host],
        mockRunner(runs, () => ({ exitCode: null, stdout: "working...\n", hang: true })),
        (service) =>
          Effect.gen(function* () {
            const started = yield* service.startSession({ hostId: "desktop", prompt: "hi" });
            const terminatedSession = yield* service.terminateSession(started.sessionId);
            yield* settle;
            const afterSession = yield* service.getSession(started.sessionId);
            return { terminated: terminatedSession, after: afterSession };
          }),
      );
      expect(runs[0]!.killed).toBe(true);
      expect(terminated.status).toBe("terminated");
      expect(after.status).toBe("terminated");
      expect(after.output).toContain("working...");
    }),
  );
});

describe("DevinSshHostService.gateProposal", () => {
  const gateWith = (diff: string, status: string, approved?: boolean) => {
    const root = makeDeclaredRepo();
    return withService(
      [host],
      mockRunner([], (run) => {
        const command = remoteCommandOf(run);
        if (command.includes("status --porcelain")) return { exitCode: 0, stdout: status };
        if (command.includes("diff")) return { exitCode: 0, stdout: diff };
        return { exitCode: 0, stdout: "done\n" };
      }),
      (service) =>
        Effect.gen(function* () {
          const started = yield* service.startSession({ hostId: "desktop", prompt: "hi" });
          return yield* service.gateProposal({
            sessionId: started.sessionId,
            repositoryRoot: root,
            ...(approved === undefined ? {} : { approved }),
          });
        }),
    );
  };

  it.effect("fetches the remote diff and waits for human approval on a clear change", () =>
    Effect.gen(function* () {
      const diff = "diff --git a/src/index.ts b/src/index.ts\n+++ b/src/index.ts\n+export {};\n";
      const result = yield* gateWith(diff, " M src/index.ts\0?? notes.md\0");
      expect(result.verdict.decision).toBe("awaiting-human-approval");
      // Untracked paths from status join the diff paths in the verdict.
      expect(result.verdict.changedPaths).toEqual(["src/index.ts", "notes.md"]);
      expect(result.diff).toBe(diff);
      expect(result.accepted).toBe(false);
    }),
  );

  it.effect("explicit approval accepts a clear verdict", () =>
    Effect.gen(function* () {
      const diff = "diff --git a/src/index.ts b/src/index.ts\n+++ b/src/index.ts\n+export {};\n";
      const result = yield* gateWith(diff, " M src/index.ts\0", true);
      expect(result.accepted).toBe(true);
    }),
  );

  it.effect("blocks a contract change without a System Change, even with approval", () =>
    Effect.gen(function* () {
      const diff =
        "diff --git a/packages/contracts/src/index.ts b/packages/contracts/src/index.ts\n+++ b/packages/contracts/src/index.ts\n+export {};\n";
      const judged = yield* gateWith(diff, " M packages/contracts/src/index.ts\0");
      expect(judged.verdict.decision).toBe("blocked");
      const approvedAttempt = yield* Effect.exit(
        gateWith(diff, " M packages/contracts/src/index.ts\0", true),
      );
      expect(approvedAttempt._tag).toBe("Failure");
      if (approvedAttempt._tag === "Failure") {
        expect(String(approvedAttempt.cause)).toContain("blocked");
      }
    }),
  );

  it.effect("no remote change is no evidence: blocked, never accepted", () =>
    Effect.gen(function* () {
      const result = yield* gateWith("", "");
      expect(result.verdict.decision).toBe("blocked");
      expect(result.verdict.reasons.join(" ")).toContain("not evidence");
    }),
  );
});
