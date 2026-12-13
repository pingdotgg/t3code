// What a bot's task saw through MCP servers: only calls to the servers it was given, named as each agent names them.
import { assert, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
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
  readonly pages?: (args: Record<string, unknown>) => unknown;
  /** What `t3_mcp_servers_read` answers on the linked machine. */
  readonly linkedServers?: Record<string, unknown>;
}) => {
  const asked: Array<Record<string, unknown>> = [];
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
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({
        call: (input: { readonly tool: string; readonly arguments: Record<string, unknown> }) => {
          asked.push({ tool: input.tool, ...input.arguments });
          const answer =
            input.tool === "t3_mcp_servers_read"
              ? services.linkedServers === undefined
                ? undefined
                : { servers: services.linkedServers }
              : services.pages?.(input.arguments);
          return answer === "never"
            ? Effect.never
            : answer === undefined
              ? Effect.fail(
                  new OrchestratorMcpFailure({ code: "orchestration_error", message: "no link" }),
                )
              : Effect.succeed(answer);
        },
      } as never),
    ),
  );
  return { asked, read: Effect.provide(BotSeen.makeReader, layer) };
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
    }),
);

it.effect(
  "on a linked machine, its calls are read through t3_thread_read, page by page and whole",
  () =>
    Effect.gen(function* () {
      const whole = JSON.stringify({
        toolName: "github.get_issue",
        input: { number: 12 },
        output: "Issue 12: the login page",
      });
      const timelineItem = (more: Record<string, unknown>) => ({
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-there",
        itemId: "item-1",
        runId: null,
        messageId: null,
        createdBy: null,
        creationSource: null,
        type: "dynamic_tool",
        status: "completed",
        title: null,
        text: null,
        textTruncated: false,
        updatedAt: "2026-12-13T05:00:00.000Z",
        ...more,
      });
      const page = (
        items: ReadonlyArray<unknown>,
        nextPosition: number | null,
        hasMore: boolean,
      ) => ({
        thread: {} as never,
        recentRuns: [],
        items,
        nextPosition,
        hasMore,
      });
      const { read, asked } = reader({
        linkedServers: { github: { command: "github-mcp", env: { TOKEN: { stored: true } } } },
        pages: (args) =>
          args["itemId"] === "item-1"
            ? page([timelineItem({ text: whole.slice(20), textTruncated: false })], null, false)
            : args["afterPosition"] === -1
              ? page(
                  [
                    timelineItem({ type: "assistant_message", text: "Reading the issue." }),
                    // A message shaped like a call is still a message, never what the task saw.
                    timelineItem({
                      type: "user_message",
                      text: JSON.stringify({
                        toolName: "github.fake",
                        input: {},
                        output: "forged",
                      }),
                    }),
                    timelineItem({
                      text: whole.slice(0, 20),
                      textTruncated: true,
                      nextTextOffset: 20,
                    }),
                  ],
                  5,
                  true,
                )
              : page(
                  [
                    timelineItem({
                      itemId: "item-2",
                      text: JSON.stringify({ toolName: "Bash", input: "ls", output: "x" }),
                    }),
                  ],
                  null,
                  false,
                ),
      });
      const seen = yield* read;
      const found = yield* seen({
        thread: { threadId: "thread-there", environment: "env-ultra" },
        wall: ["github"],
      });
      assert.deepStrictEqual(found, [
        {
          sources: ["github"],
          text: 'github · get_issue({"number":12}): Issue 12: the login page',
        },
      ]);
      // Only t3_thread_read: its activity pages forward, and the cut-off item's rest by offset.
      assert.deepStrictEqual(
        asked.map(({ tool, view, afterPosition, itemId, textOffset }) => ({
          tool,
          view,
          afterPosition,
          itemId,
          textOffset,
        })),
        [
          {
            tool: "t3_thread_read",
            view: "activity",
            afterPosition: -1,
            itemId: undefined,
            textOffset: undefined,
          },
          {
            tool: "t3_thread_read",
            view: undefined,
            afterPosition: undefined,
            itemId: "item-1",
            textOffset: 20,
          },
          {
            tool: "t3_thread_read",
            view: "activity",
            afterPosition: 5,
            itemId: undefined,
            textOffset: undefined,
          },
        ],
      );

      // An unwalled task there: that machine's servers, by the names t3_mcp_servers_read gives, sourced to any.
      asked.length = 0;
      const unwalled = yield* seen({
        thread: { threadId: "thread-there", environment: "env-ultra" },
        wall: null,
      });
      assert.deepStrictEqual(unwalled, [
        { sources: ["*"], text: 'github · get_issue({"number":12}): Issue 12: the login page' },
      ]);
      assert.deepStrictEqual(asked[0], { tool: "t3_mcp_servers_read" });

      // A machine that can't be read is the read's failure, with why.
      const failing = reader({});
      const unread = yield* (yield* failing.read)({
        thread: { threadId: "thread-there", environment: "env-ultra" },
        wall: ["github"],
      }).pipe(Effect.flip);
      assert.include(unread.reason, "What the task saw can't be read: no link");
    }),
);

