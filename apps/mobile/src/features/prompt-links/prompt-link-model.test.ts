import {
  createPendingNewTaskPromptLink,
  newThreadLinkNeedsScratchProject,
  parseNewThreadLink,
} from "@t3tools/client-runtime/prompt-links";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  linkedThreadDraftAction,
  promptLinkSearchFromParams,
  stepPendingPromptLink,
} from "./prompt-link-model";

describe("promptLinkSearchFromParams", () => {
  it("round-trips decoded route params into the shared parser", () => {
    const search = promptLinkSearchFromParams({
      prompt: "Fix the bug & add tests = done?",
      repo: ["pingdotgg/t3code", "ignored/second"],
      provider: "codex",
      screen: "NewTask",
    });

    expect(parseNewThreadLink(search ?? "")).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Fix the bug & add tests = done?", hiddenCharacters: 0 },
        repository: {
          host: "github.com",
          path: "pingdotgg/t3code",
          url: "https://github.com/pingdotgg/t3code",
        },
        provider: "codex",
        model: null,
      },
    });
  });
});

describe("stepPendingPromptLink", () => {
  const waiting = "repo=t3tools%2Ft3code";

  it("holds a link on its screen until its target is ready, then resolves it once", () => {
    expect(stepPendingPromptLink(waiting, { screenOnStack: true, ready: false })).toEqual({
      pending: waiting,
      resolve: null,
    });
    expect(stepPendingPromptLink(waiting, { screenOnStack: true, ready: true })).toEqual({
      pending: null,
      resolve: waiting,
    });
  });
});

describe("linkedThreadDraftAction", () => {
  it("asks before replacing a draft that holds attachments, even with no or matching text", () => {
    expect(linkedThreadDraftAction("   ", "Hello", false)).toBe("fill");
    expect(linkedThreadDraftAction("Hello", "Hello", false)).toBe("keep");
    expect(linkedThreadDraftAction("", "Hello", true)).toBe("ask");
    expect(linkedThreadDraftAction("Hello", "Hello", true)).toBe("ask");
  });
});

function makeOfflinePromptLinkHarness() {
  const environmentId = EnvironmentId.make("offline-env");
  const scratchRoot = "/scratch/no-project";
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>({
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [
        {
          id: ProjectId.make("scratch-proj"),
          title: "No project",
          workspaceRoot: scratchRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
        },
      ],
      threads: [],
      archivedThreads: [],
    }),
  );
  const configAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<Pick<ServerConfig, "scratchWorkspaceRoot"> | null>(null),
  );
  const configLoadedAtom = Atom.family((_id: EnvironmentId) => Atom.make(false));
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Offline",
            httpBaseUrl: "https://offline.example.test",
            wsBaseUrl: "wss://offline.example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  const connectionStateAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
  );
  const projects = createEnvironmentProjectAtoms({
    catalogValueAtom,
    snapshotAtom,
    serverConfigValueAtom: configAtom,
    serverConfigLoadedAtom: configLoadedAtom,
    connectionStateAtom,
  });
  const shellsSettledAtom = Atom.make(true);
  const registry = AtomRegistry.make();
  const pending = createPendingNewTaskPromptLink({
    registry,
    shellsSettledAtom,
    offlineScratchReadyAtom: projects.offlineScratchProjectsReadyAtom,
  });
  return {
    environmentId,
    scratchRoot,
    registry,
    projects,
    configAtom,
    configLoadedAtom,
    shellsSettledAtom,
    pending,
  };
}

describe("createPendingNewTaskPromptLink", () => {
  it("holds a scratch link while cached config load is pending, then resolves with cached scratch project", () => {
    const {
      environmentId,
      scratchRoot,
      registry,
      projects,
      configAtom,
      configLoadedAtom,
      pending,
    } = makeOfflinePromptLinkHarness();
    try {
      const resolved: string[] = [];
      const advance = () => {
        const next = pending.step(true, advance);
        if (next !== null) resolved.push(next);
      };

      pending.take("prompt=Ship+it", { keepWaiting: true });
      advance();
      expect(resolved).toEqual([]);
      expect(pending.hasPending()).toBe(true);

      registry.set(configAtom(environmentId), { scratchWorkspaceRoot: scratchRoot });
      registry.set(configLoadedAtom(environmentId), true);

      expect(resolved).toEqual(["prompt=Ship+it"]);
      expect(pending.hasPending()).toBe(false);
      expect(registry.get(projects.offlineScratchProjectsAtom).get(environmentId)?.isScratch).toBe(
        true,
      );
    } finally {
      registry.dispose();
    }
  });

  it("resolves a waiting scratch link once a disconnected load finishes with nothing cached", () => {
    const { environmentId, registry, projects, configLoadedAtom, pending } =
      makeOfflinePromptLinkHarness();
    try {
      const resolved: string[] = [];
      const advance = () => {
        const next = pending.step(true, advance);
        if (next !== null) resolved.push(next);
      };

      pending.take("prompt=Offline+note", { keepWaiting: true });
      advance();
      expect(resolved).toEqual([]);

      registry.set(configLoadedAtom(environmentId), true);

      expect(resolved).toEqual(["prompt=Offline+note"]);
      expect(registry.get(projects.offlineScratchProjectsAtom).size).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  it("does not hold repo or PR links for offline cached config loads", () => {
    const { registry, pending } = makeOfflinePromptLinkHarness();
    try {
      expect(newThreadLinkNeedsScratchProject("prompt=Hello")).toBe(true);
      expect(newThreadLinkNeedsScratchProject("prompt=Hello&repo=pingdotgg/t3code")).toBe(false);
      expect(newThreadLinkNeedsScratchProject("pr=pingdotgg/t3code/12")).toBe(false);
      expect(newThreadLinkNeedsScratchProject("provider=codex")).toBe(false);

      pending.take("prompt=Hello&repo=pingdotgg%2Ft3code", { keepWaiting: true });
      expect(pending.step(true, () => {})).toBe("prompt=Hello&repo=pingdotgg%2Ft3code");

      pending.take("pr=pingdotgg%2Ft3code%2F12", { keepWaiting: true });
      expect(pending.step(true, () => {})).toBe("pr=pingdotgg%2Ft3code%2F12");
    } finally {
      registry.dispose();
    }
  });

  it("drops a waiting scratch link when leaving the screen and replaces it when a newer link arrives", () => {
    const { environmentId, registry, configLoadedAtom, shellsSettledAtom, pending } =
      makeOfflinePromptLinkHarness();
    try {
      const resolved: string[] = [];
      let onScreen = true;
      const advance = () => {
        const next = pending.step(onScreen, advance);
        if (next !== null) resolved.push(next);
      };

      pending.take("prompt=First", { keepWaiting: true });
      advance();
      onScreen = false;
      advance();
      expect(pending.hasPending()).toBe(false);
      registry.set(configLoadedAtom(environmentId), true);
      expect(resolved).toEqual([]);

      // Replacing a waiting repo link with a scratch link switches to waiting on cached config too.
      onScreen = true;
      registry.set(shellsSettledAtom, false);
      registry.set(configLoadedAtom(environmentId), false);
      pending.take("prompt=Repo&repo=pingdotgg%2Ft3code", { keepWaiting: true });
      advance();
      pending.take("prompt=Second", { keepWaiting: true });
      registry.set(shellsSettledAtom, true);
      expect(resolved).toEqual([]);

      registry.set(configLoadedAtom(environmentId), true);
      expect(resolved).toEqual(["prompt=Second"]);
    } finally {
      registry.dispose();
    }
  });
});
