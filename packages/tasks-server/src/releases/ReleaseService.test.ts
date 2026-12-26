import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ReleaseJob } from "@t3tools/tasks-contracts/v1";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  ProjectStoreV2,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import {
  ReleaseService,
  ReleaseServiceLive,
  buildReleaseChildEnv,
  buildSelfRestartScript,
  checkDeployedTreeCovers,
  computePnpmDepsFingerprint,
  detectInstalledMacApp,
  fastForwardCheckout,
  isSelfCueApp,
  parseRunningMacAppProcesses,
  persistentDeployWorkspacePaths,
  resolveDeployCommand,
  resolveReleaseStatePath,
  resolveRestartAppTarget,
  resolveUndeployedCommits,
  sweepStaleReleaseDirs,
} from "./ReleaseService.ts";

describe("resolveDeployCommand", () => {
  it("prefers an explicit project Deploy or Install script over repo defaults", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-test-"));
    try {
      const resolved = resolveDeployCommand({
        cwd: tmp,
        projectScripts: [
          {
            id: TrimmedNonEmptyString.make("s1"),
            name: TrimmedNonEmptyString.make("Deploy prod"),
            command: TrimmedNonEmptyString.make("pnpm run ship:prod"),
            icon: "build",
            runOnWorktreeCreate: false,
          },
        ],
      });
      expect(resolved).toEqual({ command: "pnpm run ship:prod", isAppInstall: false });
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects ./scripts/update-cue.sh as an app install command", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-test-"));
    try {
      NodeFS.mkdirSync(NodePath.join(tmp, "scripts"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(tmp, "scripts", "update-cue.sh"), "#!/bin/bash\n");
      const resolved = resolveDeployCommand({ cwd: tmp });
      expect(resolved).toEqual({
        command: "./scripts/update-cue.sh --no-sync",
        isAppInstall: true,
      });
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects ./scripts/install-app.sh and server/package.json deploy scripts", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-test-"));
    try {
      NodeFS.mkdirSync(NodePath.join(tmp, "scripts"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(tmp, "scripts", "install-app.sh"), "#!/bin/bash\n");
      expect(resolveDeployCommand({ cwd: tmp })).toEqual({
        command: "./scripts/install-app.sh",
        isAppInstall: true,
      });

      NodeFS.rmSync(NodePath.join(tmp, "scripts"), { recursive: true, force: true });
      NodeFS.mkdirSync(NodePath.join(tmp, "server"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmp, "server", "package.json"),
        JSON.stringify({ scripts: { deploy: "wrangler deploy" } }),
      );
      expect(resolveDeployCommand({ cwd: tmp })).toEqual({
        command: "npm --prefix server run deploy",
        isAppInstall: false,
      });
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects nested app install scripts like ParleyDesktop/scripts/install.sh", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-test-"));
    try {
      NodeFS.mkdirSync(NodePath.join(tmp, "ParleyDesktop", "scripts"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmp, "ParleyDesktop", "scripts", "install.sh"),
        "#!/bin/zsh\n",
      );
      NodeFS.mkdirSync(NodePath.join(tmp, "server"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmp, "server", "package.json"),
        JSON.stringify({ scripts: { deploy: "wrangler deploy" } }),
      );
      expect(resolveDeployCommand({ cwd: tmp })).toEqual({
        command: "./ParleyDesktop/scripts/install.sh",
        isAppInstall: true,
      });
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not treat a plain package.json build script as a deploy script", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-test-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(tmp, "package.json"),
        JSON.stringify({ scripts: { build: "vite build" } }),
      );
      expect(resolveDeployCommand({ cwd: tmp })).toBeNull();

      NodeFS.writeFileSync(
        NodePath.join(tmp, "package.json"),
        JSON.stringify({ scripts: { build: "vite build", deploy: "wrangler deploy" } }),
      );
      expect(resolveDeployCommand({ cwd: tmp })).toEqual({
        command: "npm run deploy",
        isAppInstall: false,
      });
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("isSelfCueApp", () => {
  it("returns true for Cue / update-cue.sh and false for Halo / Parley", () => {
    expect(isSelfCueApp({ command: "./scripts/update-cue.sh --no-sync" })).toBe(true);
    expect(isSelfCueApp({ projectTitle: "Cue" })).toBe(true);
    expect(isSelfCueApp({ appPath: "/Applications/Cue.app" })).toBe(true);
    expect(isSelfCueApp({ appPath: "/Applications/t3 code.app" })).toBe(true);

    expect(
      isSelfCueApp({
        projectTitle: "Halo",
        command: "./scripts/install-app.sh",
        appPath: "/Applications/Halo.app",
      }),
    ).toBe(false);
    expect(
      isSelfCueApp({
        projectTitle: "Parley",
        command: "./scripts/mac-release.sh",
        appPath: "/Applications/Parley.app",
      }),
    ).toBe(false);
  });
});

describe("detectInstalledMacApp", () => {
  it("parses Halo JSON stdout, ignores Cue.app, and falls back to project title match", () => {
    const appsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-apps-test-"));
    try {
      const haloApp = NodePath.join(appsDir, "Halo.app");
      const parleyApp = NodePath.join(appsDir, "Parley.app");
      const cueApp = NodePath.join(appsDir, "Cue.app");
      NodeFS.mkdirSync(NodePath.join(haloApp, "Contents"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(parleyApp, "Contents"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(cueApp, "Contents"), { recursive: true });

      const fromHaloJson = detectInstalledMacApp({
        stdout: 'build complete\n{"installed":"/Applications/Halo.app","ok":true}\n',
        projectTitle: "Halo",
        command: "./scripts/install-app.sh",
        applicationsDir: appsDir,
      });
      expect(fromHaloJson).toEqual({ appPath: haloApp, appName: "Halo" });

      const ignoredCue = detectInstalledMacApp({
        stdout: "Installed /Applications/Cue.app\n",
        projectTitle: "Other App",
        command: "./scripts/install-app.sh",
        applicationsDir: appsDir,
      });
      expect(ignoredCue).toBeNull();

      const selfCue = detectInstalledMacApp({
        stdout: '{"installed":"/Applications/Halo.app"}',
        projectTitle: "Cue",
        command: "./scripts/update-cue.sh --no-sync",
        applicationsDir: appsDir,
      });
      expect(selfCue).toBeNull();

      const fixedEpochSec = 1_700_000_000;
      NodeFS.utimesSync(parleyApp, fixedEpochSec, fixedEpochSec);
      const fallbackParley = detectInstalledMacApp({
        stdout: "built cleanly with no path printed",
        projectTitle: "Parley!",
        command: "./scripts/mac-release.sh",
        startedAtMs: fixedEpochSec * 1000,
        applicationsDir: appsDir,
      });
      expect(fallbackParley).toEqual({ appPath: parleyApp, appName: "Parley" });

      const untouchedParley = detectInstalledMacApp({
        stdout: "built cleanly with no path printed",
        projectTitle: "Parley!",
        command: "./scripts/mac-release.sh",
        startedAtMs: (fixedEpochSec + 60) * 1000,
        applicationsDir: appsDir,
      });
      expect(untouchedParley).toBeNull();
    } finally {
      NodeFS.rmSync(appsDir, { recursive: true, force: true });
    }
  });
});

describe("resolveRestartAppTarget", () => {
  it("resolves Cue.app for a non-'Cue' project title when jobIsSelfApp or record.isSelfApp is persisted", () => {
    const appsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-restart-apps-"));
    try {
      const cueApp = NodePath.join(appsDir, "Cue.app");
      NodeFS.mkdirSync(NodePath.join(cueApp, "Contents"), { recursive: true });

      expect(
        resolveRestartAppTarget({
          projectTitle: "My Cue Fork",
          applicationsDir: appsDir,
        }),
      ).toBeNull();

      expect(
        resolveRestartAppTarget({
          projectTitle: "My Cue Fork",
          jobIsSelfApp: true,
          applicationsDir: appsDir,
        }),
      ).toEqual({ appPath: cueApp, isSelfApp: true });

      expect(
        resolveRestartAppTarget({
          projectTitle: "My Cue Fork",
          record: { isSelfApp: true },
          applicationsDir: appsDir,
        }),
      ).toEqual({ appPath: cueApp, isSelfApp: true });
    } finally {
      NodeFS.rmSync(appsDir, { recursive: true, force: true });
    }
  });
});

function createTempGitRepo(prefix: string): string {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  NodeChildProcess.execFileSync("git", ["init"], { cwd: tmp });
  NodeChildProcess.execFileSync("git", ["config", "user.email", "test@cue.local"], { cwd: tmp });
  NodeChildProcess.execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
  NodeFS.writeFileSync(NodePath.join(tmp, "README.md"), "hello\n");
  NodeChildProcess.execFileSync("git", ["add", "."], { cwd: tmp });
  NodeChildProcess.execFileSync("git", ["commit", "-m", "init"], { cwd: tmp });
  return tmp;
}

function withTempCueHome(prefix: string): {
  readonly cueHome: string;
  readonly restore: () => void;
} {
  const cueHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  const prevCueHome = process.env.CUE_HOME;
  process.env.CUE_HOME = cueHome;
  return {
    cueHome,
    restore: () => {
      if (prevCueHome === undefined) delete process.env.CUE_HOME;
      else process.env.CUE_HOME = prevCueHome;
      NodeFS.rmSync(cueHome, { recursive: true, force: true });
    },
  };
}

it.effect("starts and completes a real isolated deploy job and notifies the thread", () => {
  const tmp = createTempGitRepo("cue-release-live-");
  const { restore: restoreCueHome } = withTempCueHome("cue-home-test-");

  const threadId = ThreadId.make("thread-deploy-test");
  const projectId = ProjectId.make("project-deploy-test");
  const dispatched: Array<unknown> = [];

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Deploy test",
              branch: "main",
              worktreePath: null,
            } as never),
          dispatch: (cmd: unknown) =>
            Effect.sync(() => {
              dispatched.push(cmd);
              return {} as never;
            }),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("Cue Test"),
              workspaceRoot: TrimmedNonEmptyString.make(tmp),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: "echo deployed-ok",
    });
    expect(started.status).toBe("running");

    const finalSnapshot = yield* releases.stream.pipe(
      Stream.filter((jobs) =>
        jobs.some((job) => job.id === started.id && job.status !== "running"),
      ),
      Stream.take(1),
      Stream.runHead,
    );
    const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
    expect(done?.status).toBe("succeeded");
    expect(done?.summary).toBe("Deployed cleanly.");
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect("deploy pushes unpushed commits to main before deploying", () => {
  const tmp = createTempGitRepo("cue-release-merge-");
  const origin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-origin-"));
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
  git(origin, "init", "--bare");
  git(tmp, "branch", "-M", "main");
  git(tmp, "remote", "add", "origin", origin);
  git(tmp, "push", "-u", "origin", "main");
  NodeFS.writeFileSync(NodePath.join(tmp, "README.md"), "unpushed\n");
  git(tmp, "commit", "-am", "unpushed work");
  const headSha = git(tmp, "rev-parse", "HEAD");
  const { restore: restoreCueHome } = withTempCueHome("cue-home-merge-test-");

  const threadId = ThreadId.make("thread-deploy-merge-test");
  const projectId = ProjectId.make("project-deploy-merge-test");

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Deploy merge test",
              branch: "main",
              worktreePath: null,
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("Merge Test"),
              workspaceRoot: TrimmedNonEmptyString.make(tmp),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: "echo deployed-ok",
    });
    const finalSnapshot = yield* releases.stream.pipe(
      Stream.filter((jobs) =>
        jobs.some((job) => job.id === started.id && job.status !== "running"),
      ),
      Stream.take(1),
      Stream.runHead,
    );
    const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
    expect(done?.status).toBe("succeeded");
    expect(done?.summary).toBe("Merged to main. Deployed cleanly.");
    expect(git(origin, "rev-parse", "main")).toBe(headSha);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(tmp, { recursive: true, force: true });
        NodeFS.rmSync(origin, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect("persists project release prefs and enforces autoRestartApp=false for Cue itself", () => {
  const haloDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-prefs-halo-"));
  const cueDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-prefs-cue-"));
  const { cueHome, restore: restoreCueHome } = withTempCueHome("cue-home-prefs-");

  const haloProjectId = ProjectId.make("project-halo");
  const cueProjectId = ProjectId.make("project-cue");

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({}),
        Layer.mock(ProjectStoreV2)({
          get: (id) => {
            if (id === haloProjectId) {
              return Effect.succeedSome({
                projectId: haloProjectId,
                title: TrimmedNonEmptyString.make("Halo"),
                workspaceRoot: TrimmedNonEmptyString.make(haloDir),
                scripts: [],
              } as never);
            }
            if (id === cueProjectId) {
              return Effect.succeedSome({
                projectId: cueProjectId,
                title: TrimmedNonEmptyString.make("Cue"),
                workspaceRoot: TrimmedNonEmptyString.make(cueDir),
                scripts: [],
              } as never);
            }
            return Effect.succeedNone;
          },
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const saved = yield* releases.setProjectReleasePrefs({
      projectId: haloProjectId,
      autoDeploy: true,
    });
    expect(saved).toEqual({
      projectId: haloProjectId,
      autoDeploy: true,
      autoRestartApp: true,
    });

    const updated = yield* releases.setProjectReleasePrefs({
      projectId: haloProjectId,
      autoRestartApp: false,
    });
    expect(updated).toEqual({
      projectId: haloProjectId,
      autoDeploy: true,
      autoRestartApp: false,
    });

    const cuePrefs = yield* releases.setProjectReleasePrefs({
      projectId: cueProjectId,
      autoDeploy: true,
      autoRestartApp: true,
    });
    expect(cuePrefs).toEqual({
      projectId: cueProjectId,
      autoDeploy: true,
      autoRestartApp: false,
    });

    const statePath = resolveReleaseStatePath();
    expect(statePath).toBe(NodePath.join(cueHome, "release-state.json"));
    const stat = NodeFS.statSync(statePath);
    expect(stat.mode & 0o777).toBe(0o600);
    const raw = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as {
      prefs: Record<string, { autoDeploy: boolean; autoRestartApp: boolean }>;
    };
    expect(raw.prefs[haloProjectId]).toEqual({ autoDeploy: true, autoRestartApp: false });
    expect(raw.prefs[cueProjectId]).toEqual({ autoDeploy: true, autoRestartApp: false });
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(haloDir, { recursive: true, force: true });
        NodeFS.rmSync(cueDir, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect("counts undeployed commits accurately since lastDeployedSha in a real git repo", () => {
  const repoDir = createTempGitRepo("cue-deploy-status-");
  const { restore: restoreCueHome } = withTempCueHome("cue-home-status-");

  NodeFS.writeFileSync(
    NodePath.join(repoDir, "package.json"),
    JSON.stringify({ scripts: { deploy: "echo ok" } }),
  );
  NodeChildProcess.execFileSync("git", ["add", "package.json"], { cwd: repoDir });
  NodeChildProcess.execFileSync("git", ["commit", "-m", "add deploy script"], { cwd: repoDir });

  const threadId = ThreadId.make("thread-status-test");
  const projectId = ProjectId.make("project-status-test");

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Status test",
              branch: "main",
              worktreePath: null,
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("Unique Sample App"),
              workspaceRoot: TrimmedNonEmptyString.make(repoDir),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;

    const initial = yield* releases.getDeployStatus({ threadId });
    expect(initial.hasDeployScript).toBe(true);
    expect(initial.isSelfApp).toBe(false);
    expect(initial.autoDeploy).toBe(false);
    expect(initial.autoRestartApp).toBe(true);
    expect(initial.lastDeployedSha).toBeNull();
    expect(initial.undeployedCommits).toBe(0);
    expect(initial.headSha).toBeTruthy();

    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: "echo deployed",
    });
    yield* releases.stream.pipe(
      Stream.filter((jobs) =>
        jobs.some((job) => job.id === started.id && job.status !== "running"),
      ),
      Stream.take(1),
      Stream.runHead,
    );

    const afterDeploy = yield* releases.getDeployStatus({ threadId });
    expect(afterDeploy.lastDeployedSha).toBe(initial.headSha);
    expect(afterDeploy.undeployedCommits).toBe(0);

    NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "one\n");
    NodeChildProcess.execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "commit 1"], { cwd: repoDir });

    NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "two\n");
    NodeChildProcess.execFileSync("git", ["add", "b.txt"], { cwd: repoDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "commit 2"], { cwd: repoDir });

    const afterCommits = yield* releases.getDeployStatus({ threadId });
    expect(afterCommits.lastDeployedSha).toBe(initial.headSha);
    expect(afterCommits.undeployedCommits).toBe(2);
    expect(afterCommits.headSha).not.toBe(initial.headSha);

    // Dirty tracked files suppress "commits ready" until committed so Deploy doesn't immediately fail.
    NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "two-dirty\n");
    const whileDirty = yield* releases.getDeployStatus({ threadId });
    expect(whileDirty.undeployedCommits).toBe(0);

    NodeChildProcess.execFileSync("git", ["add", "b.txt"], { cwd: repoDir });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "commit 3"], { cwd: repoDir });
    const afterCleanCommit = yield* releases.getDeployStatus({ threadId });
    expect(afterCleanCommit.undeployedCommits).toBe(3);

    NodeChildProcess.execFileSync("git", ["checkout", "--detach"], { cwd: repoDir });
    const detached = yield* releases.getDeployStatus({ threadId });
    expect(detached).toEqual({ ...afterCleanCommit, branch: "HEAD" });

    // A failed status (here a corrupt index) still reports the checked-out commit.
    NodeFS.writeFileSync(NodePath.join(repoDir, ".git", "index"), "corrupt");
    expect(yield* releases.getDeployStatus({ threadId })).toEqual(detached);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(repoDir, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect(
  "deploy from a worktree thread lands on main beside newer work and refreshes the thread",
  () => {
    const tmp = createTempGitRepo("cue-release-wt-");
    const origin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-wt-origin-"));
    const worktree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-wt-thread-"));
    NodeFS.rmSync(worktree, { recursive: true, force: true });
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
    git(origin, "init", "--bare");
    git(tmp, "branch", "-M", "main");
    git(tmp, "remote", "add", "origin", origin);
    git(tmp, "push", "-u", "origin", "main");
    git(tmp, "worktree", "add", "-b", "thread-x", worktree, "main");
    NodeFS.writeFileSync(NodePath.join(worktree, "feature.txt"), "thread work\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-m", "thread work");
    // Another thread landed first.
    NodeFS.writeFileSync(NodePath.join(tmp, "other.txt"), "other work\n");
    git(tmp, "add", ".");
    git(tmp, "commit", "-m", "other work");
    git(tmp, "push", "origin", "main");
    const { restore: restoreCueHome } = withTempCueHome("cue-home-wt-test-");

    const threadId = ThreadId.make("thread-deploy-wt-test");
    const projectId = ProjectId.make("project-deploy-wt-test");
    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId,
                title: "Worktree deploy test",
                branch: "thread-x",
                worktreePath: worktree,
              } as never),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("Worktree Test"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const started = yield* releases.start({
        kind: "deploy",
        threadId,
        command: "test -f feature.txt && test -f other.txt",
      });
      const finalSnapshot = yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === started.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );
      const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
      expect(done?.status).toBe("succeeded");
      expect(done?.prUrl).toBeNull();
      const originMain = git(origin, "rev-parse", "main");
      expect(git(origin, "show", `${originMain}:feature.txt`)).toBe("thread work");
      expect(git(origin, "show", `${originMain}:other.txt`)).toBe("other work");
      expect(git(worktree, "rev-parse", "HEAD")).toBe(originMain);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          NodeFS.rmSync(tmp, { recursive: true, force: true });
          NodeFS.rmSync(origin, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

it.effect("deploy merges a branch whose earlier work was already squash-merged", () => {
  const tmp = createTempGitRepo("cue-release-sq-");
  const origin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-sq-origin-"));
  const worktree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-sq-thread-"));
  NodeFS.rmSync(worktree, { recursive: true, force: true });
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
  const commit = (cwd: string, file: string, body: string) => {
    NodeFS.writeFileSync(NodePath.join(cwd, file), body);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", `${file}: ${body.trim()}`);
  };
  git(origin, "init", "--bare");
  git(tmp, "branch", "-M", "main");
  git(tmp, "remote", "add", "origin", origin);
  git(tmp, "push", "-u", "origin", "main");
  git(tmp, "worktree", "add", "-b", "thread-sq", worktree, "main");
  commit(worktree, "feature.txt", "draft\n");
  commit(worktree, "feature.txt", "final\n");
  // Earlier work landed on main as one squash commit, so the branch's own commits are not ancestors.
  commit(tmp, "feature.txt", "final\n");
  git(tmp, "push", "origin", "main");
  commit(worktree, "more.txt", "new work\n");
  const { restore: restoreCueHome } = withTempCueHome("cue-home-sq-test-");

  const threadId = ThreadId.make("thread-deploy-sq-test");
  const projectId = ProjectId.make("project-deploy-sq-test");
  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Squash deploy test",
              branch: "thread-sq",
              worktreePath: worktree,
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("Squash Test"),
              workspaceRoot: TrimmedNonEmptyString.make(tmp),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({ kind: "deploy", threadId, command: "true" });
    const finalSnapshot = yield* releases.stream.pipe(
      Stream.filter((jobs) =>
        jobs.some((job) => job.id === started.id && job.status !== "running"),
      ),
      Stream.take(1),
      Stream.runHead,
    );
    const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
    expect(done?.status).toBe("succeeded");
    const originMain = git(origin, "rev-parse", "main");
    expect(git(origin, "show", `${originMain}:feature.txt`)).toBe("final");
    expect(git(origin, "show", `${originMain}:more.txt`)).toBe("new work");
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(worktree, { recursive: true, force: true });
        NodeFS.rmSync(tmp, { recursive: true, force: true });
        NodeFS.rmSync(origin, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect(
  "getDeployStatus prefers newer project-level deploys over stale branch records and records baseBranch on merge deploy",
  () => {
    const tmp = createTempGitRepo("cue-release-base-");
    const origin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-base-origin-"));
    const worktree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-base-wt-"));
    NodeFS.rmSync(worktree, { recursive: true, force: true });
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
    const commit = (cwd: string, file: string, body: string) => {
      NodeFS.writeFileSync(NodePath.join(cwd, file), body);
      git(cwd, "add", ".");
      git(cwd, "commit", "-m", `${file}: ${body.trim()}`);
    };
    git(origin, "init", "--bare");
    git(tmp, "branch", "-M", "main");
    git(tmp, "remote", "add", "origin", origin);
    git(tmp, "push", "-u", "origin", "main");
    const oldMainSha = git(tmp, "rev-parse", "HEAD");

    git(tmp, "worktree", "add", "-b", "feature-branch", worktree, "main");
    commit(worktree, "next.txt", "ship it\n");

    const { cueHome, restore: restoreCueHome } = withTempCueHome("cue-home-base-test-");
    const projectId = ProjectId.make("project-deploy-base-test");
    const mainThreadId = ThreadId.make("thread-deploy-main-test");
    const featureThreadId = ThreadId.make("thread-deploy-feature-test");

    // Seed a stale main branch deploy record, simulating an earlier direct deploy on main.
    NodeFS.writeFileSync(
      NodePath.join(cueHome, "release-state.json"),
      JSON.stringify({
        deployments: {
          [`${projectId}:main`]: {
            lastDeployedSha: oldMainSha,
            lastDeployedAt: "2026-11-30T00:00:00.000Z",
          },
          [projectId]: {
            lastDeployedSha: oldMainSha,
            lastDeployedAt: "2026-11-30T00:00:00.000Z",
          },
        },
        prefs: {},
      }),
    );

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: (requestedId) =>
              Effect.succeed(
                requestedId === featureThreadId
                  ? ({
                      id: featureThreadId,
                      projectId,
                      title: "Feature deploy",
                      branch: "feature-branch",
                      worktreePath: worktree,
                    } as never)
                  : ({
                      id: mainThreadId,
                      projectId,
                      title: "Main thread",
                      branch: "main",
                      worktreePath: null,
                    } as never),
              ),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("Base Deploy Test"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [
                  {
                    id: "deploy",
                    name: "Deploy",
                    command: "true",
                    icon: "build",
                    runOnWorktreeCreate: false,
                  },
                ],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const started = yield* releases.start({
        kind: "deploy",
        threadId: featureThreadId,
        command: "true",
      });
      yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === started.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );

      // Pull the merged commit into the main checkout and verify main reports 0 undeployed commits.
      git(tmp, "pull", "--ff-only", "origin", "main");
      const mainStatus = yield* releases.getDeployStatus({ threadId: mainThreadId });
      expect(mainStatus.undeployedCommits).toBe(0);
      expect(mainStatus.lastDeployedSha).toBe(git(tmp, "rev-parse", "HEAD"));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          NodeFS.rmSync(tmp, { recursive: true, force: true });
          NodeFS.rmSync(origin, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

it.effect(
  "deploy from a fresh worktree without node_modules reuses dependencies from the main checkout",
  () => {
    const tmp = createTempGitRepo("cue-release-deps-");
    const worktree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-deps-wt-"));
    NodeFS.rmSync(worktree, { recursive: true, force: true });
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();

    NodeFS.writeFileSync(NodePath.join(tmp, "package.json"), JSON.stringify({ name: "demo" }));
    git(tmp, "add", "package.json");
    git(tmp, "commit", "-m", "add package.json");

    // Main checkout has node_modules; the fresh feature worktree does not.
    NodeFS.mkdirSync(NodePath.join(tmp, "node_modules", "demo-dep"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tmp, "node_modules", "demo-dep", "index.js"),
      "module.exports = 'ok';\n",
    );
    git(tmp, "worktree", "add", "-b", "fresh-wt", worktree, "HEAD");

    const { restore: restoreCueHome } = withTempCueHome("cue-home-deps-test-");
    const projectId = ProjectId.make("project-deploy-deps-test");
    const threadId = ThreadId.make("thread-deploy-deps-test");

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId,
                title: "Fresh worktree deploy",
                branch: "fresh-wt",
                worktreePath: worktree,
              } as never),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("Deps Test"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const started = yield* releases.start({
        kind: "deploy",
        threadId,
        command: "node -e \"require('./node_modules/demo-dep')\"",
      });
      const finalSnapshot = yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === started.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );
      const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
      expect(done?.status).toBe("succeeded");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

it.effect("refuses to deploy when tracked files have uncommitted edits", () => {
  const tmp = createTempGitRepo("cue-release-dirty-");
  const { restore: restoreCueHome } = withTempCueHome("cue-home-dirty-test-");
  NodeFS.writeFileSync(NodePath.join(tmp, "README.md"), "uncommitted edit\n");

  const projectId = ProjectId.make("project-deploy-dirty-test");
  const threadId = ThreadId.make("thread-deploy-dirty-test");

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Dirty deploy",
              branch: "main",
              worktreePath: null,
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("Dirty Test"),
              workspaceRoot: TrimmedNonEmptyString.make(tmp),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const error = yield* Effect.flip(releases.start({ kind: "deploy", threadId, command: "true" }));
    expect(error.message).toContain("Uncommitted changes");
    expect(error.message).toContain("README.md");
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect(
  "returns the existing running job on duplicate deploy triggers for the same commit",
  () => {
    const tmp = createTempGitRepo("cue-release-dedupe-");
    const { restore: restoreCueHome } = withTempCueHome("cue-home-dedupe-test-");

    const projectId = ProjectId.make("project-deploy-dedupe-test");
    const threadId = ThreadId.make("thread-deploy-dedupe-test");

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId,
                title: "Dedupe deploy",
                branch: "main",
                worktreePath: null,
              } as never),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("Dedupe Test"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const first = yield* releases.start({ kind: "deploy", threadId, command: "sleep 0.4" });
      const second = yield* releases.start({ kind: "deploy", threadId, command: "sleep 0.4" });
      expect(second.id).toBe(first.id);

      yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === first.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

it.effect("does not push to origin/main when the deploy build fails", () => {
  const tmp = createTempGitRepo("cue-release-failbuild-");
  const origin = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "cue-release-failbuild-origin-"),
  );
  const worktree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-release-failbuild-wt-"));
  NodeFS.rmSync(worktree, { recursive: true, force: true });
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
  git(origin, "init", "--bare");
  git(tmp, "branch", "-M", "main");
  git(tmp, "remote", "add", "origin", origin);
  git(tmp, "push", "-u", "origin", "main");
  const initialOriginMain = git(origin, "rev-parse", "main");

  git(tmp, "worktree", "add", "-b", "broken-feature", worktree, "main");
  NodeFS.writeFileSync(NodePath.join(worktree, "broken.txt"), "broken build\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", "broken work");

  const { restore: restoreCueHome } = withTempCueHome("cue-home-failbuild-");
  const threadId = ThreadId.make("thread-deploy-failbuild");
  const projectId = ProjectId.make("project-deploy-failbuild");

  const testLayer = ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              title: "Broken build test",
              branch: "broken-feature",
              worktreePath: worktree,
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: TrimmedNonEmptyString.make("FailBuild Test"),
              workspaceRoot: TrimmedNonEmptyString.make(tmp),
              scripts: [],
            } as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: "echo 'compile failed' >&2; exit 1",
    });
    const finalSnapshot = yield* releases.stream.pipe(
      Stream.filter((jobs) =>
        jobs.some((job) => job.id === started.id && job.status !== "running"),
      ),
      Stream.take(1),
      Stream.runHead,
    );
    const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
    expect(done?.status).toBe("failed");
    expect(done?.error).toContain("compile failed");
    // origin/main must stay completely untouched when the build fails.
    expect(git(origin, "rev-parse", "main")).toBe(initialOriginMain);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        restoreCueHome();
        NodeFS.rmSync(worktree, { recursive: true, force: true });
        NodeFS.rmSync(tmp, { recursive: true, force: true });
        NodeFS.rmSync(origin, { recursive: true, force: true });
      }),
    ),
    Effect.provide(testLayer),
  );
});

it.effect(
  "reports a clear PR message when origin rejects direct pushes to a protected branch",
  () => {
    const tmp = createTempGitRepo("cue-release-protected-");
    const origin = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "cue-release-protected-origin-"),
    );
    const worktree = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "cue-release-protected-wt-"),
    );
    NodeFS.rmSync(worktree, { recursive: true, force: true });
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
    git(origin, "init", "--bare");
    git(tmp, "branch", "-M", "main");
    git(tmp, "remote", "add", "origin", origin);
    git(tmp, "push", "-u", "origin", "main");

    // Simulate GitHub branch protection rejecting direct pushes to main.
    const hookPath = NodePath.join(origin, "hooks", "pre-receive");
    NodeFS.writeFileSync(
      hookPath,
      "#!/bin/sh\necho 'remote: error: GH006: Protected branch update failed for refs/heads/main.' >&2\nexit 1\n",
      { mode: 0o755 },
    );

    git(tmp, "worktree", "add", "-b", "pr-feature", worktree, "main");
    NodeFS.writeFileSync(NodePath.join(worktree, "feature.txt"), "needs pr\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-m", "pr feature");

    const { restore: restoreCueHome } = withTempCueHome("cue-home-protected-");
    const threadId = ThreadId.make("thread-deploy-protected");
    const projectId = ProjectId.make("project-deploy-protected");

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId,
                title: "Protected branch test",
                branch: "pr-feature",
                worktreePath: worktree,
              } as never),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("Protected Test"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const started = yield* releases.start({
        kind: "deploy",
        threadId,
        command: "echo build-ok",
      });
      const finalSnapshot = yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === started.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );
      const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
      expect(done?.status).toBe("failed");
      expect(done?.error).toContain("protected branch or PR required");
      expect(done?.error).toContain("pr-feature");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(worktree, { recursive: true, force: true });
          NodeFS.rmSync(tmp, { recursive: true, force: true });
          NodeFS.rmSync(origin, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

it.effect(
  "persists isSelfApp=true on deploy records for a Cue fork whose project title is not 'Cue'",
  () => {
    const tmp = createTempGitRepo("cue-release-self-fork-");
    NodeFS.mkdirSync(NodePath.join(tmp, "scripts"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tmp, "scripts", "update-cue.sh"),
      "#!/bin/bash\necho 'built cue fork ok'\n",
      { mode: 0o755 },
    );
    NodeChildProcess.execFileSync("git", ["add", "scripts/update-cue.sh"], { cwd: tmp });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "add update-cue script"], { cwd: tmp });

    const { restore: restoreCueHome } = withTempCueHome("cue-home-self-fork-");
    const projectId = ProjectId.make("project-cue-fork");
    const threadId = ThreadId.make("thread-cue-fork");

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                projectId,
                title: "Cue fork deploy",
                branch: "main",
                worktreePath: null,
              } as never),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: TrimmedNonEmptyString.make("My Cue Fork"),
                workspaceRoot: TrimmedNonEmptyString.make(tmp),
                scripts: [],
              } as never),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const started = yield* releases.start({ kind: "deploy", threadId });
      const finalSnapshot = yield* releases.stream.pipe(
        Stream.filter((jobs) =>
          jobs.some((job) => job.id === started.id && job.status !== "running"),
        ),
        Stream.take(1),
        Stream.runHead,
      );
      const done = Option.getOrUndefined(finalSnapshot)?.find((job) => job.id === started.id);
      expect(done?.status).toBe("succeeded");
      expect(done?.canRestart).toBe(false);
      expect(done?.outcome).toMatchObject({
        build: "succeeded",
        app: "unverified",
        installedSha: null,
        runningSha: null,
      });

      const persisted = JSON.parse(NodeFS.readFileSync(resolveReleaseStatePath(), "utf8")) as {
        deployments: Record<string, { lastDeployedSha: string; isSelfApp?: boolean }>;
      };
      expect(persisted.deployments[projectId]?.isSelfApp).toBe(true);
      expect(persisted.deployments[`${projectId}:${started.branch}`]?.isSelfApp).toBe(true);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  },
);

