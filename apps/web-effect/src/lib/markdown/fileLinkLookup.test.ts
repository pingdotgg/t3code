import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { TimelineItem } from "../../model.ts";
import { findChatFileLink, replyWorkingDirectories } from "./fileLinkLookup.ts";

const command = (id: string, input: string) =>
  TimelineItem.CommandExecution({
    id: TurnItemId.make(id),
    input,
    output: "",
    exitCode: 0,
    status: "completed",
  });
const reply = (id: string) =>
  TimelineItem.AssistantMessage({
    id: TurnItemId.make(id),
    text: "See `http.ts`.",
    streaming: false,
    createdAt: "2026-12-10T00:00:00.000Z",
  });

it("a reply's working folders are the ones the commands above it cd-ed into (#51029)", () => {
  const items = [
    command("c1", "cd /work/api && ls"),
    command("c2", 'bash -lc "cd /work/web && vp test"'),
    reply("r1"),
    command("c3", "cd /work/later"),
  ];
  assert.deepStrictEqual(replyWorkingDirectories(items, "r1", "/work"), ["/work/web", "/work/api"]);
});

// The thread's folder has nothing by that name; the folder the agent worked in has it.
const files = {
  searchEntries: ({ cwd }: { readonly cwd: string }) =>
    Effect.succeed({
      entries:
        cwd === "/work/web"
          ? [{ path: "src/cloud/http.ts", kind: "file" as const, ignored: false }]
          : [],
      truncated: false,
    }),
  pathKinds: (paths: ReadonlyArray<string>) =>
    Effect.succeed(paths.map((path) => (path === "/work/web/cloud/http.ts" ? "file" : null))),
};

it.effect("a relative chat link opens the file in the folder the agent cd-ed into", () =>
  Effect.gen(function* () {
    const input = { cwd: "/repo", projectRoots: [], agentDirectories: ["/work/web"] };
    assert.strictEqual(
      yield* findChatFileLink(files, { ...input, lookupPath: "cloud/http.ts" }),
      "/work/web/cloud/http.ts",
    );
    assert.strictEqual(
      yield* findChatFileLink(files, { ...input, lookupPath: "http.ts" }),
      "/work/web/src/cloud/http.ts",
    );
    assert.isNull(
      yield* findChatFileLink(files, { ...input, agentDirectories: [], lookupPath: "http.ts" }),
    );
  }),
);

it.effect("a link the agent's folders miss opens in a delegate's worktree, ./ paths too", () =>
  Effect.gen(function* () {
    const delegateFiles = {
      ...files,
      pathKinds: (paths: ReadonlyArray<string>) =>
        Effect.succeed(
          paths.map((path) => (path === "/worktrees/child/docs/plan.md" ? "file" : null)),
        ),
    };
    let readDelegates = 0;
    const delegateWorktrees = Effect.sync(() => {
      readDelegates += 1;
      return ["/worktrees/child"];
    });
    const input = { cwd: "/repo", projectRoots: [], agentDirectories: [], delegateWorktrees };
    assert.strictEqual(
      yield* findChatFileLink(delegateFiles, { ...input, lookupPath: "docs/plan.md" }),
      "/worktrees/child/docs/plan.md",
    );
    assert.strictEqual(
      yield* findChatFileLink(delegateFiles, { ...input, lookupPath: "./docs/plan.md" }),
      "/worktrees/child/docs/plan.md",
    );
    // A file where the agent worked wins, and the delegates are never read for it.
    readDelegates = 0;
    assert.strictEqual(
      yield* findChatFileLink(files, {
        ...input,
        agentDirectories: ["/work/web"],
        lookupPath: "cloud/http.ts",
      }),
      "/work/web/cloud/http.ts",
    );
    assert.strictEqual(readDelegates, 0);
  }),
);

it.effect(
  "a Windows link opens the one file it names whatever its case, as apps/web (#58787)",
  () =>
    Effect.gen(function* () {
      const windowsFiles = {
        searchEntries: () =>
          Effect.succeed({
            entries: [{ path: "src/components/button.tsx", kind: "file" as const, ignored: false }],
            truncated: false,
          }),
        pathKinds: (paths: ReadonlyArray<string>) => Effect.succeed(paths.map(() => null)),
      };
      const input = { cwd: "C:\\chat", projectRoots: [], agentDirectories: [] };
      assert.strictEqual(
        yield* findChatFileLink(windowsFiles, { ...input, lookupPath: "components/Button.tsx" }),
        "src/components/button.tsx",
      );
      assert.isNull(
        yield* findChatFileLink(windowsFiles, {
          ...input,
          cwd: "/home/user/chat",
          lookupPath: "components/Button.tsx",
        }),
      );
    }),
);
