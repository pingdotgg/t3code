import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAndroidDirectShareTargets,
  buildProjectShareTargetDonation,
  buildThreadShareTargetDonation,
  createShareTargetDonationTracker,
  encodeIncomingShareTargetId,
  parseIncomingShareTargetId,
  resolveIncomingShareRouting,
  shareTargetMonogram,
  type IncomingShareTarget,
} from "./incomingShareTarget.ts";

const envId = EnvironmentId.make("env/mac:1");
const threadId = ThreadId.make("thread 42:bot");
const projectId = ProjectId.make("proj/t3:core");

describe("incomingShareTarget", () => {
  it("round-trips canonical thread and project target IDs with special characters", () => {
    const targets: ReadonlyArray<IncomingShareTarget> = [
      { kind: "thread", environmentId: envId, threadId },
      { kind: "project", environmentId: envId, projectId },
    ];
    for (const target of targets) {
      const encoded = encodeIncomingShareTargetId(target);
      expect(parseIncomingShareTargetId(encoded)).toEqual(target);
    }
  });

  it("parses Android launcher shortcut IDs and rejects unknown or malformed IDs", () => {
    expect(
      parseIncomingShareTargetId(
        `thread:/threads/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`,
      ),
    ).toEqual({ kind: "thread", environmentId: envId, threadId });

    expect(
      parseIncomingShareTargetId(
        `project:/projects/${encodeURIComponent(envId)}/${encodeURIComponent(projectId)}`,
      ),
    ).toEqual({ kind: "project", environmentId: envId, projectId });

    for (const bad of [
      null,
      undefined,
      "",
      "new-task",
      "t3:unknown:env:id",
      "t3:thread:env",
      "t3:thread:env:id:extra",
      "t3:thread:%E0%A4%A:id",
      "thread:/threads/env/id?prompt=injected",
    ]) {
      expect(parseIncomingShareTargetId(bad)).toBeNull();
    }
  });

  it("derives locale-independent monograms cleanly", () => {
    expect(shareTargetMonogram("Fix login bug")).toBe("FL");
    expect(shareTargetMonogram("t3code")).toBe("T3");
    expect(shareTargetMonogram("my-backend")).toBe("MB");
    expect(shareTargetMonogram("istanbul")).toBe("IS");
    expect(shareTargetMonogram("   ")).toBe("T3");
  });

  it("throttles repeated donations and emits deletions on rename or removal", () => {
    const tracker = createShareTargetDonationTracker({ minIntervalMs: 60_000, maxTracked: 4 });
    const initial = buildThreadShareTargetDonation({
      environmentId: envId,
      threadId,
      title: "Release captain",
      projectTitle: "t3code",
      environmentLabel: "MacBook",
    });

    expect(tracker.recordInteraction(initial, 1_000)).toEqual({
      donate: true,
      deleteFirst: false,
    });
    expect(tracker.recordInteraction(initial, 30_000)).toEqual({
      donate: false,
      deleteFirst: false,
    });
    expect(tracker.recordInteraction(initial, 61_000)).toEqual({
      donate: true,
      deleteFirst: false,
    });

    const renamed = buildThreadShareTargetDonation({
      environmentId: envId,
      threadId,
      title: "Release captain v2",
      projectTitle: "t3code",
      environmentLabel: "MacBook",
    });
    expect(tracker.reconcile(new Map([[renamed.id, renamed]]), 70_000)).toEqual({
      removedIds: [renamed.id],
      updated: [renamed],
    });

    expect(tracker.reconcile(new Map(), 80_000)).toEqual({
      removedIds: [renamed.id],
      updated: [],
    });
    expect(tracker.has(renamed.id)).toBe(false);
  });

  it("balances recent threads and active projects within Android's Direct Share budget", () => {
    const threads = [1, 2, 3, 4, 5].map((index) =>
      buildThreadShareTargetDonation({
        environmentId: envId,
        threadId: ThreadId.make(`t-${index}`),
        title: `Thread ${index}`,
      }),
    );
    const projects = [1, 2, 3].map((index) =>
      buildProjectShareTargetDonation({
        environmentId: envId,
        projectId: ProjectId.make(`p-${index}`),
        title: `Project ${index}`,
      }),
    );

    const balanced = buildAndroidDirectShareTargets({ threads, projects });
    expect(balanced.map((item) => item.title)).toEqual([
      "Thread 1",
      "Thread 2",
      "Thread 3",
      "Project 1",
      "Project 2",
      "Project 3",
    ]);

    const threadsOnly = buildAndroidDirectShareTargets({ threads, projects: [] });
    expect(threadsOnly.map((item) => item.title)).toEqual([
      "Thread 1",
      "Thread 2",
      "Thread 3",
      "Thread 4",
      "Thread 5",
    ]);
  });

  it("routes targeted threads/projects directly, waits on cold start, and falls back quietly when missing", () => {
    const activeThreadRef = {
      environmentId: envId,
      threadId: ThreadId.make("active-thread"),
    };
    const targetThread: IncomingShareTarget = {
      kind: "thread",
      environmentId: envId,
      threadId,
    };
    const targetProject: IncomingShareTarget = {
      kind: "project",
      environmentId: envId,
      projectId,
    };

    // Targeted thread skips prompt even when another thread is currently open on screen.
    expect(
      resolveIncomingShareRouting({
        target: targetThread,
        activeThreadRef,
        catalogReady: true,
        hasTargetEnvironment: true,
        targetEnvironmentLoaded: true,
        hasThread: true,
        hasProject: false,
      }),
    ).toEqual({ kind: "thread", environmentId: envId, threadId });

    // Targeted project skips prompt and assigns the project to New Chat.
    expect(
      resolveIncomingShareRouting({
        target: targetProject,
        activeThreadRef,
        catalogReady: true,
        hasTargetEnvironment: true,
        targetEnvironmentLoaded: true,
        hasThread: false,
        hasProject: true,
      }),
    ).toEqual({ kind: "project-new-chat", environmentId: envId, projectId });

    // Cold launch waits while the target environment snapshot is still loading.
    expect(
      resolveIncomingShareRouting({
        target: targetThread,
        activeThreadRef: null,
        catalogReady: true,
        hasTargetEnvironment: true,
        targetEnvironmentLoaded: false,
        hasThread: false,
        hasProject: false,
      }),
    ).toEqual({ kind: "wait-for-catalog" });

    // Deleted thread or removed environment falls back quietly to New Chat.
    expect(
      resolveIncomingShareRouting({
        target: targetThread,
        activeThreadRef,
        catalogReady: true,
        hasTargetEnvironment: true,
        targetEnvironmentLoaded: true,
        hasThread: false,
        hasProject: false,
      }),
    ).toEqual({ kind: "new-chat", reason: "missing-thread" });

    // Untargeted share preserves Current thread / New chat prompt when a thread is open.
    expect(
      resolveIncomingShareRouting({
        target: null,
        activeThreadRef,
        catalogReady: true,
        hasTargetEnvironment: false,
        targetEnvironmentLoaded: false,
        hasThread: false,
        hasProject: false,
      }),
    ).toEqual({ kind: "prompt-active-thread-or-new-chat", activeThreadRef });

    expect(
      resolveIncomingShareRouting({
        target: null,
        activeThreadRef: null,
        catalogReady: true,
        hasTargetEnvironment: false,
        targetEnvironmentLoaded: false,
        hasThread: false,
        hasProject: false,
      }),
    ).toEqual({ kind: "new-chat", reason: "untargeted" });
  });
});