it.effect(
  "serializes concurrent deploys and release pref toggles without clobbering release-state.json",
  () => {
    const repoA = createTempGitRepo("cue-release-race-a-");
    const repoB = createTempGitRepo("cue-release-race-b-");
    const { restore: restoreCueHome } = withTempCueHome("cue-home-race-");

    const projectA = ProjectId.make("project-race-a");
    const projectB = ProjectId.make("project-race-b");
    const projectC = ProjectId.make("project-race-c");
    const projectD = ProjectId.make("project-race-d");
    const threadA = ThreadId.make("thread-race-a");
    const threadB = ThreadId.make("thread-race-b");

    const testLayer = ReleaseServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: (requestedId) =>
              Effect.succeed(
                requestedId === threadA
                  ? ({
                      id: threadA,
                      projectId: projectA,
                      title: "Deploy A",
                      branch: "main",
                      worktreePath: null,
                    } as never)
                  : ({
                      id: threadB,
                      projectId: projectB,
                      title: "Deploy B",
                      branch: "main",
                      worktreePath: null,
                    } as never),
              ),
            dispatch: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectStoreV2)({
            get: (id) => {
              if (id === projectA) {
                return Effect.succeedSome({
                  projectId: projectA,
                  title: TrimmedNonEmptyString.make("Project A"),
                  workspaceRoot: TrimmedNonEmptyString.make(repoA),
                  scripts: [],
                } as never);
              }
              if (id === projectB) {
                return Effect.succeedSome({
                  projectId: projectB,
                  title: TrimmedNonEmptyString.make("Project B"),
                  workspaceRoot: TrimmedNonEmptyString.make(repoB),
                  scripts: [],
                } as never);
              }
              return Effect.succeedNone;
            },
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const [jobA, jobB] = yield* Effect.all(
        [
          releases.start({ kind: "deploy", threadId: threadA, command: "echo deployed-a" }),
          releases.start({ kind: "deploy", threadId: threadB, command: "echo deployed-b" }),
          releases.setProjectReleasePrefs({
            projectId: projectA,
            autoDeploy: true,
            autoRestartApp: false,
          }),
          releases.setProjectReleasePrefs({
            projectId: projectB,
            autoDeploy: true,
            autoRestartApp: true,
          }),
          releases.setProjectReleasePrefs({
            projectId: projectC,
            autoDeploy: true,
          }),
          releases.setProjectReleasePrefs({
            projectId: projectD,
            autoDeploy: false,
            autoRestartApp: false,
          }),
        ],
        { concurrency: "unbounded" },
      );

      yield* releases.stream.pipe(
        Stream.filter((jobs) => {
          const doneA = jobs.find((job) => job.id === jobA.id);
          const doneB = jobs.find((job) => job.id === jobB.id);
          return (
            doneA !== undefined &&
            doneA.status !== "running" &&
            doneB !== undefined &&
            doneB.status !== "running"
          );
        }),
        Stream.take(1),
        Stream.runHead,
      );

      const persisted = JSON.parse(NodeFS.readFileSync(resolveReleaseStatePath(), "utf8")) as {
        deployments: Record<string, { lastDeployedSha: string; isSelfApp?: boolean }>;
        prefs: Record<string, { autoDeploy: boolean; autoRestartApp: boolean }>;
      };
      expect(persisted.deployments[projectA]?.lastDeployedSha).toBe(jobA.headSha);
      expect(persisted.deployments[projectA]?.isSelfApp).toBe(false);
      expect(persisted.deployments[projectB]?.lastDeployedSha).toBe(jobB.headSha);
      expect(persisted.deployments[projectB]?.isSelfApp).toBe(false);
      expect(persisted.prefs[projectA]).toEqual({ autoDeploy: true, autoRestartApp: false });
      expect(persisted.prefs[projectB]).toEqual({ autoDeploy: true, autoRestartApp: true });
      expect(persisted.prefs[projectC]).toEqual({ autoDeploy: true, autoRestartApp: true });
      expect(persisted.prefs[projectD]).toEqual({ autoDeploy: false, autoRestartApp: false });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          restoreCueHome();
          NodeFS.rmSync(repoA, { recursive: true, force: true });
          NodeFS.rmSync(repoB, { recursive: true, force: true });
        }),
      ),
      Effect.provide(testLayer),
    );
  },
);

