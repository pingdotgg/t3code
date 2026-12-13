// What a bot's task saw through MCP servers: only calls to the servers it was given, named as each agent names them.
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WorkflowThreadError } from "../workflows/WorkflowThreads.ts";
import * as BotSeen from "./botSeen.ts";

it("a call counts only when its name is one of the servers', as Claude, Codex or an ACP agent writes it", () => {
  const servers = ["gmail", "github", "t3-code"];
  assert.deepStrictEqual(BotSeen.mcpCallOf("mcp__gmail__search_threads", servers), {
    servers: ["gmail"],
    tool: "search_threads",
  });
  assert.deepStrictEqual(BotSeen.mcpCallOf("github.list_issues", servers), {
    servers: ["github"],
    tool: "list_issues",
  });
  // Built-in tools, other servers' tools, T3's own and a bare prefix aren't calls to one of them.
  for (const name of [
    "Bash",
    "file_search",
    "computer.click",
    "mcp__drive__read_file",
    "mcp__t3-code__t3_thread_list",
    "t3-code.t3_thread_list",
    "mcp__gmail__",
    "gmail.",
    null,
  ]) {
    assert.isNull(BotSeen.mcpCallOf(name, servers), String(name));
  }
  // Claude Code writes a name outside [a-zA-Z0-9_-] with underscores.
  assert.deepStrictEqual(BotSeen.mcpCallOf("mcp__my_mail__read", ["my mail"]), {
    servers: ["my mail"],
    tool: "read",
  });
  // When one name begins another, both could be the server: the longer is the label.
  assert.deepStrictEqual(BotSeen.mcpCallOf("mcp__a__b__tool", ["a", "a__b"]), {
    servers: ["a__b", "a"],
    tool: "tool",
  });
  // A name that begins another's without its separator is another server.
  assert.deepStrictEqual(BotSeen.mcpCallOf("mcp__github__list_issues", ["git", "github"]), {
    servers: ["github"],
    tool: "list_issues",
  });
  assert.deepStrictEqual(BotSeen.mcpCallOf("mcp__git__log", ["git", "github"]), {
    servers: ["git"],
    tool: "log",
  });
  assert.isNull(BotSeen.mcpCallOf("mcp__github__list_issues", ["git"]));
});

it("a task's calls become one line of arguments and a capped result each, sourced, its latest 20", () => {
  const calls: Array<BotSeen.ToolCall> = [
    { toolName: "Bash", input: { command: "cat secrets.txt" }, output: "nope" },
    {
      toolName: "mcp__gmail__search_threads",
      input: { query: "from:bank\n  subject:card" },
      output: { threads: [{ subject: "Your new card" }] },
    },
    { toolName: "github.get_issue", input: { number: 12 }, output: "x".repeat(2_100) },
    { toolName: "github.list_issues", input: "a".repeat(250) },
  ];
  const seen = BotSeen.seenOf(calls, ["gmail", "github"], ["gmail", "github"]);
  // Sourced to the task's reach, never the name the call was matched by.
  assert.deepStrictEqual(
    seen.map((one) => one.sources),
    [
      ["gmail", "github"],
      ["gmail", "github"],
      ["gmail", "github"],
    ],
  );
  const texts = seen.map((one) => one.text);
  assert.lengthOf(texts, 3);
  assert.match(texts[0]!, /^gmail · search_threads\(\{"query":"from:bank subject:card"\}\): \{/);
  assert.include(texts[0]!, "Your new card");
  assert.match(texts[1]!, /^github · get_issue\(\{"number":12\}\): x{2000}…$/);
  assert.match(texts[2]!, /^github · list_issues\(a{200}…\): \(no result\)$/);
  assert.notInclude(texts.join("\n"), "secrets.txt");

  const many = Array.from({ length: 25 }, (_, n) => ({
    toolName: "github.get_issue",
    input: { number: n },
    output: "ok",
  }));
  const latest = BotSeen.seenOf(many, ["github"], ["github"]).map((one) => one.text);
  assert.lengthOf(latest, BotSeen.SEEN_PER_TASK);
  assert.include(latest[0]!, '"number":5');
  assert.include(latest.at(-1)!, '"number":24');
});

const reader = (services: {
  readonly turnItems?: ReadonlyArray<unknown>;
  readonly mcpServers?: Record<string, unknown>;
}) => {
  const layer = Layer.mergeAll(
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        getThreadRecords: (_threadId: unknown, _fields: unknown, filter: unknown) =>
          Effect.succeed({
            turnItems: (services.turnItems ?? []).filter((item) =>
              (filter as { readonly turnItemTypes: ReadonlyArray<string> }).turnItemTypes.includes(
                (item as { readonly type: string }).type,
              ),
            ),
          }),
      } as never),
    ),
    Layer.succeed(
      ServerSettings.ServerSettingsService,
      ServerSettings.ServerSettingsService.of({
        getSettings: Effect.succeed({ mcpServers: services.mcpServers ?? {} }),
      } as never),
    ),
  );
  return { read: Effect.provide(BotSeen.makeReader, layer) };
};

