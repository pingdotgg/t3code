import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { createPendingNewTaskPromptLink } from "@t3tools/client-runtime/prompt-links";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  latestThreadEnvironmentIds,
  linkedThreadDraftAction,
  promptLinkNotice,
  promptLinkScratchEnvironmentId,
  promptLinkSearchFromParams,
  promptLinkSearchFromQuery,
  stepPendingPromptLink,
  withoutPromptLinkParams,
} from "./prompt-link-model.ts";

describe("prompt-link-model", () => {
  it("extracts and strips prompt link params", () => {
    expect(
      promptLinkSearchFromParams({
        prompt: "Review this",
        repo: "pingdotgg/t3code",
        extra: "ignored",
      }),
    ).toBe("prompt=Review+this&repo=pingdotgg%2Ft3code");
    expect(
      promptLinkSearchFromQuery(new URLSearchParams("prompt=Hi&pr=pingdotgg/t3code/12&foo=bar")),
    ).toBe("prompt=Hi&pr=pingdotgg%2Ft3code%2F12");
    expect(withoutPromptLinkParams({ prompt: "Hi", repo: "a/b", keep: 1 })).toEqual({ keep: 1 });
  });

  it("builds security and fallback notices", () => {
    expect(promptLinkNotice({ hiddenCharacters: 0 })).toContain("came from a link");
    expect(
      promptLinkNotice({ hiddenCharacters: 2, modelUnavailable: true, pullRequestUnavailable: 9 }),
    ).toContain("hidden characters");
    expect(promptLinkNotice({ hiddenCharacters: 0, modelUnavailable: true })).toContain(
      "requested model is not available",
    );
    expect(promptLinkNotice({ hiddenCharacters: 0, pullRequestUnavailable: 42 })).toContain("#42");
  });

  it("decides whether to fill, keep, or ask before replacing a thread draft", () => {
    expect(linkedThreadDraftAction("   ", "Hello", false)).toBe("fill");
    expect(linkedThreadDraftAction("Hello", "Hello", false)).toBe("keep");
    expect(linkedThreadDraftAction("Existing draft", "Hello", false)).toBe("ask");
    expect(linkedThreadDraftAction("", "Hello", true)).toBe("ask");
    expect(linkedThreadDraftAction("Hello", "Hello", true)).toBe("ask");
  });

  it("orders scratch environments by most recent thread activity", () => {
    const order = latestThreadEnvironmentIds([
      { environmentId: "env-a", updatedAt: "2026-01-01T00:00:00Z" },
      { environmentId: "env-b", updatedAt: "2026-01-03T00:00:00Z" },
      { environmentId: "env-a", updatedAt: "2026-01-02T00:00:00Z" },
    ]);
    expect(order).toEqual(["env-b", "env-a"]);
    expect(promptLinkScratchEnvironmentId(order, ["env-a", "env-c"])).toBe("env-a");
    expect(promptLinkScratchEnvironmentId([], ["env-c"])).toBe("env-c");
  });

  it("advances pending prompt links only while the target screen stays on stack", () => {
    expect(stepPendingPromptLink("p", { screenOnStack: false, ready: false })).toEqual({
      pending: null,
      resolve: null,
    });
    expect(stepPendingPromptLink("p", { screenOnStack: true, ready: false })).toEqual({
      pending: "p",
      resolve: null,
    });
    expect(stepPendingPromptLink("p", { screenOnStack: true, ready: true })).toEqual({
      pending: null,
      resolve: "p",
    });
  });

  it("waits for offline cached configs on scratch links, resolves empty loads, and keeps repo links immediate", () => {
    const environmentId = EnvironmentId.make("offline-nitro");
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
    try {
      const pending = createPendingNewTaskPromptLink({
        registry,
        shellsSettledAtom,
        offlineScratchReadyAtom: projects.offlineScratchProjectsReadyAtom,
      });
      const resolved: string[] = [];
      let focused = true;
      const advance = () => {
        const next = pending.step(focused, advance);
        if (next !== null) resolved.push(next);
      };

      // Non-scratch links do not wait for offline cached configs.
      pending.take("prompt=Check&repo=pingdotgg%2Ft3code");
      advance();
      expect(resolved).toEqual(["prompt=Check&repo=pingdotgg%2Ft3code"]);

      // A scratch link waits while cached config load is pending, and a newer link replaces it.
      pending.take("prompt=Older");
      advance();
      pending.take("prompt=Cached");
      advance();
      expect(resolved).toEqual(["prompt=Check&repo=pingdotgg%2Ft3code"]);

      registry.set(configAtom(environmentId), { scratchWorkspaceRoot: scratchRoot });
      registry.set(configLoadedAtom(environmentId), true);
      expect(resolved).toEqual(["prompt=Check&repo=pingdotgg%2Ft3code", "prompt=Cached"]);
      expect(registry.get(projects.offlineScratchProjectsAtom).get(environmentId)?.isScratch).toBe(
        true,
      );

      // A finished load with nothing cached resolves instead of hanging, and leaving drops the link.
      registry.set(configAtom(environmentId), null);
      registry.set(configLoadedAtom(environmentId), false);
      pending.take("prompt=Empty+cache");
      advance();
      expect(resolved).toHaveLength(2);
      registry.set(configLoadedAtom(environmentId), true);
      expect(resolved).toEqual([
        "prompt=Check&repo=pingdotgg%2Ft3code",
        "prompt=Cached",
        "prompt=Empty+cache",
      ]);

      registry.set(configLoadedAtom(environmentId), false);
      pending.take("prompt=Dropped");
      advance();
      focused = false;
      advance();
      registry.set(configLoadedAtom(environmentId), true);
      expect(resolved).toHaveLength(3);
    } finally {
      registry.dispose();
    }
  });
});