describe("resolveUndeployedCommits", () => {
  it("clears undeployed commits when the installed app bundle was rebuilt externally after the commit", async () => {
    const repoDir = createTempGitRepo("cue-external-install-repo-");
    const appsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "cue-external-install-apps-"),
    );
    const git = (args: ReadonlyArray<string>, commitEpochSec?: number) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: repoDir,
        env:
          commitEpochSec === undefined
            ? process.env
            : {
                ...process.env,
                GIT_AUTHOR_DATE: `${commitEpochSec} +0000`,
                GIT_COMMITTER_DATE: `${commitEpochSec} +0000`,
              },
      })
        .toString()
        .trim();

    try {
      const baseEpoch = 1_796_680_000;
      NodeFS.writeFileSync(NodePath.join(repoDir, "v1.txt"), "v1\n");
      git(["add", "v1.txt"]);
      git(["commit", "-m", "v1"], baseEpoch);
      const deployedSha = git(["rev-parse", "HEAD"]);

      const appPath = NodePath.join(appsDir, "Parley.app");
      const plistPath = NodePath.join(appPath, "Contents", "Info.plist");
      NodeFS.mkdirSync(NodePath.dirname(plistPath), { recursive: true });
      NodeFS.writeFileSync(plistPath, '<plist version="1.0"><dict/></plist>');

      const record = {
        lastDeployedSha: deployedSha,
        lastDeployedAt: new Date((baseEpoch + 30) * 1000).toISOString(),
        appPath,
        isSelfApp: false,
      };

      // Commit landed after Cue's last recorded deploy.
      NodeFS.writeFileSync(NodePath.join(repoDir, "v2.txt"), "v2\n");
      git(["add", "v2.txt"]);
      git(["commit", "-m", "v2"], baseEpoch + 600);
      const v2Sha = git(["rev-parse", "HEAD"]);

      // App bundle still matches Cue's old deploy timestamp -> 1 commit ready.
      const oldTime = new Date((baseEpoch + 25) * 1000);
      NodeFS.utimesSync(plistPath, oldTime, oldTime);
      NodeFS.utimesSync(appPath, oldTime, oldTime);
      expect(
        await resolveUndeployedCommits({
          cwd: repoDir,
          headSha: v2Sha,
          projectTitle: "parley",
          isSelfApp: false,
          record,
          applicationsDir: appsDir,
        }),
      ).toEqual({ lastDeployedSha: deployedSha, undeployedCommits: 1 });

      // Agent thread rebuilt & reinstalled Parley.app after committing v2 -> 0 commits ready.
      const rebuiltTime = new Date((baseEpoch + 660) * 1000);
      NodeFS.utimesSync(plistPath, rebuiltTime, rebuiltTime);
      NodeFS.utimesSync(appPath, rebuiltTime, rebuiltTime);
      expect(
        await resolveUndeployedCommits({
          cwd: repoDir,
          headSha: v2Sha,
          projectTitle: "parley",
          isSelfApp: false,
          record,
          applicationsDir: appsDir,
        }),
      ).toEqual({ lastDeployedSha: deployedSha, undeployedCommits: 0 });

      // A subsequent commit made after that external install counts only the new commit.
      NodeFS.writeFileSync(NodePath.join(repoDir, "v3.txt"), "v3\n");
      git(["add", "v3.txt"]);
      git(["commit", "-m", "v3"], baseEpoch + 900);
      const v3Sha = git(["rev-parse", "HEAD"]);
      expect(
        await resolveUndeployedCommits({
          cwd: repoDir,
          headSha: v3Sha,
          projectTitle: "parley",
          isSelfApp: false,
          record,
          applicationsDir: appsDir,
        }),
      ).toEqual({ lastDeployedSha: deployedSha, undeployedCommits: 1 });
    } finally {
      NodeFS.rmSync(repoDir, { recursive: true, force: true });
      NodeFS.rmSync(appsDir, { recursive: true, force: true });
    }
  });
});

