import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import {
  pairSessionIdsIn,
  placeSession,
  type SessionPlacementInput,
  transcriptOrigin,
} from "./sessionPlacement.ts";

const SESSION = "0b7c2a1e-5f3d-4c1a-9e8b-1d2f3a4b5c6d";
const DEV = ProjectId.make("project-dev");
const REPO = ProjectId.make("project-repo");
const WEB = ProjectId.make("project-web");
const FIX = ProjectId.make("project-fix");

const dev = { id: DEV, workspaceRoot: "/home/someone/dev" };
const repo = { id: REPO, workspaceRoot: "/home/someone/dev/repo" };
const web = { id: WEB, workspaceRoot: "/home/someone/dev/repo/packages/web" };
const worktreeRoot = "/home/someone/dev/repo-worktrees/fix";
const fixWorktree = {
  checkoutRoot: worktreeRoot,
  mainCheckout: "/home/someone/dev/repo",
  worktree: { path: worktreeRoot, branch: "fix" },
};
const mainCheckout = {
  checkoutRoot: "/home/someone/dev/repo",
  mainCheckout: "/home/someone/dev/repo",
  worktree: null,
};

const input = (fields: Partial<SessionPlacementInput>): SessionPlacementInput => ({
  sessionId: SESSION,
  cwd: "/home/someone/dev/repo",
  checkout: null,
  projects: [repo],
  names: [],
  pairSessionIds: new Set(),
  ...fields,
});

describe("placeSession", () => {
  it.each<[string, Partial<SessionPlacementInput>, ReturnType<typeof placeSession>]>([
    [
      "a project root",
      { checkout: mainCheckout },
      { _tag: "Project", projectId: REPO, worktree: null },
    ],
    [
      "a subdirectory of a project root",
      { cwd: "/home/someone/dev/repo/packages/api", checkout: mainCheckout },
      { _tag: "Project", projectId: REPO, worktree: null },
    ],
    [
      "a subdirectory outside git",
      { cwd: "/home/someone/dev/repo/notes" },
      { _tag: "Project", projectId: REPO, worktree: null },
    ],
    [
      "a linked worktree root",
      { cwd: worktreeRoot, checkout: fixWorktree },
      { _tag: "Project", projectId: REPO, worktree: fixWorktree.worktree },
    ],
    [
      "a subdirectory of a linked worktree, mapped onto the nested project it mirrors",
      {
        cwd: `${worktreeRoot}/packages/web/src`,
        checkout: fixWorktree,
        projects: [repo, web],
      },
      { _tag: "Project", projectId: WEB, worktree: fixWorktree.worktree },
    ],
    [
      "nested projects, picking the deepest",
      {
        cwd: "/home/someone/dev/repo/packages/web/src",
        checkout: mainCheckout,
        projects: [dev, repo, web],
      },
      { _tag: "Project", projectId: WEB, worktree: null },
    ],
    [
      "a worktree under ~/dev, in its repository's project rather than ~/dev",
      { cwd: `${worktreeRoot}/src`, checkout: fixWorktree, projects: [dev, repo] },
      { _tag: "Project", projectId: REPO, worktree: fixWorktree.worktree },
    ],
    [
      "a linked worktree opened as its own project, there and not in the main checkout's",
      {
        cwd: `${worktreeRoot}/src`,
        checkout: fixWorktree,
        projects: [repo, { id: FIX, workspaceRoot: worktreeRoot }],
      },
      { _tag: "Project", projectId: FIX, worktree: null },
    ],
    [
      "a worktree whose repository has no project, in a folder that contains the worktree",
      {
        cwd: worktreeRoot,
        checkout: { ...fixWorktree, mainCheckout: "/srv/repo" },
        projects: [dev, repo],
      },
      { _tag: "Project", projectId: DEV, worktree: null },
    ],
    [
      "a folder no project contains, ignoring a sibling that shares a name prefix",
      { cwd: "/home/someone/dev/repository", projects: [repo] },
      { _tag: "Skip", reason: "no-project" },
    ],
    ["no projects at all", { projects: [] }, { _tag: "Skip", reason: "no-project" }],
  ])("places a session in %s", (_name, fields, expected) => {
    expect(placeSession(input(fields))).toEqual(expected);
  });

  it("skips dispatch pair sessions by name suffix or pair record", () => {
    for (const name of [
      "x-drv",
      "x-driver",
      "rucode-sup",
      "x-super",
      "spring-clean-a-supervisor",
    ]) {
      expect(placeSession(input({ names: [null, name] }))).toEqual({
        _tag: "Skip",
        reason: "pair-session",
      });
    }
    expect(placeSession(input({ names: ["x-drive"] }))._tag).toBe("Project");
    expect(placeSession(input({ pairSessionIds: new Set([SESSION]) }))).toEqual({
      _tag: "Skip",
      reason: "pair-session",
    });
  });

  it("skips native pair sessions, current and previous, so terminal import never takes them", () => {
    const driverSession = SESSION;
    const supervisorSession = "1c8d3b2f-6a4e-4d2b-8f9c-2e3a4b5c6d7e";
    const previousSupervisor = "2d9e4c3a-7b5f-4e3c-9a0d-3f4b5c6d7e8f";
    const record = JSON.stringify({
      host: "rucode",
      native: { parent_thread_id: "thread:planner" },
      driver: { thread_id: "thread:dp-pair:dpi-0123", session_id: driverSession, previous: [] },
      supervisor: {
        thread_id: "thread:dp-pair:dpi-4567",
        session_id: supervisorSession,
        previous: [{ session_id: previousSupervisor }],
      },
    });
    const pairSessionIds = new Set(pairSessionIdsIn(record));
    expect(pairSessionIds).toEqual(new Set([driverSession, supervisorSession, previousSupervisor]));
    for (const sessionId of [driverSession, supervisorSession, previousSupervisor]) {
      expect(placeSession(input({ sessionId, pairSessionIds }))).toEqual({
        _tag: "Skip",
        reason: "pair-session",
      });
    }
    expect(
      placeSession(input({ sessionId: "3e0f5d4b-8c6a-4f4d-8b1e-4a5b6c7d8e9f", pairSessionIds })),
    ).toEqual({ _tag: "Project", projectId: REPO, worktree: null });
  });
});

describe("pairSessionIdsIn", () => {
  it("finds every session id a pair record names, whatever its shape", () => {
    const record = JSON.stringify({
      driver: { sessionId: SESSION },
      supervisor: "1c8d3b2f-6a4e-4d2b-8f9c-2e3a4b5c6d7e",
      slug: "spring-clean-a",
    });
    expect(pairSessionIdsIn(record)).toEqual([SESSION, "1c8d3b2f-6a4e-4d2b-8f9c-2e3a4b5c6d7e"]);
  });
});

describe("transcriptOrigin", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it("reads the entrypoint and cwd of the first record that has an entrypoint", () => {
    const text = [
      JSON.stringify({ type: "custom-title", customTitle: "x" }),
      JSON.stringify({ type: "user", entrypoint: "cli", cwd: "/home/someone/dev/repo" }),
      JSON.stringify({ type: "user", entrypoint: "t3-code", cwd: "/elsewhere" }),
      "",
    ].join("\n");
    expect(transcriptOrigin(encode(text))).toEqual({
      entrypoint: "cli",
      cwd: "/home/someone/dev/repo",
    });
  });

  it("is null when no complete record names an entrypoint", () => {
    expect(transcriptOrigin(encode('{"type":"user","entrypoint":"cli"'))).toBeNull();
  });
});
