import { RegistryContext } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  PullRequestOperationError,
  type PullRequestDiffResult,
} from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ diff: vi.fn() }));
vi.mock("../../state/diff-preferences", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return { diffIgnoreWhitespaceAtom: Atom.make(false) };
});
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: { diff: mocks.diff } }));

import { usePullRequestDiff, usePullRequestDiffEntry } from "./usePullRequestDiff";
import * as reviewModel from "../review/reviewModel";
import { getCachedNativeReviewDiffData } from "../review/nativeReviewDiffAdapter";

function patch(
  path: string,
  nextCursor: string | null = null,
  added = "new",
): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${added}\n`,
    truncated: false,
    nextCursor,
  };
}

function setup(initialHeadSha?: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const requests: {
    cursor: string | null;
    cacheHeadSha: string | undefined;
    resolve: (value: PullRequestDiffResult) => void;
    reject: (error: Error) => void;
  }[] = [];
  const session = Atom.make(0);
  const queries = Atom.family((key: string) => {
    const [cursor, cacheHeadSha] = JSON.parse(key) as [string | null, string | null];
    return Atom.make((get) => {
      get(session);
      return Effect.tryPromise({
        try: () =>
          new Promise<PullRequestDiffResult>((resolve, reject) => {
            requests.push({
              cursor,
              cacheHeadSha: cacheHeadSha ?? undefined,
              resolve,
              reject,
            });
          }),
        catch: (cause) =>
          new PullRequestOperationError({ operation: "diff", detail: "Connection lost", cause }),
      });
    }).pipe(Atom.keepAlive);
  });
  mocks.diff.mockImplementation((target: { input: { cursor?: string; cacheHeadSha?: string } }) =>
    queries(JSON.stringify([target.input.cursor ?? null, target.input.cacheHeadSha ?? null])),
  );
  const root = createRoot(document.createElement("div"));
  let current: ReturnType<typeof usePullRequestDiff>;
  let sibling: ReturnType<typeof usePullRequestDiff> | undefined;
  let routeKey = "initial";
  let currentHeadSha = initialHeadSha;
  let mountSibling = false;
  function Probe({
    headSha,
    onResult,
  }: {
    readonly headSha: string | undefined;
    readonly onResult: (result: ReturnType<typeof usePullRequestDiff>) => void;
  }) {
    const result = usePullRequestDiff(
      {
        environmentId: "environment",
        projectId: "project",
        repository: "repo",
        number: 1,
      },
      sourceControlClients.get("github").changeRequest,
      headSha,
    );
    useLayoutEffect(() => {
      onResult(result);
    });
    return null;
  }
  const render = () =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            key={routeKey}
            headSha={currentHeadSha}
            onResult={(result) => {
              current = result;
            }}
          />
          {mountSibling ? (
            <Probe
              key="sibling"
              headSha={currentHeadSha}
              onResult={(result) => {
                sibling = result;
              }}
            />
          ) : null}
        </RegistryContext.Provider>,
      ),
    );
  render();
  return {
    requests,
    reconnect() {
      act(() => registry.set(session, registry.get(session) + 1));
    },
    remount(nextHeadSha = currentHeadSha) {
      routeKey = `${routeKey}-next`;
      currentHeadSha = nextHeadSha;
      render();
    },
    setHeadSha(nextHeadSha: string | undefined) {
      currentHeadSha = nextHeadSha;
      render();
    },
    withSibling(enabled: boolean) {
      mountSibling = enabled;
      render();
    },
    get current() {
      return current;
    },
    get sibling() {
      return sibling!;
    },
    async succeed(index: number, result: PullRequestDiffResult) {
      await act(async () => {
        requests[index]!.resolve(result);
      });
    },
    async fail(index: number) {
      await act(async () => {
        requests[index]!.reject(new Error("Connection lost"));
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

function setupEntry() {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const requestFrame = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
  const cancelFrame = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    if (id != null) frames.delete(id);
  });
  const listeners = new Map<string, (event: { data: { closing: boolean } }) => void>();
  const navigation = {
    addListener(
      type: "transitionStart" | "transitionEnd",
      listener: (event: { data: { closing: boolean } }) => void,
    ) {
      listeners.set(type, listener);
      return () => {
        listeners.delete(type);
      };
    },
  };
  const events: string[] = [];
  const prepare = vi.fn(() => {
    events.push("prepare");
    return getCachedNativeReviewDiffData({
      parsedDiff: reviewModel.buildReviewParsedDiff(
        patch("first.ts").patch + patch("neighbor.ts").patch,
        "entry",
      ),
    });
  });
  function Body() {
    const [data] = useState(prepare);
    return <div>{data.files.map((file) => file.path).join(",")}</div>;
  }
  function Entry() {
    const ready = usePullRequestDiffEntry(navigation);
    useLayoutEffect(() => {
      events.push(ready ? "body-commit" : "shell-commit");
    }, [ready]);
    return ready ? <Body /> : <div>Opening changes</div>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Entry />));
  return {
    prepare,
    events,
    container,
    frame() {
      const pending = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of pending) callback(0);
      });
    },
    event(type: "transitionStart" | "transitionEnd", closing = false) {
      act(() => listeners.get(type)?.({ data: { closing } }));
    },
    fallback() {
      act(() => vi.runAllTimers());
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
      vi.useRealTimers();
    },
  };
}

it.each(["unanimated", "missing-completion"] as const)(
  "opens the diff after a %s presentation without stranding the shell",
  (presentation) => {
    using screen = setupEntry();
    if (presentation === "missing-completion") screen.event("transitionStart");
    screen.frame();
    expect(screen.prepare).not.toHaveBeenCalled();
    screen.frame();
    if (presentation === "missing-completion") {
      expect(screen.prepare).not.toHaveBeenCalled();
      screen.fallback();
    }
    expect(screen.prepare).toHaveBeenCalledOnce();
  },
);

it("retries a failed continuation without discarding loaded files or restarting page one", async () => {
  using screen = setup();
  await screen.succeed(0, patch("first.ts", "second"));
  act(() => screen.current.loadMore());
  await screen.fail(1);
  expect(screen.current.error).not.toBeNull();
  expect(screen.current.patch).toContain("first.ts");

  act(() => screen.current.retry());
  expect(screen.requests.map((request) => request.cursor)).toEqual([null, "second", "second"]);
  expect(screen.current.patch).toContain("first.ts");
  await screen.succeed(2, patch("second.ts"));
  expect(screen.current.error).toBeNull();
  expect(screen.current.parsed.kind).toBe("files");
  if (screen.current.parsed.kind !== "files") throw new Error("Expected files");
  expect(screen.current.parsed.files.map((file) => file.path)).toEqual(["first.ts", "second.ts"]);
  expect(screen.current.nextCursor).toBeNull();
});

it.each(["failed", "loaded"] as const)(
  "reloads every page from page one after a continuation %s",
  async (continuation) => {
    using screen = setup();
    await screen.succeed(0, patch("first.ts", "second"));
    act(() => screen.current.loadMore());
    if (continuation === "failed") await screen.fail(1);
    else await screen.succeed(1, patch("second.ts"));

    act(() => screen.current.refresh());
    expect(screen.requests.map((request) => request.cursor)).toEqual([null, "second", null]);
    // The page already on screen stays there while its replacement loads.
    expect(screen.current.patch).toContain("+new");
    expect(screen.current.patch).not.toContain("second.ts");
    expect(screen.current.canLoadMore).toBe(false);
    await screen.succeed(2, patch("first.ts", "second", "pushed"));
    expect(screen.current.error).toBeNull();
    expect(screen.current.patch).not.toContain("+new");

    act(() => screen.current.loadMore());
    expect(screen.requests.map((request) => request.cursor)).toEqual([
      null,
      "second",
      null,
      "second",
    ]);
    expect(screen.current.isPending).toBe(true);
    await screen.succeed(3, patch("second.ts", null, "pushed"));
    expect(screen.current.patch).not.toContain("+new");
    if (screen.current.parsed.kind !== "files") throw new Error("Expected files");
    expect(screen.current.parsed.files.map((file) => file.path)).toEqual(["first.ts", "second.ts"]);
  },
);

it("keeps diff pages from mixing revisions when the connection returns", async () => {
  using screen = setup();
  await screen.succeed(0, patch("first.ts", "second", "before-reconnect"));
  act(() => screen.current.loadMore());
  await screen.succeed(1, patch("second.ts", null, "before-reconnect"));

  screen.reconnect();
  expect(screen.requests.map((request) => request.cursor)).toEqual([
    null,
    "second",
    null,
    "second",
  ]);
  await screen.succeed(2, patch("first.ts", "second", "after-reconnect"));
  await screen.succeed(3, patch("second.ts", null, "after-reconnect"));

  expect(screen.current.patch).toContain("+after-reconnect");
  expect(screen.current.patch).not.toContain("+before-reconnect");
});

it("refreshes continuation pages across screen remounts after another screen refreshed", async () => {
  using screen = setup("sha-1");
  await screen.succeed(0, patch("first.ts", "second", "sha1-p1"));
  act(() => screen.current.loadMore());
  await screen.succeed(1, patch("second.ts", null, "sha1-p2"));

  // Pull-to-refresh runs on one screen (even before headSha moves), then a new screen mounts.
  act(() => screen.current.refresh());
  await screen.succeed(2, patch("first.ts", "second", "sha2-p1"));

  screen.remount("sha-1");
  act(() => screen.current.loadMore());
  expect(screen.requests.map((request) => [request.cursor, request.cacheHeadSha])).toEqual([
    [null, "sha-1"],
    ["second", "sha-1"],
    [null, "sha-1"],
    ["second", "sha-1"],
  ]);
  expect(screen.current.patch).not.toContain("+sha1-p2");
  await screen.succeed(3, patch("second.ts", null, "sha2-p2"));
  expect(screen.current.patch).toContain("+sha2-p2");

  // Moving to a new headSha isolates page 1 and page 2 from earlier cached heads.
  screen.remount("sha-2");
  await screen.succeed(4, patch("first.ts", "second", "sha2-head-p1"));
  act(() => screen.current.loadMore());
  expect(screen.requests[5]).toMatchObject({ cursor: "second", cacheHeadSha: "sha-2" });
  await screen.succeed(5, patch("second.ts", null, "sha2-head-p2"));
  expect(screen.current.patch).toContain("+sha2-head-p2");
  expect(screen.current.patch).not.toContain("+sha1-p2");
});

it("drops stale continuation pages in a mounted sibling hook when page 1 is unchanged", async () => {
  using screen = setup("sha-1");
  screen.withSibling(true);
  await screen.succeed(0, patch("first.ts", "second", "stable-p1"));
  act(() => screen.sibling.loadMore());
  await screen.succeed(1, patch("second.ts", null, "stale-p2"));
  expect(screen.sibling.patch).toContain("+stale-p2");

  // Primary screen refreshes while page 1 is unchanged and only page 2 changed.
  act(() => screen.current.refresh());
  await screen.succeed(2, patch("first.ts", "second", "stable-p1"));
  expect(screen.sibling.patch).not.toContain("+stale-p2");

  act(() => screen.sibling.loadMore());
  expect(screen.requests[3]?.cursor).toBe("second");
  await screen.succeed(3, patch("second.ts", null, "fresh-p2"));
  expect(screen.sibling.patch).toContain("+fresh-p2");
  expect(screen.sibling.patch).not.toContain("+stale-p2");
});