describe("buildSelfRestartScript", () => {
  it("produces valid POSIX shell syntax, strips ELECTRON_RUN_AS_NODE, and waits for host_pid before reopening", () => {
    const script = buildSelfRestartScript();
    const check = NodeChildProcess.spawnSync("/bin/sh", ["-n", "-c", script], { encoding: "utf8" });
    expect(check.status).toBe(0);
    expect(script).toContain("unset ELECTRON_RUN_AS_NODE");
    expect(script).toContain('kill -0 "$host_pid"');
    expect(script).toContain('open -a "$app"');
    expect(script).toContain('open -n -a "$app"');
  });
});

describe("buildReleaseChildEnv", () => {
  it("strips ELECTRON_RUN_AS_NODE so launched GUI apps do not exit as Node", () => {
    const env = buildReleaseChildEnv("/tmp/repo", {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      HOME: "/Users/test",
    });
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.HOME).toBe("/Users/test");
    expect(env.PATH).toContain("/tmp/repo/node_modules/.bin");
  });
});

describe("parseRunningMacAppProcesses", () => {
  it("matches only the main GUI app process and ignores Electron helpers and node child processes", () => {
    const psOutput = [
      "10358 Thu Dec 10 15:46:22 2026 /Applications/Cue.app/Contents/MacOS/Cue",
      "10373 Thu Dec 10 15:46:23 2026 /Applications/Cue.app/Contents/MacOS/Cue --require /Applications/Cue.app/Contents/Resources/app.asar/compileCache.cjs /Applications/Cue.app/Contents/Resources/app.asar/bin.mjs --bootstrap-fd 3",
      "42292 Thu Dec 10 22:07:15 2026 /Applications/Parley.app/Contents/MacOS/Parley",
      "42296 Thu Dec 10 22:07:16 2026 /Applications/Parley.app/Contents/MacOS/Parley --type=renderer",
      "42299 Thu Dec 10 22:07:16 2026 /Applications/Parley.app/Contents/MacOS/Parley /tmp/script.mjs",
    ].join("\n");

    const parley = parseRunningMacAppProcesses(psOutput, "/Applications/Parley.app", "Parley");
    expect(parley).toHaveLength(1);
    expect(parley[0]?.pid).toBe(42292);
    expect(parley[0]?.startedAtMs).toBe(Date.parse("Thu Dec 10 22:07:15 2026"));

    const cue = parseRunningMacAppProcesses(psOutput, "/Applications/Cue.app", "Cue");
    expect(cue).toHaveLength(1);
    expect(cue[0]?.pid).toBe(10358);
  });
});

