import type { ClusterHostReport, ClusterThreadReport } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { ClusterHost } from "./clusterModel.ts";
import {
  COPY_KEEP_AFTER_GONE_MS,
  COPY_KEEP_UNLISTED_MS,
  type CopyState,
  planCopies,
} from "./threadCopyModel.ts";

const NOW = 100 * 24 * 3_600_000;
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";

const thread = (threadId: string, working: boolean, updatedAt = T1): ClusterThreadReport => ({
  threadId,
  title: threadId,
  projectTitle: "t3code",
  repository: null,
  working,
  status: working ? "running" : "idle",
  branch: null,
  inWorktree: false,
  pullRequestUrl: null,
  modelSelection: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  task: null,
  latestMessage: null,
  updatedAt,
});

const host = (
  environmentId: string,
  threads: ReadonlyArray<ClusterThreadReport>,
  alive = true,
): ClusterHost => ({
  host: `t3:${environmentId}`,
  alive,
  lastSeen: NOW,
  report: {
    kind: "t3",
    version: 1,
    environmentId,
    label: environmentId,
    serverVersion: "0.0.0",
    resources: null,
    score: null,
    skip: null,
    repositories: [],
    threads: [...threads],
    moves: [],
    next: null,
  } satisfies ClusterHostReport,
});

const copy = (environmentId: string, threadId: string, patch: Partial<CopyState> = {}) => ({
  environmentId,
  threadId,
  sourceUpdatedAt: T1,
  copiedAt: NOW,
  goneAt: null,
  ...patch,
});

const plan = (input: {
  readonly hosts: ReadonlyArray<ClusterHost>;
  readonly copies?: ReadonlyArray<CopyState>;
  readonly following?: ReadonlyArray<string>;
  readonly linked?: ReadonlyArray<string>;
}) =>
  planCopies({
    hosts: input.hosts,
    selfEnvironmentId: "self",
    linked: new Set(input.linked ?? ["pc", "laptop"]),
    copies: input.copies ?? [],
    following: new Set(input.following ?? []),
    now: NOW,
  });

describe("planCopies", () => {
  it("follows working threads live and fetches idle ones once per change", () => {
    const result = plan({
      hosts: [
        host("self", [thread("own", true)]),
        host("pc", [thread("busy", true), thread("idle", false), thread("same", false)]),
      ],
      copies: [copy("pc", "same")],
    });
    expect(result.follow.map((target) => target.threadId)).toEqual(["busy"]);
    expect(result.fetch.map((target) => target.threadId)).toEqual(["idle"]);
    expect(
      plan({ hosts: [host("pc", [thread("same", false, T2)])], copies: [copy("pc", "same")] })
        .fetch,
    ).toHaveLength(1);
  });

  it("reads only linked hosts the registry calls alive", () => {
    const result = plan({
      hosts: [host("pc", [thread("a", false)], false), host("stranger", [thread("b", false)])],
    });
    expect(result.fetch).toEqual([]);
    expect(result.follow).toEqual([]);
  });

  it("lets go of a thread that stopped working, then copies its final state", () => {
    const stopped = plan({ hosts: [host("pc", [thread("t", false, T2)])], following: ["pc/t"] });
    expect(stopped.unfollow).toEqual(["pc/t"]);
    // Not fetched while the follower may still be writing; the next round does.
    expect(stopped.fetch).toEqual([]);
    expect(
      plan({ hosts: [host("pc", [thread("t", false, T2)])], copies: [copy("pc", "t")] }).fetch,
    ).toHaveLength(1);
  });

  it("stops following the threads of a host that went silent, keeping their copies", () => {
    const result = plan({
      hosts: [host("pc", [thread("t", true)], false)],
      copies: [copy("pc", "t")],
      following: ["pc/t"],
    });
    expect(result.unfollow).toEqual(["pc/t"]);
    expect(result.markGone).toEqual([]);
    expect(result.remove).toEqual([]);
  });

  it("marks a copy gone when its answering owner stops listing it, and drops it days later", () => {
    const hosts = [host("pc", [thread("open", false)])];
    const listed = plan({ hosts, copies: [copy("pc", "open"), copy("pc", "settled")] });
    expect(listed.markGone).toEqual(["pc/settled"]);
    expect(listed.remove).toEqual([]);

    const back = plan({ hosts, copies: [copy("pc", "open", { goneAt: NOW - 1 })] });
    expect(back.markBack).toEqual(["pc/open"]);

    const old = plan({
      hosts,
      copies: [copy("pc", "settled", { goneAt: NOW - COPY_KEEP_AFTER_GONE_MS - 1 })],
    });
    expect(old.remove).toEqual(["pc/settled"]);
  });

  it("keeps copies of a silent host however old, but drops those of a host no longer listed", () => {
    const ancient = NOW - COPY_KEEP_UNLISTED_MS - 1;
    const silent = plan({
      hosts: [host("pc", [], false)],
      copies: [copy("pc", "t", { copiedAt: ancient })],
    });
    expect(silent.remove).toEqual([]);
    const unlisted = plan({ hosts: [], copies: [copy("pc", "t", { copiedAt: ancient })] });
    expect(unlisted.remove).toEqual(["pc/t"]);
  });
});