const toolItem = (toolName: string, input: unknown, output: unknown) => ({
  type: "dynamic_tool",
  toolName,
  input,
  output,
});

it.effect(
  "here, a task's calls are read from its thread's items; an unwalled task's servers are this server's",
  () =>
    Effect.gen(function* () {
      const { read } = reader({
        turnItems: [
          { type: "assistant_message", text: "Looking at the mail." },
          toolItem("mcp__gmail__search_threads", { query: "bank" }, "Your new card"),
          toolItem("Bash", { command: "ls" }, "README.md"),
          toolItem("mcp__drive__read", { id: 1 }, "a doc"),
          // Codex's own dotted dynamic tool: no configured server is named `computer`.
          toolItem("computer.click", { x: 1, y: 2 }, "clicked"),
        ],
        mcpServers: { gmail: {}, drive: {} },
      });
      const seen = yield* read;
      const walled = yield* seen({ thread: { threadId: "thread-1" }, wall: ["gmail"] });
      assert.deepStrictEqual(walled, [
        { sources: ["gmail"], text: 'gmail · search_threads({"query":"bank"}): Your new card' },
      ]);
      // Unwalled: this server's configured servers, sourced to any server; built-in tools never.
      const unwalled = yield* seen({ thread: { threadId: "thread-1" }, wall: null });
      assert.deepStrictEqual(
        unwalled.map(({ sources, text }) => [sources, text.split("(")[0]]),
        [
          [["*"], "gmail · search_threads"],
          [["*"], "drive · read"],
        ],
      );
      // A task on a linked machine leaves none yet.
      assert.deepStrictEqual(
        yield* seen({
          thread: { threadId: "thread-1", environment: "env-ultra" },
          wall: ["gmail"],
        }),
        [],
      );
    }),
);

it.effect("a read that fails leaves the rest recorded and says why; only counts come back", () =>
  Effect.gen(function* () {
    const written: Array<ReadonlyArray<{ readonly kind: string; readonly text: string }>> = [];
    const record = (items: ReadonlyArray<{ readonly kind: string; readonly text: string }>) =>
      Effect.sync(() => {
        written.push(items);
        return { keys: items.map((_, n) => `k${n}`), redacted: 0, dropped: 0, skipped: false };
      });
    const task = {
      kind: "task" as const,
      bot: "b",
      project: "/p",
      run: "r",
      sources: [],
      text: "Asked: x",
    };
    const request = {
      thread: { threadId: "t" },
      wall: ["gmail"],
      bot: "b",
      project: "/p",
      run: "r",
    };
    const ok = yield* BotSeen.withSeen(record, () =>
      Effect.succeed([{ sources: ["gmail"], text: "gmail · read(1): mail" }]),
    )([task], request);
    assert.deepStrictEqual(ok, {
      keys: ["k0", "k1"],
      redacted: 0,
      dropped: 0,
      skipped: false,
      seen: 1,
      unseen: null,
    });
    assert.deepStrictEqual(
      written[0]!.map((one) => [one.kind, one.text]),
      [
        ["task", "Asked: x"],
        ["seen", "gmail · read(1): mail"],
      ],
    );
    const failed = yield* BotSeen.withSeen(record, () =>
      Effect.fail(new WorkflowThreadError({ reason: "no link" })),
    )([task], request);
    assert.deepStrictEqual(
      { seen: failed.seen, unseen: failed.unseen, kept: failed.keys.length },
      {
        seen: 0,
        unseen: "no link",
        kept: 1,
      },
    );
  }),
);