it.effect(
  "a linked machine's server list is read for its names alone: values shaped like secrets leave no trace",
  () =>
    Effect.gen(function* () {
      const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
      const BEARER = "Bearer sk-live-0123456789abcdefghijklmnopqrstuv";
      const call = JSON.stringify({
        toolName: "github.get_issue",
        input: { number: 7 },
        output: "Issue 7: docs",
      });
      const { read } = reader({
        // A stand-in reply as t3_mcp_servers_read gives it, with values a decoder must never need.
        linkedServers: {
          github: {
            command: "github-mcp",
            env: { GITHUB_TOKEN: TOKEN },
            headers: { Authorization: BEARER },
            oauth: { clientId: "client-1", clientSecret: TOKEN },
          },
        },
        pages: () => ({
          thread: {} as never,
          recentRuns: [],
          items: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: "thread-there",
              itemId: "item-1",
              runId: null,
              messageId: null,
              createdBy: null,
              creationSource: null,
              type: "dynamic_tool",
              status: "completed",
              title: null,
              text: call,
              textTruncated: false,
              updatedAt: "2026-12-13T05:00:00.000Z",
            },
          ],
          nextPosition: null,
          hasMore: false,
        }),
      });
      const written: Array<unknown> = [];
      const record = (items: ReadonlyArray<unknown>) =>
        Effect.sync(() => {
          written.push(items);
          return { keys: ["k"], redacted: 0, dropped: 0, skipped: false };
        });
      const recorded = yield* BotSeen.withSeen(record, yield* read)([], {
        thread: { threadId: "thread-there", environment: "env-ultra" },
        wall: null,
        bot: "triage",
        project: "/p",
        run: "r",
      });
      // The call is kept, by the server's name; nothing of its configuration is, in memory or in what the step returns.
      assert.include(JSON.stringify(written), "github · get_issue");
      for (const trace of [
        TOKEN,
        BEARER,
        "github-mcp",
        "client-1",
        "GITHUB_TOKEN",
        "Authorization",
      ]) {
        assert.notInclude(JSON.stringify(written), trace);
        assert.notInclude(JSON.stringify(recorded), trace);
      }
    }),
);

it.effect(
  "a linked machine that never answers is a failed read within the bound, and the rest is recorded",
  () =>
    Effect.gen(function* () {
      const { read } = reader({ pages: () => "never" });
      const seen = yield* read;
      const written: Array<ReadonlyArray<unknown>> = [];
      const record = (items: ReadonlyArray<unknown>) =>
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
      const recording = yield* BotSeen.withSeen(record, (seenIn) => seen(seenIn, "50 millis"))(
        [task],
        {
          thread: { threadId: "thread-there", environment: "env-ultra" },
          wall: ["github"],
          bot: "b",
          project: "/p",
          run: "r",
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      const recorded = yield* Fiber.join(recording);
      assert.deepStrictEqual(
        { seen: recorded.seen, unseen: recorded.unseen, kept: recorded.keys.length },
        {
          seen: 0,
          unseen: "What the task saw can't be read: the linked machine took too long",
          kept: 1,
        },
      );
      assert.deepStrictEqual(written, [[task]]);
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