describe("sweepStaleReleaseDirs", () => {
  it("sweeps dead-PID temp release worktrees and prunes git metadata while sparing live-PID builds", async () => {
    const repo = createTempGitRepo("cue-sweep-repo-");
    const { cueHome, restore } = withTempCueHome("cue-sweep-home-");
    const fixedNowMs = 1_796_900_000_000;
    const tmpBase = NodePath.join(cueHome, "tmp-releases");
    const orphanedDir = NodePath.join(tmpBase, `deploy-demo-abc12345-p99999999-${fixedNowMs}`);
    const liveDir = NodePath.join(tmpBase, `deploy-demo-def67890-p${process.pid}-${fixedNowMs}`);
    try {
      NodeFS.mkdirSync(tmpBase, { recursive: true });
      NodeChildProcess.execFileSync("git", ["worktree", "add", "--detach", orphanedDir, "HEAD"], {
        cwd: repo,
      });
      NodeChildProcess.execFileSync("git", ["worktree", "add", "--detach", liveDir, "HEAD"], {
        cwd: repo,
      });

      await sweepStaleReleaseDirs(fixedNowMs);

      expect(NodeFS.existsSync(orphanedDir)).toBe(false);
      expect(NodeFS.existsSync(liveDir)).toBe(true);
      const worktreeList = NodeChildProcess.execFileSync(
        "git",
        ["worktree", "list", "--porcelain"],
        {
          cwd: repo,
        },
      ).toString();
      expect(worktreeList).not.toContain(orphanedDir);
      expect(worktreeList).toContain(liveDir);
    } finally {
      restore();
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("checkDeployedTreeCovers", () => {
  it("treats reverts and already-deployed work as covered, but never hides real or unknown changes", async () => {
    const repo = createTempGitRepo("cue-tree-check-");
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd: repo }).toString().trim();
    const commit = (file: string, body: string) => {
      NodeFS.writeFileSync(NodePath.join(repo, file), body);
      git("add", ".");
      git("commit", "-m", file);
      return git("rev-parse", "HEAD");
    };
    try {
      git("branch", "-M", "main");
      const deployed = git("rev-parse", "HEAD");
      commit("x.txt", "x\n");
      git("revert", "--no-edit", "HEAD");
      const reverted = git("rev-parse", "HEAD");
      expect(await checkDeployedTreeCovers(repo, deployed, reverted)).toBe("covered");
      expect(
        await resolveUndeployedCommits({
          cwd: repo,
          headSha: reverted,
          projectTitle: "Tree Check Sample",
          isSelfApp: false,
          record: { lastDeployedSha: deployed, lastDeployedAt: "2026-12-01T00:00:00.000Z" },
          applicationsDir: repo,
        }),
      ).toEqual({ lastDeployedSha: deployed, undeployedCommits: 0 });

      // A thread branch whose work is already inside the deployed build.
      git("checkout", "-q", "-b", "thread", deployed);
      const threadHead = commit("feature.txt", "feature\n");
      git("checkout", "-q", "main");
      git("merge", "--no-ff", "--no-edit", threadHead);
      const deployedWithThread = commit("other.txt", "other\n");
      expect(await checkDeployedTreeCovers(repo, deployedWithThread, threadHead)).toBe("covered");

      const realChange = commit("real.txt", "real\n");
      expect(await checkDeployedTreeCovers(repo, deployedWithThread, realChange)).toBe("changes");

      git("checkout", "-q", "-b", "conflict", deployed);
      const conflicting = commit("other.txt", "conflicting\n");
      expect(await checkDeployedTreeCovers(repo, deployedWithThread, conflicting)).toBe("changes");

      const missing = "0123456789abcdef0123456789abcdef01234567";
      expect(await checkDeployedTreeCovers(repo, missing, conflicting)).toBe("unknown");
      const unknownBaseline = await resolveUndeployedCommits({
        cwd: repo,
        headSha: conflicting,
        projectTitle: "Tree Check Sample",
        isSelfApp: false,
        record: { lastDeployedSha: missing, lastDeployedAt: "2026-12-01T00:00:00.000Z" },
        applicationsDir: repo,
      });
      expect(unknownBaseline.undeployedCommits).toBeGreaterThan(0);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

interface ReleaseFixture {
  readonly root: string;
  readonly origin: string;
  readonly git: (cwd: string, ...args: string[]) => string;
  readonly commit: (cwd: string, file: string, body: string) => string;
  readonly addThreadWorktree: (branch: string, from: string) => string;
  readonly cleanup: () => void;
}

function createReleaseFixture(prefix: string): ReleaseFixture {
  const root = createTempGitRepo(`${prefix}-root-`);
  const origin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `${prefix}-origin-`));
  const worktrees: string[] = [];
  const { restore } = withTempCueHome(`${prefix}-home-`);
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd }).toString().trim();
  const commit = (cwd: string, file: string, body: string) => {
    NodeFS.writeFileSync(NodePath.join(cwd, file), body);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(origin, "init", "--bare");
  git(root, "branch", "-M", "main");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-u", "origin", "main");
  return {
    root,
    origin,
    git,
    commit,
    addThreadWorktree: (branch, from) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `${prefix}-${branch}-`));
      NodeFS.rmSync(dir, { recursive: true, force: true });
      git(root, "worktree", "add", "-b", branch, dir, from);
      worktrees.push(dir);
      return dir;
    },
    cleanup: () => {
      restore();
      for (const dir of [...worktrees, root, origin]) {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function releaseFixtureLayer(input: {
  readonly fixture: ReleaseFixture;
  readonly projectId: ProjectId;
  readonly threads: Record<
    string,
    { readonly branch: string; readonly worktreePath: string | null }
  >;
}) {
  return ReleaseServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService)({
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              projectId: input.projectId,
              title: `Thread ${threadId}`,
              ...input.threads[threadId],
            } as never),
          dispatch: () => Effect.succeed({} as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId: input.projectId,
              title: TrimmedNonEmptyString.make("Fixture App"),
              workspaceRoot: TrimmedNonEmptyString.make(input.fixture.root),
              scripts: [
                {
                  id: TrimmedNonEmptyString.make("deploy"),
                  name: TrimmedNonEmptyString.make("Deploy"),
                  command: TrimmedNonEmptyString.make("true"),
                  icon: "build",
                  runOnWorktreeCreate: false,
                },
              ],
            } as never),
        }),
      ),
    ),
  );
}

const awaitJob = (
  releases: ReleaseService["Service"],
  id: string,
  done: (job: ReleaseJob) => boolean = (job) => job.status !== "running",
) =>
  releases.stream.pipe(
    Stream.filter((jobs) => jobs.some((job) => job.id === id && done(job))),
    Stream.take(1),
    Stream.runHead,
    Effect.map((jobs) => Option.getOrUndefined(jobs)?.find((job) => job.id === id)),
  );

it.live(
  "auto deploy skips a build that changes nothing, while a manual deploy still builds",
  () => {
    const fixture = createReleaseFixture("cue-release-auto-skip");
    const marker = NodePath.join(
      fixture.origin,
      "..",
      `built-${NodePath.basename(fixture.origin)}`,
    );
    const threadId = ThreadId.make("thread-auto-skip");
    const projectId = ProjectId.make("project-auto-skip");
    const layer = releaseFixtureLayer({
      fixture,
      projectId,
      threads: { [threadId]: { branch: "main", worktreePath: null } },
    });

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const first = yield* releases.start({ kind: "deploy", threadId, command: "true" });
      expect((yield* awaitJob(releases, first.id))?.status).toBe("succeeded");
      const deployedMain = fixture.git(fixture.origin, "rev-parse", "main");

      fixture.commit(fixture.root, "x.txt", "x\n");
      fixture.git(fixture.root, "revert", "--no-edit", "HEAD");
      expect((yield* releases.getDeployStatus({ threadId })).undeployedCommits).toBe(0);

      const auto = yield* releases.start({
        kind: "deploy",
        threadId,
        command: `touch ${marker}`,
        trigger: "auto",
      });
      const skipped = yield* awaitJob(releases, auto.id);
      expect(skipped?.status).toBe("succeeded");
      expect(skipped?.step).toBe("Already deployed");
      expect(skipped?.outcome).toEqual({
        build: "skipped",
        push: "skipped",
        app: "not_applicable",
      });
      expect(NodeFS.existsSync(marker)).toBe(false);
      expect(fixture.git(fixture.origin, "rev-parse", "main")).toBe(deployedMain);

      const manual = yield* releases.start({
        kind: "deploy",
        threadId,
        command: `touch ${marker}`,
      });
      expect(manual.id).not.toBe(auto.id);
      const built = yield* awaitJob(releases, manual.id);
      expect(built?.status).toBe("succeeded");
      expect(built?.outcome).toEqual({
        build: "succeeded",
        push: "succeeded",
        app: "not_applicable",
      });
      expect(NodeFS.existsSync(marker)).toBe(true);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(marker, { force: true });
          fixture.cleanup();
        }),
      ),
      Effect.provide(layer),
    );
  },
);

it.effect("reports a deploy that ran but could not push as not pushed and keeps it ready", () => {
  const fixture = createReleaseFixture("cue-release-not-pushed");
  const hook = NodePath.join(fixture.origin, "hooks", "pre-receive");
  NodeFS.writeFileSync(hook, "#!/bin/sh\necho 'pre-receive hook declined' >&2\nexit 1\n");
  NodeFS.chmodSync(hook, 0o755);
  const worktree = fixture.addThreadWorktree("thread-np", "main");
  fixture.commit(worktree, "feature.txt", "feature\n");
  const mainThread = ThreadId.make("thread-not-pushed-main");
  const threadId = ThreadId.make("thread-not-pushed");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-not-pushed"),
    threads: {
      [mainThread]: { branch: "main", worktreePath: null },
      [threadId]: { branch: "thread-np", worktreePath: worktree },
    },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    // Main is already on origin, so this baseline deploy needs no push.
    const baseline = yield* releases.start({
      kind: "deploy",
      threadId: mainThread,
      command: "true",
    });
    expect((yield* awaitJob(releases, baseline.id))?.status).toBe("succeeded");
    const started = yield* releases.start({ kind: "deploy", threadId, command: "true" });
    const done = yield* awaitJob(releases, started.id);
    expect(done?.status).toBe("failed");
    expect(done?.step).toBe("Not pushed");
    expect(done?.error).toMatch(/^Deployed, but not pushed to main: the remote rejected/);
    expect(done?.outcome).toEqual({ build: "succeeded", push: "failed", app: "not_applicable" });
    expect((yield* releases.getDeployStatus({ threadId })).undeployedCommits).toBe(1);
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

it.live("merging preserves an unrelated release branch with unpublished work", () => {
  const fixture = createReleaseFixture("cue-release-collision");
  const { git, root, origin } = fixture;
  const worktree = fixture.addThreadWorktree("feature", "main");
  const head = fixture.commit(worktree, "feature.txt", "feature");
  const branch = `release/fixture-app-${head.slice(0, 8)}`;
  git(root, "switch", "-c", branch);
  const unpublished = fixture.commit(root, "private.txt", "unpublished");
  git(root, "switch", "main");
  const threadId = ThreadId.make("thread-collision");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-collision"),
    threads: { [threadId]: { branch: "feature", worktreePath: worktree } },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({ kind: "merge", threadId });
    expect((yield* awaitJob(releases, started.id))?.status).toBe("succeeded");
    expect(git(origin, "rev-parse", "main")).toBe(head);
    expect(git(root, "branch", "--points-at", unpublished, "--format=%(refname:short)")).toBe(
      branch,
    );
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

it.effect("does not push again when the work landed on main while it built", () => {
  const fixture = createReleaseFixture("cue-release-landed");
  const worktree = fixture.addThreadWorktree("thread-landed", "main");
  const headSha = fixture.commit(worktree, "feature.txt", "feature\n");
  const threadId = ThreadId.make("thread-landed");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-landed"),
    threads: { [threadId]: { branch: "thread-landed", worktreePath: worktree } },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: `git push origin ${headSha}:refs/heads/main`,
    });
    const done = yield* awaitJob(releases, started.id);
    expect(done?.status).toBe("succeeded");
    expect(done?.summary).toBe("Deployed cleanly.");
    expect(done?.outcome?.push).toBe("not_needed");
    expect(fixture.git(fixture.origin, "rev-parse", "main")).toBe(headSha);
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

// Live clock: the queue compares when deploys finished against when jobs were queued.
it.live("a queued deploy shows its position and stops before building unreviewed commits", () => {
  const fixture = createReleaseFixture("cue-release-queue");
  const gate = NodePath.join(fixture.root, ".git", "release-gate");
  const first = fixture.addThreadWorktree("thread-a", "main");
  const second = fixture.addThreadWorktree("thread-b", "main");
  fixture.commit(first, "a.txt", "a\n");
  fixture.commit(second, "b1.txt", "b1\n");
  const firstThread = ThreadId.make("thread-queue-a");
  const secondThread = ThreadId.make("thread-queue-b");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-queue"),
    threads: {
      [firstThread]: { branch: "thread-a", worktreePath: first },
      [secondThread]: { branch: "thread-b", worktreePath: second },
    },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const running = yield* releases.start({
      kind: "deploy",
      threadId: firstThread,
      command: `while [ ! -f ${gate} ]; do sleep 0.05; done`,
    });
    yield* awaitJob(releases, running.id, (job) => job.step === "Running deploy build…");
    const queued = yield* releases.start({
      kind: "deploy",
      threadId: secondThread,
      command: "test -f a.txt && test -f b2.txt",
    });
    expect((yield* awaitJob(releases, queued.id, (job) => job.queuePosition === 1))?.step).toBe(
      "Waiting for another deploy to finish…",
    );

    fixture.commit(second, "b2.txt", "b2\n");
    NodeFS.writeFileSync(gate, "go\n");

    const done = yield* awaitJob(releases, queued.id);
    expect(done?.status).toBe("failed");
    expect(done?.error).toContain("checkout changed while queued");
    expect(done?.headSha).toBe(queued.headSha);
    expect(done?.queuePosition).toBeUndefined();
    expect(done?.outcome?.build).toBe("skipped");
    expect(fixture.git(fixture.origin, "rev-parse", "main")).toBe(
      fixture.git(first, "rev-parse", "HEAD"),
    );
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

// Live clock: the queue compares when deploys finished against when jobs were queued.
it.live("a queued deploy already shipped by the deploy ahead of it skips its build", () => {
  const fixture = createReleaseFixture("cue-release-covered");
  const gate = NodePath.join(fixture.root, ".git", "release-gate");
  const marker = NodePath.join(fixture.root, ".git", "dependent-built");
  const base = fixture.addThreadWorktree("thread-base", "main");
  const baseHead = fixture.commit(base, "a1.txt", "a1\n");
  const tip = fixture.addThreadWorktree("thread-tip", baseHead);
  fixture.commit(tip, "a2.txt", "a2\n");
  const baseThread = ThreadId.make("thread-covered-base");
  const tipThread = ThreadId.make("thread-covered-tip");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-covered"),
    threads: {
      [baseThread]: { branch: "thread-base", worktreePath: base },
      [tipThread]: { branch: "thread-tip", worktreePath: tip },
    },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const running = yield* releases.start({
      kind: "deploy",
      threadId: tipThread,
      command: `while [ ! -f ${gate} ]; do sleep 0.05; done`,
    });
    yield* awaitJob(releases, running.id, (job) => job.step === "Running deploy build…");
    const dependent = yield* releases.start({
      kind: "deploy",
      threadId: baseThread,
      command: `touch ${marker}`,
    });
    yield* awaitJob(releases, dependent.id, (job) => job.queuePosition === 1);
    NodeFS.writeFileSync(gate, "go\n");

    const done = yield* awaitJob(releases, dependent.id);
    expect(done?.status).toBe("succeeded");
    expect(done?.step).toBe("Already deployed");
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect((yield* awaitJob(releases, running.id))?.status).toBe("succeeded");
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

describe("fastForwardCheckout", () => {
  it("moves a checkout only when no staged, tracked, untracked or ignored work could be lost", async () => {
    const fixture = createReleaseFixture("cue-release-ff");
    try {
      const { git, commit } = fixture;
      const thread = fixture.addThreadWorktree("thread-ff", "main");
      NodeFS.writeFileSync(NodePath.join(thread, ".gitignore"), "dist/\n");
      const headSha = commit(thread, ".gitignore", "dist/\n");
      commit(fixture.root, "notes.txt", "from main\n");
      git(fixture.root, "merge", "--no-edit", headSha);
      NodeFS.mkdirSync(NodePath.join(fixture.root, "dist"));
      NodeFS.writeFileSync(NodePath.join(fixture.root, "dist", "out.txt"), "tracked on main\n");
      git(fixture.root, "add", "-f", "dist/out.txt");
      git(fixture.root, "commit", "-m", "track dist/out.txt");
      const mergedSha = git(fixture.root, "rev-parse", "HEAD");
      const move = () =>
        fastForwardCheckout({
          dir: thread,
          branch: "thread-ff",
          fromSha: headSha,
          toSha: mergedSha,
        });
      const read = (file: string) => NodeFS.readFileSync(NodePath.join(thread, file), "utf8");

      NodeFS.mkdirSync(NodePath.join(thread, "dist"));
      NodeFS.writeFileSync(NodePath.join(thread, "dist", "out.txt"), "local build\n");
      expect(await move()).toBe(false);
      expect(read("dist/out.txt")).toBe("local build\n");
      NodeFS.rmSync(NodePath.join(thread, "dist"), { recursive: true });

      NodeFS.writeFileSync(NodePath.join(thread, "notes.txt"), "agent notes\n");
      expect(await move()).toBe(false);
      expect(read("notes.txt")).toBe("agent notes\n");
      NodeFS.rmSync(NodePath.join(thread, "notes.txt"));

      NodeFS.writeFileSync(NodePath.join(thread, "README.md"), "staged edit\n");
      git(thread, "add", "README.md");
      expect(await move()).toBe(false);
      expect(git(thread, "diff", "--cached", "--name-only")).toBe("README.md");
      git(thread, "reset", "-q", "README.md");
      git(thread, "checkout", "--", "README.md");

      const concurrent = commit(thread, "agent.txt", "agent commit\n");
      expect(await move()).toBe(false);
      expect(git(thread, "rev-parse", "HEAD")).toBe(concurrent);
      git(thread, "reset", "-q", "--keep", headSha);

      NodeFS.writeFileSync(NodePath.join(thread, "scratch.txt"), "untouched\n");
      expect(await move()).toBe(true);
      expect(git(thread, "rev-parse", "HEAD")).toBe(mergedSha);
      expect(read("scratch.txt")).toBe("untouched\n");
      expect(read("notes.txt")).toBe("from main\n");
    } finally {
      fixture.cleanup();
    }
  });
});

it.effect("never pushes a build that missed commits landing on main during it", () => {
  const fixture = createReleaseFixture("cue-release-base-moved");
  const worktree = fixture.addThreadWorktree("thread-moved", "main");
  const headSha = fixture.commit(worktree, "feature.txt", "feature\n");
  const otherSha = fixture.commit(fixture.root, "other.txt", "other\n");
  const threadId = ThreadId.make("thread-base-moved");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("project-base-moved"),
    threads: { [threadId]: { branch: "thread-moved", worktreePath: worktree } },
  });

  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const started = yield* releases.start({
      kind: "deploy",
      threadId,
      command: `git -C ${fixture.root} push -q origin main`,
    });
    const done = yield* awaitJob(releases, started.id);
    expect(done?.status).toBe("failed");
    expect(done?.step).toBe("Not pushed");
    expect(done?.error).toContain("this build did not include them");
    expect(done?.outcome).toEqual({ build: "succeeded", push: "failed", app: "not_applicable" });
    expect(fixture.git(fixture.origin, "rev-parse", "main")).toBe(otherSha);
    expect(fixture.git(worktree, "rev-parse", "HEAD")).toBe(headSha);
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

it.effect.each([
  ["changes tracked files", "echo changed >> feature.txt && git add feature.txt", "tracked files"],
  ["switches to another commit", "git switch --detach HEAD^", "off the merged commit"],
] as const)("does not publish a build that %s", ([, command, reason]) => {
  const fixture = createReleaseFixture("cue-build-source");
  const initial = fixture.git(fixture.origin, "rev-parse", "main");
  const worktree = fixture.addThreadWorktree("feature", "main");
  const head = fixture.commit(worktree, "feature.txt", "original\n");
  const threadId = ThreadId.make("build-source");
  const layer = releaseFixtureLayer({
    fixture,
    projectId: ProjectId.make("build-source"),
    threads: { [threadId]: { branch: "feature", worktreePath: worktree } },
  });
  return Effect.gen(function* () {
    const releases = yield* ReleaseService;
    const job = yield* releases.start({ kind: "deploy", threadId, command });
    const result = yield* awaitJob(releases, job.id);
    expect(result?.step).toBe("Not pushed");
    expect(result?.error).toContain(reason);
    expect(fixture.git(fixture.origin, "rev-parse", "main")).toBe(initial);
    expect(fixture.git(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(fixture.git(worktree, "status", "--porcelain")).toBe("");
  }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
});

it.effect(
  "reuses the persistent deploy workspace across deploys and skips vp install when manifests are unchanged",
  () => {
    const fixture = createReleaseFixture("cue-persistent-workspace");
    fixture.commit(fixture.root, ".gitignore", "node_modules/\n.install-count\n");
    fixture.commit(fixture.root, "package.json", '{"name":"demo","version":"1.0.0"}\n');
    fixture.commit(fixture.root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    fixture.git(fixture.root, "push", "-q", "origin", "main");

    const installCountPath = NodePath.join(fixture.root, ".install-count");
    const fakeVpDir = NodePath.join(fixture.root, "node_modules", ".bin");
    NodeFS.mkdirSync(fakeVpDir, { recursive: true });
    const fakeVp = NodePath.join(fakeVpDir, "vp");
    NodeFS.writeFileSync(
      fakeVp,
      `#!/bin/sh
set -eu
echo 1 >> "${installCountPath}"
mkdir -p node_modules/.bin
printf 'ok\\n' > node_modules/.modules.yaml
printf '#!/bin/sh\\nexit 0\\n' > node_modules/.bin/vp
chmod +x node_modules/.bin/vp
`,
      { mode: 0o755 },
    );

    const worktree = fixture.addThreadWorktree("feat-persist", "main");
    fixture.commit(worktree, "src.txt", "v1\n");
    const threadId = ThreadId.make("thread-persist");
    const layer = releaseFixtureLayer({
      fixture,
      projectId: ProjectId.make("project-persist"),
      threads: { [threadId]: { branch: "feat-persist", worktreePath: worktree } },
    });

    return Effect.gen(function* () {
      const releases = yield* ReleaseService;
      const job1 = yield* releases.start({ kind: "deploy", threadId, command: "true" });
      const res1 = yield* awaitJob(releases, job1.id);
      expect(res1?.status).toBe("succeeded");
      expect(NodeFS.readFileSync(installCountPath, "utf8").trim().split("\n")).toHaveLength(1);

      // Second deploy changes only a non-manifest source file: persistent workspace reuses node_modules.
      fixture.commit(worktree, "src.txt", "v2\n");
      const job2 = yield* releases.start({ kind: "deploy", threadId, command: "true" });
      const res2 = yield* awaitJob(releases, job2.id);
      expect(res2?.status).toBe("succeeded");
      expect(NodeFS.readFileSync(installCountPath, "utf8").trim().split("\n")).toHaveLength(1);

      // Third deploy changes pnpm-lock.yaml: fingerprint changes and vp install re-runs.
      fixture.commit(worktree, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n# updated\n");
      const job3 = yield* releases.start({ kind: "deploy", threadId, command: "true" });
      const res3 = yield* awaitJob(releases, job3.id);
      expect(res3?.status).toBe("succeeded");
      expect(NodeFS.readFileSync(installCountPath, "utf8").trim().split("\n")).toHaveLength(2);
    }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
  },
);

it.effect(
  "falls back to an isolated throwaway worktree when another live PID locks the persistent workspace",
  () => {
    const fixture = createReleaseFixture("cue-locked-workspace");
    const worktree = fixture.addThreadWorktree("feat-locked", "main");
    fixture.commit(worktree, "a.txt", "hello\n");
    const threadId = ThreadId.make("thread-locked");
    const layer = releaseFixtureLayer({
      fixture,
      projectId: ProjectId.make("project-locked"),
      threads: { [threadId]: { branch: "feat-locked", worktreePath: worktree } },
    });
    const commonDir = NodePath.resolve(
      fixture.root,
      fixture.git(fixture.root, "rev-parse", "--git-common-dir"),
    );
    const paths = persistentDeployWorkspacePaths(commonDir, "Fixture App");
    const ranInPath = NodePath.join(fixture.root, ".ran-in");

    return Effect.gen(function* () {
      NodeFS.mkdirSync(paths.lockDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(paths.lockDir, "pid"), `${process.pid}\n`);
      const releases = yield* ReleaseService;
      const job = yield* releases.start({
        kind: "deploy",
        threadId,
        command: `pwd > "${ranInPath}"`,
      });
      const result = yield* awaitJob(releases, job.id);
      expect(result?.status).toBe("succeeded");
      const usedDir = NodePath.basename(NodeFS.readFileSync(ranInPath, "utf8").trim());
      expect(usedDir).not.toBe(NodePath.basename(paths.dir));
      expect(usedDir).toMatch(/^deploy-fixture-app-/);
      expect(NodeFS.existsSync(paths.lockDir)).toBe(true);
      const fingerprint = yield* Effect.promise(() =>
        computePnpmDepsFingerprint(worktree, "vp", []),
      );
      expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }).pipe(Effect.ensuring(Effect.sync(fixture.cleanup)), Effect.provide(layer));
  },
);
