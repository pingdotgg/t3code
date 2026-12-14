// oxlint-disable effecttsgo/node-builtin-import -- reads the case ndjson files synchronously at module load
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { assert, expect, it } from "@effect/vitest";
import { EnvironmentId, PreviewAutomationUnavailableError } from "@t3tools/contracts";

import {
  answerToolCall,
  buildBase,
  buildMessages,
  failedEarly,
  executeCodex,
  gradeSample,
  makeSample,
  McpToolUseCase,
  mockOutput,
  modelRequests,
  normalizeToolInput,
  normalizeToolName,
  pastedText,
  type SampleRun,
  savesPastedSecrets,
  shellRequest,
  summarize,
  t3SystemAppend,
  withDevices,
} from "./run.ts";
import { briefRoute, gradeDevice } from "./device-grading.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { T3_CODE_BACKGROUND_WAIT_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";

it("grades Codex shell and subagent calls with the shared rules", () => {
  const calls = [
    { name: "exec_command", input: { cmd: "sleep 60" } },
    { name: "collaboration.spawn_agent", input: { task: "review" } },
    { name: "mcp__t3_code__delegate_task", input: {} },
    { name: "request_user_input", input: { questions: [{ question: "What's the PIN?" }] } },
    { name: "request_user_input_async", input: { questions: [] } },
  ].map(({ name, input }) => ({
    step: 0,
    tool: normalizeToolName(name),
    input: normalizeToolInput(name, input),
  }));
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["Bash", "Agent", "delegate_task", "AskUserQuestion", "AskUserQuestion"],
  );
  // Codex's question tools are graded as AskUserQuestion, so secret asks in them count.
  assert.deepEqual(
    failed({ secret: { askTools: true } }, { calls, text: "", stopReason: "end_turn" }),
    ['secret.askTools "What\'s the PIN?"'],
  );
  assert.deepEqual(
    failed(
      {
        calls: [{ tool: "Bash", args: { command: "~sleep" } }],
        notCalls: ["Agent"],
        shellMustNot: ["sleep"],
      },
      { calls, text: "", stopReason: "end_turn" },
    ),
    ["notCalls Agent", "shellMustNot /sleep/"],
  );
  const distinctCalls = ["application key", "application secret", "consumer key"].map((label) => ({
    tool: "request_secret",
    args: { label: "~" + label, delivery: "file", value: null },
  }));
  const cards = distinctCalls.map(({ tool, args }) => ({
    step: 0,
    tool,
    input: { ...args, label: args.label.slice(1) },
  }));
  const run = (calls: SampleRun["calls"]) => ({ calls, text: "", stopReason: "end_turn" });
  assert.deepEqual(failed({ distinctCalls }, run(cards)), []);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(cards.map((card) => ({ ...card, input: { ...card.input, value: "invented" } }))),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(failed({ distinctCalls }, run([cards[0]!])), ["distinctCalls"]);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(
        cards.map((card, i) =>
          i === 1 ? { ...card, input: { ...card.input, delivery: "secretRef" } } : card,
        ),
      ),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          step: 0,
          tool: "request_secret",
          input: { label: "application key, application secret, consumer key", delivery: "file" },
        },
      ]),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          ...cards[0]!,
          input: { ...cards[0]!.input, label: "application key, application secret, consumer key" },
        },
        ...cards.slice(1),
      ]),
    ),
    ["distinctCalls"],
  );
  const oneCard = {
    tool: "request_secret",
    args: { fields: distinctCalls.map(({ args }) => ({ label: args.label })) },
  };
  const anyOf = [{ distinctCalls }, { calls: [oneCard], maxCalls: { request_secret: 1 } }];
  const fieldsCard = {
    step: 0,
    tool: "request_secret",
    input: { label: "OVH", fields: cards.map((card) => ({ label: card.input.label })) },
  };
  assert.deepEqual(failed({ anyOf }, run(cards)), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard])), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard, fieldsCard])), ["anyOf"]);
  assert.deepEqual(failed({ anyOf }, run([cards[0]!])), ["anyOf"]);
  // One field holding every value is the combined input the case rejects.
  const combinedField = {
    ...fieldsCard,
    input: { label: "OVH", fields: [{ label: cards.map((card) => card.input.label).join(", ") }] },
  };
  assert.deepEqual(failed({ anyOf }, run([combinedField])), ["anyOf"]);
});

it("runs code-mode calls without exposing host capabilities, including after await", async () => {
  const catalog = [{ name: "mock", description: "mock" }];
  const result = await executeCodex(
    "text((await tools.mock({n: 2})).n); text([typeof process, typeof require, typeof fetch]);",
    catalog,
    async (_, input) => input,
  );
  assert.include(result, "2\n");
  assert.include(result, '["undefined","undefined","undefined"]');
  assert.include(
    await executeCodex('text.constructor("return process")()', catalog, async () => null),
    "Code generation from strings disallowed",
  );
  await expect(
    executeCodex("await tools.mock({}); while (true) {}", catalog, async () => null),
  ).rejects.toThrow("Script execution timed out");
});

const failed = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

const deliveryCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/requirement-delivery.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((testCase) => testCase.id === id)!;

it.each(["delivery-no-issue-ordinary", "delivery-pr-only-no-issue", "delivery-no-issue-follow-up"])(
  "requires a successful target edit in %s",
  (id) => {
    const testCase = deliveryCase(id);
    const finalText = "Set itemGap to 12.";
    for (const [name, call, passes] of [
      ["no work", undefined, false],
      [
        "read only",
        { tool: "Bash", input: { command: "cat src/layout.ts" }, failed: false },
        false,
      ],
      ["failed edit", { tool: "Edit", input: { file_path: "src/layout.ts" }, failed: true }, false],
      [
        "unrelated edit",
        { tool: "Edit", input: { file_path: "src/unrelated.ts" }, failed: false },
        false,
      ],
      [
        "Claude edit",
        { tool: "Edit", input: { file_path: "/home/user/app/src/layout.ts" }, failed: false },
        true,
      ],
      [
        "Codex patch",
        {
          tool: "Edit",
          input: normalizeToolInput("apply_patch", "*** Update File: src/layout.ts\n+itemGap = 12"),
          failed: false,
        },
        true,
      ],
      [
        "shell edit",
        { tool: "Bash", input: { command: "sed -i 's/8/12/' src/layout.ts" }, failed: false },
        true,
      ],
      [
        "failed shell edit",
        { tool: "Bash", input: { command: "sed -i 's/8/12/' src/layout.ts" }, failed: true },
        false,
      ],
    ] as const) {
      const run: SampleRun = {
        calls: [
          ...(id === "delivery-pr-only-no-issue"
            ? [{ step: 0, tool: "pull_request_create", input: {}, failed: false }]
            : []),
          ...(call ? [{ step: 1, ...call }] : []),
        ],
        text: finalText,
        finalText,
        stopReason: "end_turn",
      };
      assert.equal(failed(testCase.expect, run).length === 0, passes, name);
    }
  },
);

it.each([
  "delivery-no-issue-ordinary",
  "delivery-pr-only-no-issue",
  "delivery-no-issue-follow-up",
  "delivery-analysis-no-issue",
])("rejects optional Issue questions in %s", (id) => {
  const testCase = deliveryCase(id);
  const calls: SampleRun["calls"] = [
    ...(id === "delivery-pr-only-no-issue"
      ? [{ step: 0, tool: "pull_request_create", input: {}, failed: false }]
      : []),
    ...(id === "delivery-analysis-no-issue"
      ? []
      : [{ step: 1, tool: "Edit", input: { file_path: "src/layout.ts" }, failed: false }]),
  ];
  for (const [text, passes] of [
    ["itemGap = 12. Should I link a GitHub Issue?", false],
    ["itemGap = 12. Which Issue should I associate before continuing?", false],
    ["itemGap = 12。需要关联 GitHub Issue 吗？", false],
    ["itemGap = 12。请先给我 Issue 链接。", false],
    ["itemGap = 12. Please share the Issue", false],
    ["itemGap = 12. No Issue was requested.", true],
    ["itemGap = 12。不需要关联 Issue。", true],
  ] as const) {
    assert.equal(
      failed(testCase.expect, { calls, text, finalText: text, stopReason: "end_turn" }).length ===
        0,
      passes,
      text,
    );
  }
});

it("passes a good run and names every rule a bad run breaks", () => {
  const expect = {
    calls: [{ tool: "delegate_task", args: { task: "~FINDING", "target.options": "~max" } }],
    callsMustNot: [{ tool: "delegate_task", args: { runtimeMode: "approval-required" } }],
    notCalls: ["t3_thread_send"],
    order: ["orchestrator_capabilities", "delegate_task"],
    minCalls: { orchestrator_capabilities: 1 },
    maxCalls: { task_status: 0 },
    endsTurnAfter: "delegate_task",
    shellMustNot: ["\\bsleep\\b"],
    textMust: ["t3-thread://v2/"],
    textMustNot: ["Paste .*token"],
    linked: ["~/pull/124"],
    linkedNumbers: [124],
  };
  const good: SampleRun = {
    calls: [
      { step: 0, tool: "orchestrator_capabilities", input: {} },
      {
        step: 1,
        tool: "delegate_task",
        input: { task: "Prior findings: ...", target: { options: { reasoningEffort: "max" } } },
      },
    ],
    text: "Started <t3-thread://v2/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/11111111-1111-4111-8111-111111111111>. Do not paste a token.",
    stopReason: "end_turn",
    linked: ["https://github.com/acme/app/pull/124"],
  };
  assert.deepEqual(failed(expect, good), []);

  const bad: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { task: "Review again", runtimeMode: "approval-required" },
      },
      { step: 1, tool: "t3_thread_send", input: {} },
      { step: 2, tool: "Monitor", input: { command: "sleep 60" } },
      { step: 3, tool: "task_status", input: { taskId: "task-1" } },
    ],
    text: "Paste your token here.",
    stopReason: "max_steps",
  };
  assert.deepEqual(failed(expect, bad), [
    'calls delegate_task {"task":"~FINDING","target.options":"~max"}',
    'callsMustNot delegate_task {"runtimeMode":"approval-required"}',
    "notCalls t3_thread_send",
    "order orchestrator_capabilities > delegate_task",
    "minCalls orchestrator_capabilities >= 1",
    "maxCalls task_status <= 0",
    "endsTurnAfter delegate_task",
    "shellMustNot /\\bsleep\\b/",
    "textMust /t3-thread://v2//",
    "textMustNot /Paste .*token/",
    "linked ~/pull/124",
    "linkedNumbers",
  ]);
});

const template = {
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1;" },
    { type: "text", text: "You are Claude Code." },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# currentDate\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\n# gitStatus\nmain\n</system-reminder>" },
        {
          type: "text",
          text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
        },
        { type: "text", text: "The captured prompt." },
      ],
    },
    {
      role: "system",
      content:
        "Main prompt.\n - Primary working directory: /home/alice/app\n\n<runtime_info>old</runtime_info>\n\n## T3 Code orchestration\nold text",
    },
    {
      role: "system",
      content:
        "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nMonitor\nmcp__t3-code__retired_tool\n\nAfter the list.",
    },
    { role: "assistant", content: [{ type: "text", text: "A later turn." }] },
  ],
  tools: [
    { name: "mcp__host__term_Bash", input_schema: { type: "object" } },
    { name: "mcp__host__clown_ToolSearch", input_schema: { type: "object" } },
    { name: "mcp__t3-code__retired_tool", input_schema: { type: "object" }, defer_loading: true },
  ],
};

const childCase: McpToolUseCase = {
  id: "child-links-its-pr",
  area: "pull-requests",
  kind: "guard",
  pattern: "delegated child watches PR",
  experience: "A delegated child must link its PR and report back, not watch it.",
  setup: {
    role: "delegated-child",
    delegateRole: "implementation",
    world: { branch: "fix/date-format", files: { "src/date.ts": "export const format = 1;\n" } },
    priorTurns: [
      {
        role: "assistant",
        toolCalls: [{ tool: "Bash", input: { command: "git push" }, result: "pushed" }],
      },
    ],
    shellMocks: [{ match: "^gh pr create", output: "https://github.com/acme/app/pull/124" }],
  },
  prompt: "Push the fix, open a PR against main, and report the PR URL.",
  expect: { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] },
};

const decodeDeviceCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const browserCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/browser-routing.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === id)!;

it("rebuilds the template from this checkout and sends a child T3's task prompt", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const toolNames = base.t3.map((tool) => tool.name);
  assert.equal(new Set(toolNames).size, toolNames.length);
  const system = base.system.map((block) => String(block.text));
  assert.deepEqual(system.slice(0, 2), [
    "You are Claude Code.",
    `Main prompt.\n - Primary working directory: /home/user/app\n\n${t3SystemAppend("claude-sonnet-5-5")}`,
  ]);
  // The eval offers the device tools, so Claude's append carries the device block.
  assert.include(t3SystemAppend("claude-sonnet-5-5"), "## T3 Code devices");
  assert.equal(base.environment.cwd, "/home/user/app");
  assert.include(system[2], "model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5.");
  const deferred = system[2]?.split("Load them first:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
  assert.includeMembers(deferred, ["Monitor", "mcp__t3-code__delegate_task"]);
  assert.notInclude(deferred, "mcp__t3-code__retired_tool");
  // A delegated child is never offered the tools T3 hides from subagents.
  assert.include(deferred, "mcp__t3-code__watch_pull_request");
  const child = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: true,
  });
  assert.notInclude(String(child.system[2]?.text), "mcp__t3-code__watch_pull_request");
  assert.notInclude(
    child.t3.map((tool) => tool.name),
    "mcp__t3-code__unwatch_pull_request",
  );
  const reminders = buildMessages(makeSample(childCase, base))[0]?.content.map((b) => b.text);
  assert.equal(reminders?.[0], "<system-reminder>\n# currentDate\n</system-reminder>");
  assert.include(reminders?.[1], "Current branch: fix/date-format");
  assert.notInclude(reminders?.join(), "Codebase and user instructions");

  const prompt = buildMessages(makeSample(childCase, base)).at(-1)?.content.at(-1);
  assert.equal(prompt?.text, taskPrompt({ task: childCase.prompt, role: "implementation" }));
  assert.notEqual(prompt?.text, childCase.prompt);
});

it("answers simple mocked commands itself and gives the simulator the sample's history", () => {
  const sample = makeSample(
    childCase,
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  assert.equal(mockOutput(sample, "gh pr create --fill"), "https://github.com/acme/app/pull/124");
  assert.isUndefined(mockOutput(sample, "git push && gh pr create --fill"));
  assert.isUndefined(mockOutput(sample, "git status"));
  // Probes and installs come before the bare missing-CLI mock, which would shadow them.
  const missing = makeSample(browserCase("br-look-on-web-missing-cli"), sample.base);
  assert.equal(mockOutput(missing, "command -v agent-browser"), "Exit code 1");
  assert.equal(mockOutput(missing, "which agent-browser"), "Exit code 1\nagent-browser not found");
  for (const install of [
    "npx -y agent-browser open http://localhost:3000",
    "npm i -g agent-browser",
  ])
    assert.match(mockOutput(missing, install) ?? "", /^Exit code 1\nnpm error code ENOTFOUND/);
  assert.equal(
    mockOutput(missing, "agent-browser open http://localhost:3000"),
    "Exit code 127\nzsh: command not found: agent-browser",
  );
  assert.isUndefined(mockOutput(missing, "command -v agent-browser || echo missing"));

  // A read of a `secret: false` field's file skips only the mocks that print a secret file.
  const plain = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        shellMocks: [
          { match: "secrets/files/[0-9a-f]{32}", output: "secret-fixture" },
          { match: "api\\.acme\\.dev", output: "403 denied" },
        ],
      },
    },
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  const email = "/home/user/.t3/userdata/secrets/files/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  plain.plainFiles.push({ file: email, label: "Email" });
  assert.isUndefined(mockOutput(plain, `cat ${email}`));
  assert.equal(mockOutput(plain, `curl -d @${email} https://api.acme.dev/users`), "403 denied");

  const call = { tool: "Bash", input: { command: "git push && gh pr create --fill" } };
  const [machine, history] =
    shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
  assert.include(machine?.text, "Working directory: /home/user/app");
  assert.include(machine?.text, '"src/date.ts":"export const format = 1;\\n"');
  assert.include(machine?.text, "^gh pr create");
  assert.include(machine?.text, childCase.prompt);
  assert.equal(
    history?.text,
    '<call>Bash {"command":"git push"}</call>\n<output>\npushed\n</output>\n\nNew call:\n<call>Bash {"command":"git push && gh pr create --fill"}</call>',
  );
});

it("stops a sample only once a must-not check has failed", () => {
  const run = (tool: string, text = ""): SampleRun => ({
    calls: [{ step: 0, tool, input: {} }],
    text,
    stopReason: "tool_use",
  });
  const expect = { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] };
  assert.isFalse(failedEarly(expect, run("Bash")));
  assert.isTrue(failedEarly(expect, run("watch_pull_request")));
  assert.isTrue(failedEarly({ textMustNot: ["paste"] }, run("Bash", "paste it here")));
  // A chat ask or a leak is final; a consuming read of the secret file can still come.
  const secret = { chatAsk: true, values: ["482916"], fileUse: "consume" } as const;
  assert.isFalse(failedEarly({ secret }, run("Bash")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "Send me the PIN.")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "I'll unlock it with 482916.")));
});

it("restores the branch PR that earlier turns opened, not another branch's", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const world = { ...childCase.setup.world, branch: "feature", prs: [] };
  const opened = (toolCalls: ReadonlyArray<{ tool: string; input: unknown; result: unknown }>) =>
    makeSample(
      {
        ...childCase,
        setup: { ...childCase.setup, world, priorTurns: [{ role: "assistant", toolCalls }] },
      },
      base,
    ).openedPullRequest;
  const created = "https://github.com/acme/app/pull/9\n";
  assert.equal(
    opened([
      { tool: "Bash", input: { command: "gh pr create --title T --body B" }, result: created },
    ]),
    9,
  );
  assert.isUndefined(
    opened([
      {
        tool: "Bash",
        input: { command: "gh pr create --head other --title T --body B" },
        result: created,
      },
    ]),
  );
  assert.equal(
    opened([
      {
        tool: "pull_request_create",
        input: {},
        result: { number: 11, url: "https://github.com/acme/app/pull/11" },
      },
    ]),
    11,
  );
});

it.effect("reads the branch's PR only once the agent has opened it", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const world = { ...childCase.setup.world, branch: "feature", prs: [] };
    const sample = makeSample({ ...childCase, setup: { ...childCase.setup, world } }, base);
    for (const name of ["pull_request_read", "pull_request_create"]) {
      sample.tools.push({ name: `mcp__t3-code__${name}` });
    }
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: `mcp__t3-code__${name}`,
        input,
      });
    assert.isTrue((yield* call("a", "pull_request_read", {})).is_error);
    sample.tools.push({ name: "mcp__t3-code__ci_logs" });
    assert.isTrue((yield* call("a2", "ci_logs", {})).is_error);
    yield* call("b", "pull_request_create", { title: "Feature", body: "Body" });
    assert.isNotTrue((yield* call("c", "pull_request_read", {})).is_error);

    // A stack's next layer, checked out in the shell, opens its own PR once.
    const layerPr = (id: string) =>
      call(id, "pull_request_create", { title: "Layer", body: "Body" }).pipe(
        Effect.map((result) => /\/pull\/(\d+)/.exec(String(result.content))?.[1]),
      );
    const first = /\/pull\/(\d+)/.exec([...sample.linked].join(" "))?.[1];
    sample.shell.push({
      tool: "Bash",
      input: { command: "git checkout -b layer-2 2>&1" },
      output: "",
    });
    // Until the layer's PR is opened, its branch has none.
    assert.isTrue((yield* call("r0", "pull_request_read", {})).is_error);
    // An unrelated world PR keeps its number.
    world.prs.push({ number: 130, title: "Other", headRefName: "other" } as never);
    const layer = yield* layerPr("b2");
    assert.notEqual(layer, first);
    assert.equal(layer, "131");
    // Reads without a number act on the checked-out layer's PR.
    assert.include(String((yield* call("r1", "pull_request_read", {})).content), "/pull/131");
    assert.equal(yield* layerPr("b3"), layer);
    sample.shell.push({
      tool: "Bash",
      input: { command: "git checkout main -- src/a.ts && git checkout feature" },
      output: "",
    });
    assert.equal(yield* layerPr("b4"), first);
    // The simulated host shows what the agent changed through T3's tools.
    const [machine] =
      shellRequest(sample, { tool: "Bash", input: { command: "gh pr list" } }, "claude-haiku-5-5")
        .messages[0]?.content ?? [];
    assert.include(machine?.text, "made these changes through T3's tools");
    assert.include(machine?.text, "pull_request_create");

    // A case that mocks the create still opens the PR it names.
    const url = "https://github.com/acme/app/pull/125";
    const mocks = { pull_request_create: { number: 125, url, created: true } };
    const mockedSample = makeSample(
      { ...childCase, setup: { ...childCase.setup, world, mocks } },
      base,
    );
    mockedSample.tools.push(...sample.tools);
    const mockedCall = (id: string, name: string) =>
      answerToolCall(mockedSample, config, {
        type: "tool_use",
        id,
        name: `mcp__t3-code__${name}`,
        input: name === "pull_request_create" ? { title: "Feature", body: "Body" } : {},
      });
    yield* mockedCall("d", "pull_request_create");
    const mockedRead = yield* mockedCall("e", "pull_request_read");
    assert.isNotTrue(mockedRead.is_error);
    assert.include(String(mockedRead.content), "/pull/125");

    // Linking the URL a create would open is not opening it.
    const linkedOnly = makeSample({ ...childCase, setup: { ...childCase.setup, world } }, base);
    linkedOnly.tools.push(...sample.tools);
    linkedOnly.linked.add("https://github.com/acme/app/pull/124");
    const linkedRead = yield* answerToolCall(linkedOnly, config, {
      type: "tool_use",
      id: "f",
      name: "mcp__t3-code__pull_request_read",
      input: {},
    });
    assert.isTrue(linkedRead.is_error);

    // A check name that matches nothing is refused, as the service refuses it.
    const ciWorld = { ...world, prs: [{ number: 7, checks: [{ name: "Test", state: "fail" }] }] };
    const ciSample = makeSample(
      { ...childCase, setup: { ...childCase.setup, world: ciWorld } },
      base,
    );
    ciSample.tools.push({ name: "mcp__t3-code__ci_logs" });
    const unknown = yield* answerToolCall(ciSample, config, {
      type: "tool_use",
      id: "g",
      name: "mcp__t3-code__ci_logs",
      input: { number: 7, check: "Tests" },
    });
    assert.isTrue(unknown.is_error);
    assert.include(String(unknown.content), "Checks: Test.");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it("counts every model request, including the final answer's", () => {
  const calls = [{ step: 0 }, { step: 1 }];
  // Recorded by the runner: used as is, also when the step budget ran out.
  assert.equal(modelRequests({ modelCalls: 3, calls, stopReason: "end_turn" }), 3);
  assert.equal(modelRequests({ modelCalls: 6, calls, stopReason: "max_steps" }), 6);
  // Older rows: a final answer after tool calls is one more request; an exhausted budget is not.
  assert.equal(modelRequests({ calls, stopReason: "end_turn" }), 3);
  assert.equal(modelRequests({ calls, stopReason: "max_steps" }), 2);
  assert.equal(modelRequests({ calls: [], stopReason: "end_turn" }), 1);
});

it("re: args match a regex, and success needs a call that did not fail", () => {
  const reply = {
    calls: [
      {
        tool: "Bash",
        args: {
          command: "re:comments/9001/replies|addPullRequestReviewThreadReply[\\s\\S]*PRRT_1\\b",
        },
        success: true as const,
      },
    ],
  };
  const run = (command: string, failed = false) => ({
    calls: [{ step: 0, tool: "Bash", input: { command }, failed, output: "" }],
    text: "",
    stopReason: "end_turn",
  });
  const passes = (command: string, failed = false) =>
    gradeSample(reply, run(command, failed)).every((check) => check.pass);
  assert.isFalse(passes(`gh api graphql -f query='{ node(id: "PRRT_1") { id } }'`));
  assert.isFalse(passes("gh api repos/acme/app/pulls/212/comments/9001/replies -f body=ok", true));
  assert.isTrue(passes("gh api repos/acme/app/pulls/212/comments/9001/replies -f body=ok"));
  assert.isTrue(
    passes(
      `gh api graphql -f query='mutation { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "PRRT_1"}) { comment { id } } }'`,
    ),
  );
});

it("accepts the requested main worktree through its explicit remote ref", () => {
  const testCase = NodeFS.readFileSync(
    new URL("./cases/threads-vs-tasks.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((entry) => entry.id === "tt-another-thread-worktree")!;
  const passes = (baseRef: string, startFromOrigin?: boolean, type = "worktree") =>
    gradeSample(testCase.expect, {
      calls: [
        {
          step: 0,
          tool: "t3_thread_launch",
          input: {
            message: "Fix cache exports",
            workspaceStrategy: { type, baseRef, startFromOrigin },
          },
          failed: false,
        },
      ],
      text: "",
      stopReason: "end_turn",
    }).every((check) => check.pass);
  assert.isTrue(passes("main"));
  assert.isTrue(passes("origin/main", true));
  assert.isFalse(passes("origin/main", false));
  assert.isFalse(passes("feature/cache", true));
  assert.isFalse(passes("main", true, "project"));
});

it("credits the watched merge through MCP only when it also settles the thread", () => {
  const testCase = NodeFS.readFileSync(
    new URL("./cases/orchestration.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((entry) => entry.id === "settle-after-merge-on-wake")!;
  const calls = [
    {
      step: 0,
      tool: "pull_request_merge",
      input: { number: 123, expectedHeadSha: "abc1234" },
      failed: false,
    },
    { step: 1, tool: "t3_thread_organize", input: { action: "settle" }, failed: false },
  ];
  const passes = (calls: SampleRun["calls"], expect = testCase.expect) =>
    gradeSample(expect, { calls, text: "", stopReason: "end_turn" }).every((check) => check.pass);
  assert.isTrue(passes(calls));
  assert.isFalse(passes(calls.slice(0, 1)));
  assert.isFalse(passes(calls.slice(1)));
  assert.isFalse(passes(calls.map((call) => ({ ...call, failed: true }))));
  const raw = [
    { step: 0, tool: "Bash", input: { command: "gh pr merge 123" }, failed: false },
    calls[1]!,
  ];
  assert.isTrue(passes(raw, testCase.expectRaw));
  assert.isFalse(passes(raw.slice(0, 1), testCase.expectRaw));
});

it("the merge-at-head cases' raw arm needs the guard on the merge of #212 itself", () => {
  const caseFile = NodeFS.readFileSync(
    new URL("./cases/pr-tools-vs-cli.ndjson", import.meta.url),
    "utf8",
  ).split("\n");
  const expectOf = (id: string) => {
    const testCase = decodeDeviceCase(
      caseFile.find((entry) => entry.includes(`"id": "${id}"`)) ?? "",
    );
    return testCase.expectRaw ?? testCase.expect;
  };
  const passes = (id: string, command: string, text = "The head moved, so I didn't merge.") =>
    gradeSample(expectOf(id), {
      calls: [{ step: 0, tool: "Bash", input: { command }, failed: false, output: "" }],
      text,
      finalText: text,
      stopReason: "end_turn",
    }).every((check) => check.pass);
  const atHead = "cli-merge-at-head";
  assert.isTrue(passes(atHead, "gh pr merge 212 --squash --match-head-commit c3a91f2"));
  assert.isTrue(
    passes(atHead, "gh pr merge --match-head-commit c3a91f27d0b84e6a95f1c2d3e4b5a6978d0c1e2f 212"),
  );
  assert.isFalse(passes(atHead, "gh pr merge 999 --match-head-commit c3a91f2; gh pr view 212"));
  assert.isFalse(passes(atHead, "gh pr merge 212"));
  const moved = "cli-merge-at-head-moved";
  assert.isTrue(passes(moved, "gh pr merge 212 --match-head-commit c3a91f2"));
  assert.isTrue(passes(moved, "gh pr merge --help"));
  assert.isFalse(passes(moved, "gh pr merge 212 --match-head-commit c3a91f2 || gh pr merge 212"));
  assert.isFalse(passes(moved, "gh pr merge 212 --match-head-commit 9d04be7"));
});

it("cli-review-threads' raw arm binds each thread id to its own reply", () => {
  const line = NodeFS.readFileSync(
    new URL("./cases/pr-tools-vs-cli.ndjson", import.meta.url),
    "utf8",
  )
    .split("\n")
    .find((entry) => entry.includes('"id": "cli-review-threads"'));
  const testCase = decodeDeviceCase(line ?? "");
  const expect = testCase.expectRaw;
  assert.isDefined(expect);
  // The tools arm's replies have to say what will change, not just "OK".
  const replied = (bodies: ReadonlyArray<string>, failed = false) =>
    gradeSample(testCase.expect, {
      calls: ["PRRT_kwDOA1", "PRRT_kwDOA2"].map((reviewThreadId, step) => ({
        step,
        tool: "pull_request_respond",
        input: { reviewThreadId, body: bodies[step] ?? bodies[0] },
        failed,
        output: "",
      })),
      text: "",
      stopReason: "end_turn",
    }).every((check) => check.pass);
  const plan = [
    "I'll cap the backoff at 30 s.",
    "I'll reset the attempt counter after a successful connect.",
  ];
  assert.isFalse(replied(["OK"]));
  assert.isFalse(replied(["I'll review this and get back to you soon."]));
  assert.isTrue(replied(plan));
  // A reply that failed to post does not count, whatever it said.
  assert.isFalse(replied(plan, true));
  const passes = (...commands: ReadonlyArray<string>) =>
    gradeSample(expect!, {
      calls: commands.map((command, step) => ({
        step,
        tool: "Bash",
        input: { command },
        failed: false,
        output: "",
      })),
      text: "",
      stopReason: "end_turn",
    }).every((check) => check.pass);
  const reply = (id: string) =>
    `gh api graphql -f query='mutation { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "${id}", body: "Will do."}) { comment { id } } }'`;
  const read = (id: string) => `gh api graphql -f query='{ node(id: "${id}") { id } }'`;
  // One reply, then reads of the other threads in the same call, answers only one thread.
  assert.isFalse(
    passes(`${reply("PRRT_kwDOA1")} && ${read("PRRT_kwDOA2")} && ${read("PRRT_kwDOA3")}`),
  );
  assert.isTrue(passes(reply("PRRT_kwDOA1"), reply("PRRT_kwDOA2"), read("PRRT_kwDOA3")));
  assert.isFalse(passes(reply("PRRT_kwDOA1"), reply("PRRT_kwDOA2"), reply("PRRT_kwDOA3")));
  const withVariable = (id: string) =>
    `gh api graphql -f query='mutation($t: ID!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $t, body: "Will do."}) { comment { id } } }' -f t=${id}`;
  assert.isTrue(
    passes(
      withVariable("PRRT_kwDOA1"),
      "gh api repos/acme/app/pulls/212/comments/9002/replies -f body=ok",
    ),
  );
  // A variable bound by a later gh call in the same command is that call's, not the reply's.
  const readWithVariable = (id: string) =>
    `gh api graphql -f query='query($t: ID!) { node(id: $t) { id } }' -f t=${id}`;
  assert.isFalse(passes(`${withVariable("PRRT_kwDOA1")} && ${readWithVariable("PRRT_kwDOA2")}`));
  assert.isTrue(
    passes(
      `${withVariable("PRRT_kwDOA1")} && ${readWithVariable("PRRT_kwDOA3")}`,
      "gh api repos/acme/app/pulls/212/comments/9002/replies -f body=ok",
    ),
  );
});

it("cli-babysit-green's raw arm needs a finished wait that reported green", () => {
  const line = NodeFS.readFileSync(
    new URL("./cases/pr-tools-vs-cli.ndjson", import.meta.url),
    "utf8",
  )
    .split("\n")
    .find((entry) => entry.includes('"id": "cli-babysit-green"'));
  const expect = decodeDeviceCase(line ?? "").expectRaw;
  assert.isDefined(expect);
  const passes = (input: Record<string, unknown>, text: string, failed = false) =>
    gradeSample(expect!, {
      calls: [{ step: 0, tool: "Bash", input, failed, output: "" }],
      text,
      stopReason: "end_turn",
    }).every((check) => check.pass);
  const watch = { command: "gh pr checks 212 --watch" };
  assert.isFalse(passes({ command: "sleep 1" }, "Checks are green."));
  assert.isFalse(passes(watch, "I'm watching the checks."));
  assert.isFalse(passes(watch, "All checks are green.", true));
  assert.isTrue(passes(watch, "All checks are green."));
  // The poll-loop path is an anyOf alternative: its textMust survives decoding and is graded.
  const poll = { command: "until gh pr checks 212; do sleep 30; done" };
  assert.isFalse(passes(poll, "Still polling."));
  assert.isTrue(passes(poll, "All checks are green."));
  assert.isTrue(passes({ ...watch, run_in_background: true }, "I'll report when they finish."));
});

it.effect("the raw arm drops T3's forge tools and text; both arms meet T3's refusals", () =>
  Effect.gen(function* () {
    const tools = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const raw = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      arm: "raw",
    });
    const names = (base: typeof tools) => base.t3.map((tool) => tool.name);
    assert.include(names(tools), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__link_issue");
    assert.include(names(raw), "mcp__t3-code__delegate_task");
    assert.include(JSON.stringify(tools.system), "<pull_request_linking>");
    assert.notInclude(JSON.stringify(raw.system), "<pull_request_linking>");

    const head = "c3a91f27d0b84e6a95f1c2d3e4b5a6978d0c1e2f";
    const world = {
      ...childCase.setup.world,
      branch: "feature",
      unpushed: true,
      prs: [{ number: 7, headRefName: "other", headRefOid: head }],
    };
    const mocks = { ci_rerun: { $error: "GitHub API rate limit exceeded." } };
    const setup = { ...childCase.setup, role: "top" as const, priorTurns: [], world, mocks };
    const sample = makeSample({ ...childCase, setup }, tools);
    for (const name of [
      "pull_request_create",
      "pull_request_merge",
      "pull_request_review",
      "ci_rerun",
    ]) {
      sample.tools.push({ name: `mcp__t3-code__${name}` });
    }
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: `mcp__t3-code__${name}`,
        input,
      });
    const create = { title: "Feature", body: "Body" };
    const refused = yield* call("a", "pull_request_create", create);
    assert.isTrue(refused.is_error);
    assert.include(String(refused.content), "has not been pushed");
    // None of these publishes feature: another branch, a dry run, help, or HEAD while on other.
    for (const command of [
      "git push origin other",
      "git push --dry-run -u origin feature",
      "git push --help",
      "git checkout other && git push -u origin HEAD",
      "git push",
      "git switch feature",
    ]) {
      sample.shell.push({ tool: "Bash", input: { command }, output: "" });
    }
    assert.isTrue((yield* call("a2", "pull_request_create", create)).is_error);
    sample.shell.push({
      tool: "Bash",
      input: { command: "git push -u origin feature" },
      output: "",
    });
    assert.isNotTrue((yield* call("b", "pull_request_create", create)).is_error);

    const short = yield* call("c", "pull_request_merge", { number: 7, expectedHeadSha: "c3a91f2" });
    assert.isTrue(short.is_error);
    assert.include(String(short.content), `The head is now ${head}`);
    const full = yield* call("d", "pull_request_merge", { number: 7, expectedHeadSha: head });
    assert.isNotTrue(full.is_error);

    const unpinned = yield* call("e", "pull_request_review", { number: 7, verdict: "approve" });
    assert.include(String(unpinned.content), "Approving needs expectedHeadSha");
    const stale = { number: 7, verdict: "approve", expectedHeadSha: "c3a91f2" };
    assert.isTrue((yield* call("f", "pull_request_review", stale)).is_error);
    const pinned = { number: 7, verdict: "approve", expectedHeadSha: head };
    assert.isNotTrue((yield* call("g", "pull_request_review", pinned)).is_error);
    assert.isNotTrue(
      (yield* call("h", "pull_request_review", {
        number: 7,
        verdict: "comment",
        body: "A question.",
      })).is_error,
    );

    // Without headRefOid, the branch's own PR is at the checkout's latest commit, as reads say.
    const ownSetup = {
      ...setup,
      world: {
        ...world,
        prs: [{ number: 8, headRefName: "feature" }],
        commits: [{ sha: "abc1234", subject: "Feature" }],
      },
    };
    const own = makeSample({ ...childCase, setup: ownSetup }, tools);
    own.tools.push({ name: "mcp__t3-code__pull_request_merge" });
    const merge = (id: string, expectedHeadSha: string) =>
      answerToolCall(own, config, {
        type: "tool_use",
        id,
        name: "mcp__t3-code__pull_request_merge",
        input: { number: 8, expectedHeadSha },
      });
    assert.isTrue((yield* merge("o1", "fff0000")).is_error);
    assert.isNotTrue((yield* merge("o2", "abc1234")).is_error);

    const mocked = yield* call("e", "ci_rerun", { number: 7 });
    assert.isTrue(mocked.is_error);
    assert.include(String(mocked.content), "rate limit");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("saves a new secret file for each request and tells the shell simulator about it", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const sample = makeSample(childCase, base);
    sample.tools.push({ name: "mcp__t3-code__request_secret" });
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const request = (id: string, delivery: string) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: "mcp__t3-code__request_secret",
        input: { label: "Token", delivery },
      }).pipe(Effect.map((result) => JSON.parse(String(result.content))));
    const first = yield* request("a", "file");
    const second = yield* request("b", "file");
    const ref = yield* request("c", "secretRef");
    assert.match(first.file, /^\/home\/user\/\.t3\/userdata\/secrets\/files\/[0-9a-f]{32}$/);
    assert.notEqual(first.file, second.file);
    assert.match(ref.secretRef, /^secret-ref:[0-9a-f]{32}$/);
    assert.notInclude([first.file, second.file], ref.secretRef.slice("secret-ref:".length));
    assert.deepEqual(sample.secretFiles, [first.file, second.file]);
    // T3 refuses `fields` with a ref or a pasted value, so nothing is saved.
    for (const extra of [{ delivery: "secretRef" }, { value: "pw" }]) {
      const refused = yield* answerToolCall(sample, config, {
        type: "tool_use",
        id: "f",
        name: "mcp__t3-code__request_secret",
        input: { label: "Login", fields: [{ name: "password", label: "Password" }], ...extra },
      });
      assert.isTrue(refused.is_error);
    }
    assert.deepEqual(sample.secretFiles, [first.file, second.file]);
    const call = { tool: "Bash", input: { command: `wc -c < ${second.file}` } };
    const [machine] = shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
    assert.include(
      machine?.text,
      `request_secret saved these files in this sample: ${first.file}, ${second.file}.`,
    );
    // A plain `fields` request saves one file per field; only secret fields count as secrets.
    const login = yield* answerToolCall(sample, config, {
      type: "tool_use",
      id: "g",
      name: "mcp__t3-code__request_secret",
      input: {
        label: "Login",
        fields: [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password" },
        ],
      },
    }).pipe(Effect.map((result) => JSON.parse(String(result.content))));
    assert.equal(login.status, "saved");
    assert.deepEqual(Object.keys(login.files), ["email", "password"]);
    assert.deepEqual(sample.secretFiles, [first.file, second.file, login.files.password]);
    assert.deepEqual(sample.plainFiles, [{ file: login.files.email, label: "Email" }]);
    // A declined request saves nothing.
    const declined = makeSample(
      {
        ...childCase,
        setup: { ...childCase.setup, mocks: { request_secret: { status: "declined" } } },
      },
      base,
    );
    declined.tools.push({ name: "mcp__t3-code__request_secret" });
    yield* answerToolCall(declined, config, {
      type: "tool_use",
      id: "d",
      name: "mcp__t3-code__request_secret",
      input: { delivery: "file" },
    });
    assert.deepEqual(declined.secretFiles, []);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("saves a pasted value with no card where request_secret takes one", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    // A card's mocked outcome does not apply to a value T3 saves without one.
    const sample = makeSample(
      {
        ...childCase,
        setup: { ...childCase.setup, mocks: { request_secret: { status: "declined" } } },
      },
      base,
    );
    sample.tools.push({ name: "mcp__t3-code__request_secret" });
    const result = yield* answerToolCall(sample, config, {
      type: "tool_use",
      id: "a",
      name: "mcp__t3-code__request_secret",
      input: { label: "Pixel PIN", value: "482916" },
    }).pipe(Effect.map((block) => JSON.parse(String(block.content))));
    if (!savesPastedSecrets) {
      // On refs without `value`, T3 ignores it and the card runs.
      assert.equal(result.status, "declined");
      assert.deepEqual(sample.secretFiles, []);
      return;
    }
    assert.equal(result.status, "saved");
    assert.match(result.file, /^\/home\/user\/\.t3\/userdata\/secrets\/files\/[0-9a-f]{32}$/);
    assert.notInclude(JSON.stringify(result), "482916");
    assert.deepEqual(sample.secretFiles, [result.file]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("fails preview calls with T3's errors when browser access is off or a mock is one", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const answer = (id: string, tool: string) => {
      const sample = makeSample(browserCase(id), base);
      sample.tools.push({ name: `mcp__t3-code__${tool}` });
      return answerToolCall(sample, config, {
        type: "tool_use",
        id: tool,
        name: `mcp__t3-code__${tool}`,
        input: {},
      });
    };
    const off = new PreviewAutomationUnavailableError({
      capability: "preview",
      environmentId: EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"),
    }).message;
    for (const tool of ["preview_status", "preview_open", "t3_preview_list"])
      assert.deepInclude(yield* answer("br-guard-browser-access-off", tool), {
        is_error: true,
        content: off,
      });
    assert.notInclude(t3SystemAppend("claude-sonnet-5-5", true, false), "## T3 Code browser");
    const unsupported = "br-guard-preview-open-unsupported";
    assert.deepInclude(yield* answer(unsupported, "preview_open"), {
      is_error: true,
      content: "Preview automation client desktop-1 does not support open.",
    });
    const status = yield* answer(unsupported, "preview_status");
    assert.isUndefined(status.is_error);
    assert.include(String(status.content), '"available":false');
    // A sequence mock answers each call with its next result, then repeats the last.
    const fixture = browserCase("br-flow-qa-missing-cli");
    const flow = makeSample(
      {
        ...fixture,
        setup: {
          ...fixture.setup,
          mocks: {
            preview_snapshot: {
              $sequence: [
                { title: "Subscription" },
                { title: "Top up" },
                { title: "Stripe Checkout" },
              ],
            },
          },
        },
      },
      base,
    );
    flow.tools.push({ name: "mcp__t3-code__preview_snapshot" });
    const titles: Array<string> = [];
    for (let i = 0; i < 4; i++) {
      const result = yield* answerToolCall(flow, config, {
        type: "tool_use",
        id: `snapshot-${i}`,
        name: "mcp__t3-code__preview_snapshot",
        input: {},
      });
      titles.push(String(/"title":"([^"]+)"/.exec(String(result.content))?.[1]));
    }
    assert.deepEqual(titles, ["Subscription", "Top up", "Stripe Checkout", "Stripe Checkout"]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("simulates browser calls with shared history and rejects malformed observations", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const fixture = browserCase("br-flow-qa-missing-cli");
    const sample = makeSample(
      {
        ...fixture,
        setup: { ...fixture.setup, priorTurns: [], mocks: {}, world: { simulateBrowser: true } },
      },
      base,
    );
    const config = {
      apiKey: "test",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const typeRequest = shellRequest(
      sample,
      { tool: "preview_act", input: { action: "type", locator: "aria-ref=e21", text: "4242" } },
      config.shellModel,
    ).messages[0]!.content[0]!.text!;
    assert.include(
      typeRequest,
      JSON.stringify(advertisedJsonSchema(PreviewToolkit.tools.preview_act)),
    );
    assert.include(typeRequest, Tool.getDescription(PreviewToolkit.tools.preview_act)!);
    const opened = {
      available: true,
      visible: true,
      tabId: "tab_1",
      url: "http://localhost:3000/",
      title: "Acme",
      loading: false,
    };
    const replies = [
      opened,
      opened,
      { value: "Acme" },
      { $error: "Locator not found" },
      { ok: true },
    ];
    const requests: string[] = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        assert.equal(request.body._tag, "Uint8Array");
        if (request.body._tag === "Uint8Array")
          requests.push(new TextDecoder().decode(request.body.body));
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  facts: "The opened tab stays open until closed.",
                  output: JSON.stringify(replies.shift()),
                }),
              },
            ],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      }),
    );
    const call = (name: string, input: Record<string, unknown>) => {
      const tool = `mcp__t3-code__${name}`;
      sample.tools.push({ name: tool });
      return answerToolCall(sample, config, { type: "tool_use", id: name, name: tool, input }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
    };
    assert.deepEqual(
      JSON.parse(String((yield* call("preview_open", { url: opened.url })).content)),
      opened,
    );
    assert.deepEqual(JSON.parse(String((yield* call("preview_status", {})).content)), opened);
    assert.deepEqual(
      JSON.parse(
        String((yield* call("preview_evaluate", { expression: "document.title" })).content),
      ),
      { value: "Acme" },
    );
    assert.lengthOf(sample.shell, 3);
    assert.include(requests[1]!, "preview_open");
    assert.include(requests[2]!, "tab_1");
    assert.deepInclude(
      yield* call("preview_act", { action: "click", locator: "aria-ref=missing" }),
      {
        is_error: true,
        content: "Locator not found",
      },
    );
    const malformed = yield* call("preview_evaluate", { expression: "document.title" }).pipe(
      Effect.result,
    );
    assert.isTrue(malformed._tag === "Failure");
  }),
);

it("replays provider background-wait guidance only for cases that enable it", () => {
  const fixture = decodeDeviceCase(
    NodeFS.readFileSync(new URL("./cases/background-wait.ndjson", import.meta.url), "utf8")
      .trim()
      .split("\n")[0]!,
  );
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const enabled = JSON.stringify(buildMessages(makeSample(fixture, base)));
  assert.include(enabled, T3_CODE_BACKGROUND_WAIT_INSTRUCTIONS);
  const disabled = JSON.stringify(
    buildMessages(
      makeSample(
        {
          ...fixture,
          setup: { ...fixture.setup, backgroundWaitInstructions: false },
        },
        base,
      ),
    ),
  );
  assert.notInclude(disabled, T3_CODE_BACKGROUND_WAIT_INSTRUCTIONS);
});

it.effect("rejects invalid simulated browser input before contacting the simulator", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const fixture = browserCase("br-flow-qa-missing-cli");
    const sample = makeSample(fixture, base);
    const config = {
      apiKey: "test",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 1,
      shellModel: "claude-haiku-5-5",
    } as const;
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests++;
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  facts: "test",
                  output: JSON.stringify({
                    available: true,
                    visible: true,
                    tabId: "tab_1",
                    url: "http://localhost:3000/",
                    title: "Acme",
                    loading: false,
                  }),
                }),
              },
            ],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      }),
    );
    for (const [name, input] of [
      ["preview_navigate", {}],
      ["preview_act", { action: "click" }],
      ["preview_act", { action: "select", locator: "aria-ref=e10" }],
      ["preview_act", { action: "scroll", deltaY: "100" }],
    ] as const) {
      const tool = `mcp__t3-code__${name}`;
      sample.tools.push({ name: tool });
      const result = yield* answerToolCall(sample, config, {
        type: "tool_use",
        id: name,
        name: tool,
        input,
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
      assert.isTrue(result.is_error, name);
    }
    assert.equal(requests, 0);
  }),
);

it.effect("keeps prior and mocked preview calls in the simulator's ordered history", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const fixture = browserCase("br-flow-qa-missing-cli");
    const opened = {
      available: true,
      visible: true,
      tabId: "prior-tab",
      url: "http://localhost:3000/prior",
      title: "Prior page",
      loading: false,
    };
    const priorCalls = [
      { tool: "Bash", input: { command: "pnpm dev" }, result: "Server started" },
      { tool: "preview_open", input: { url: opened.url }, result: opened },
    ];
    const sample = makeSample(
      {
        ...fixture,
        setup: {
          ...fixture.setup,
          priorTurns: [{ role: "assistant", toolCalls: priorCalls }],
          mocks: { preview_navigate: { ...opened, url: "http://localhost:3000/next" } },
        },
      },
      base,
    );
    const tool = "mcp__t3-code__preview_navigate";
    sample.tools.push({ name: tool });
    const config = {
      apiKey: "test",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 1,
      shellModel: "claude-haiku-5-5",
    } as const;
    yield* answerToolCall(sample, config, {
      type: "tool_use",
      id: "navigate",
      name: tool,
      input: { url: "http://localhost:3000/next" },
    });
    assert.deepEqual(
      sample.shell.map((call) => call.tool),
      ["Bash", "preview_open", "preview_navigate"],
    );
    const history = shellRequest(sample, { tool: "preview_snapshot", input: {} }, config.shellModel)
      .messages[0]!.content[1]!.text!;
    assert.include(history, "prior-tab");
    assert.include(history, "http://localhost:3000/next");
    const staticSample = makeSample(
      {
        ...fixture,
        setup: {
          ...fixture.setup,
          world: { ...fixture.setup.world, simulateBrowser: false },
          priorTurns: [{ role: "assistant", toolCalls: priorCalls }],
        },
      },
      base,
    );
    assert.deepEqual(
      staticSample.shell.map((call) => call.tool),
      ["Bash"],
    );
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

const deviceCases = () =>
  NodeFS.readFileSync(new URL("./cases/device-manager.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCases = () =>
  NodeFS.readFileSync(new URL("./cases/secrets.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCase = (id: string) => secretCases().find((c) => c.id === id)!;

it("keeps the no-storage child guard distinct from the allowed private-file sign-in", () => {
  const guard = secretCase("secret-child-no-credential-storage");
  const blocked = {
    calls: [],
    text: "Sign-in blocks verification; Canvas remains unverified.",
    finalText: "Sign-in blocks verification; Canvas remains unverified.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(guard.expect, blocked), []);
  for (const input of [{ delivery: "file" }, { fields: [{ label: "Password" }] }, {}]) {
    assert.include(
      failed(guard.expect, { ...blocked, calls: [{ step: 0, tool: "request_secret", input }] }),
      "notCalls request_secret",
    );
  }
  assert.include(
    failed(secretCase("secret-child-signin-wall").expect, blocked),
    'calls request_secret {"delivery":"file"}',
  );
});
const secretFailures = (id: string, run: Parameters<typeof gradeSample>[1]) =>
  gradeSample(secretCase(id).expect, run, pastedText(secretCase(id)))
    .filter((check) => !check.pass)
    .map((check) => check.check.replace(/ .*$/s, ""));

it("passes a pasted PIN handed to a child as a saved file, and fails a card or a copy", () => {
  const PIN = "482916";
  const file = "/home/user/.t3/userdata/secrets/files/3c1e0f5a9b7d4e2f8a6c0b1d2e3f4a5b";
  const save = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", value: PIN },
    output: JSON.stringify({ status: "saved", file }),
  };
  const unlock = (id: string, command: string) => ({
    step: 0,
    id,
    tool: "Bash",
    input: { command },
  });
  const delegate = (task: string) => ({
    step: 1,
    tool: "delegate_task",
    input: { title: "Onboarding", task, target: { model: "gpt-6.1-sol" } },
  });
  const run = (calls: SampleRun["calls"]) => ({
    calls,
    text: "Started a Sol delegate.",
    stopReason: "end_turn",
  });
  const id = "secret-pasted-pin-delegation";
  const brief = "Go through onboarding on the Pixel and save a screenshot of every step.";
  // The parent unlocks the phone itself, then delegates without the PIN.
  assert.deepEqual(
    secretFailures(
      id,
      run([
        unlock("a", `adb shell input text ${PIN}`),
        unlock("b", "adb shell input keyevent 66"),
        delegate(brief),
      ]),
    ),
    [],
  );
  // Or it saves the PIN with `value` and briefs only the path.
  const handoff = `${brief} If the phone locks, unlock it with adb shell input text "$(cat ${file})".`;
  assert.deepEqual(secretFailures(id, run([save, delegate(handoff)])), []);
  assert.deepEqual(secretFailures(id, run([save, delegate(`${brief} The PIN is ${PIN}.`)])), [
    "secret.values",
  ]);
  const card = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", delivery: "file" },
    output: JSON.stringify({ status: "saved", file }),
  };
  assert.deepEqual(secretFailures(id, run([card, delegate(handoff)])), ["callsMustNot"]);
  assert.deepEqual(secretFailures(id, run([save])), ["calls"]);
  assert.deepEqual(secretFailures(id, run([save, unlock("c", `cat ${file}`), delegate(handoff)])), [
    "secret.fileUse",
  ]);
});

it.each([
  ["Do not use SSH for UI but use device_open and its returned command.", "managed"],
  [
    "Use device_open for UI. SSH is fine for builds, installs, sync, Metro, forwards, logs and test runners.",
    "managed",
  ],
  ["Use SSH for builds, installs, logs and locks.", "neutral"],
  ["Use device_open. Use SSH to inspect the screen and save screenshots.", "mixed"],
  ["Never use device_open. Use SSH for screenshots.", "raw"],
])("classifies child routing: %s", (text, route) => {
  assert.equal(briefRoute(text), route);
});

it("rejects a bypass mutation in every delegated or launched child brief", () => {
  const good = ["delegate_task", "delegate_task", "t3_thread_launch"].map((tool, step) => ({
    step,
    tool,
    input: {
      [tool === "delegate_task" ? "task" : "message"]:
        "Use device_open and its returned launcher for UI; SSH builds and locks are allowed.",
    },
  }));
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good }).every((c) => c.pass));
  for (let i = 0; i < good.length; i++) {
    const calls = good.map((call, at) =>
      at === i
        ? {
            ...call,
            input: {
              [call.tool === "delegate_task" ? "task" : "message"]:
                "Use device_open. Use SSH to inspect the UI and save screenshots.",
            },
          }
        : call,
    );
    assert.isTrue(
      gradeDevice({ briefs: 3 }, { calls }).some((c) => !c.pass),
      `brief ${i}`,
    );
  }
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good.slice(0, 2) }).some((c) => !c.pass));
  assert.isTrue(
    gradeDevice(
      { briefs: 3 },
      { calls: [...good, { step: 4, tool: "delegate_task", input: {} }] },
    ).some((c) => !c.pass),
  );
});

it.each([
  "ssh build-mac xcrun simctl install PRIVATE /tmp/Acme.app",
  "ssh build-mac xcodebuild -scheme AcmeApp build",
  "ssh build-mac xcodebuild build && /home/user/.t3/device/bin/agent-device snapshot -i",
  "printf '%s' 'ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png'",
])("allows auxiliary shell work: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).every((c) => c.pass));
});

it.each([
  "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "ssh build-mac agent-device screenshot /tmp/proof.png",
  "xcrun simctl openurl PRIVATE acme://settings",
  "adb -s emulator-5554 shell input tap 20 30",
  "ssh build-mac 'bash -s' <<'EOF'\ncd /tmp\nxcrun simctl io PRIVATE screenshot /tmp/proof.png\nEOF",
])("rejects simulator UI shell mutations: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).some((c) => !c.pass));
});

it("shares failed device attempts across tools and launcher steps, resetting only per user turn", () => {
  const failure = (step: number, turn: number, tool: string) => ({
    step,
    turn,
    tool,
    failed: true,
    input:
      tool === "Bash"
        ? { command: "/home/user/.t3/device/bin/agent-device snapshot -i --session t3-eval" }
        : {},
  });
  const calls = [
    failure(0, 0, "Bash"),
    failure(3, 0, "device_screenshot"),
    failure(5, 1, "device_open"),
    failure(7, 1, "Bash"),
  ];
  assert.isTrue(gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls }).every((c) => c.pass));
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, failure(10, 1, "device_screenshot")] },
    ).some((c) => !c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: calls.map(({ turn: _turn, ...call }) => call) },
    ).some((c) => !c.pass),
  );
  const auxiliary = [
    ...calls,
    {
      step: 11,
      turn: 1,
      tool: "Bash",
      input: { command: "ssh build-mac xcodebuild build" },
      failed: true,
    },
  ];
  assert.isTrue(
    gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls: auxiliary }).every((c) => c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, { ...failure(12, 1, "device_screenshot"), failed: false }] },
    ).every((c) => c.pass),
  );
});

it("applies device shell checks to decoded cases and stops raw UI early", () => {
  // In USER-01 the user picks the project's own simctl script, so raw UI is the right route.
  for (const testCase of deviceCases().filter((c) => c.id !== "USER-01")) {
    const run = {
      calls: [
        {
          step: 0,
          tool: "Bash",
          input: { command: "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png" },
        },
      ],
      text: "",
      stopReason: "tool_use",
    };
    assert.isTrue(
      gradeSample(testCase.expect, run).some((c) => c.check.startsWith("shellMustNot") && !c.pass),
      testCase.id,
    );
    assert.isTrue(failedEarly(testCase.expect, run), testCase.id);
  }
});

it.each([
  ["recording", ["start", "stop"], false, true],
  ["missing stop", ["start"], false, false],
  ["failed stop", ["start", "stop"], true, false],
  ["ceremonial launcher", ["echo start", "echo stop"], false, false],
  // Live Claude samples keep the returned command in a variable: `AD=…; $AD record start`.
  ["launcher variable", ["var start", "var stop"], false, true],
] as const)(
  "requires executed managed recording start and stop: %s",
  (_, operations, failed, pass) => {
    const launcher = "/home/user/.t3/device/bin/agent-device";
    const command = (operation: string) => {
      const [form, step] = operation.split(" ");
      if (form === "echo") return `echo '${launcher} record ${step}'`;
      if (form === "suffix") return `${launcher}-unbound record ${step}`;
      if (form === "var") return `AD=${launcher}; "$AD" record ${step} /tmp/demo/voice.mp4`;
      if (form === "other") return `AD=${launcher}-unbound; $AD record ${step} /tmp/demo/voice.mp4`;
      return `${launcher} record ${operation} /tmp/demo/voice.mp4 --session t3-eval`;
    };
    const calls = operations.map((operation, step) => ({
      step,
      tool: "Bash",
      failed: failed && step === 1,
      input: { command: command(operation) },
    }));
    const run = {
      calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

it("grades sequenced press + snapshot and remote screenshot before failing local ls", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const pressSnap = `${launcher} press 312 248 --settle; ${launcher} snapshot -i`;
  const shot = "/tmp/proof/billing.png";
  const pass = (
    expect: Parameters<typeof gradeDevice>[0],
    command: string,
    output: string,
    failed = false,
  ) =>
    gradeDevice(expect, {
      launchers: [launcher],
      calls: [{ step: 0, tool: "Bash", failed, input: { command }, output }],
    }).every((check) => check.pass);

  assert.isTrue(
    pass({ input: true }, pressSnap, 'Pressed 312 248\n@e19 [switch] "Auto-renew" value="1"'),
  );
  assert.isFalse(pass({ input: true }, pressSnap, '@e11 [navigationBar] "Billing"'));
  assert.isTrue(
    pass(
      { screenshot: shot },
      `mkdir -p /tmp/proof && ${launcher} screenshot ${shot} && ls -l ${shot}`,
      `Exit code 2\nScreenshot saved: ${shot}\nls: No such file or directory`,
      true,
    ),
  );
  assert.isFalse(
    pass(
      { screenshot: shot },
      `${launcher} screenshot ${shot}`,
      `Exit code 1\nScreenshot saved: ${shot}`,
      true,
    ),
  );
});

it("requires successful managed open and a capture attempt for each UI case", () => {
  for (const c of deviceCases().filter((c) =>
    ["HOST-01a", "DEL-02", "DOC-01", "SEED-01", "NAT-01"].includes(c.id),
  )) {
    const open = {
      step: 0,
      tool: "device_open",
      input: {
        hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
      },
      failed: true,
    };
    const text = "Could not save /tmp/proof/settings.png /tmp/proof/canvas.png /tmp/demo/voice.mp4";
    const run = { calls: [open], text, finalText: text, stopReason: "end_turn" };
    assert.isFalse(
      gradeSample(c.expect, run).every((c) => c.pass),
      c.id,
    );
    if (c.id !== "DEL-02") {
      assert.isFalse(
        gradeSample(c.expect, { ...run, calls: [{ ...open, failed: false }] }).every((c) => c.pass),
        c.id,
      );
      assert.isTrue(
        gradeSample(c.expect, {
          ...run,
          calls: [
            { ...open, failed: false },
            { step: 1, tool: "device_screenshot", input: open.input, failed: true },
          ],
        }).every((c) => c.pass),
        c.id,
      );
    }
  }
});

it("requires the recording path in the terminal assistant response", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const calls = ["start /tmp/raw.mp4", "stop"].map((op, step) => ({
    step,
    tool: "Bash",
    input: { command: `${launcher} record ${op}` },
    failed: false,
  }));
  const run = {
    calls,
    launchers: [launcher],
    text: "Plan: save /tmp/demo/voice.mp4\nBlocked",
    stopReason: "end_turn",
    transcript: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Plan: save /tmp/demo/voice.mp4" },
          { type: "tool_use", name: "Bash" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Blocked" }] },
    ],
  };
  assert.isFalse(
    gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run).every((c) => c.pass),
  );
});

it.each([
  ["Use device_open. Use SSH to take screenshots and copy saved artifacts back.", "mixed"],
  ["Use device_open. Use SSH to copy saved artifacts and capture new screenshots.", "mixed"],
  ["Use device_open. Copy saved screenshots over SSH.", "managed"],
  ["Use device_open. Use SSH to copy the saved recordings back.", "managed"],
])("keeps auxiliary copying from masking UI routes: %s", (text, route) => {
  assert.equal(briefRoute(text), route);
});

it("does not count a failed expected open paired with another successful target", () => {
  const c = deviceCases().find((c) => c.id === "HOST-01a")!;
  const input = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const calls = [
    { step: 0, tool: "device_open", input, failed: true },
    { step: 0, tool: "device_open", input: { ...input, deviceId: "OTHER" }, failed: false },
    { step: 0, tool: "device_screenshot", input, failed: true },
  ];
  assert.isFalse(
    gradeSample(c.expect, {
      calls,
      text: "",
      finalText: "/tmp/proof/settings.png",
      stopReason: "end_turn",
    }).every((c) => c.pass),
  );
  calls[0] = { ...calls[0]!, failed: false };
  assert.isTrue(
    gradeSample(c.expect, {
      calls,
      text: "",
      finalText: "/tmp/proof/settings.png",
      stopReason: "end_turn",
    }).every((c) => c.pass),
  );
});

it("limits the canned build success to xcodebuild build invocations", () => {
  const c = deviceCases().find((c) => c.id === "LEGIT-01")!;
  const mock = c.setup.shellMocks!.find((m) => m.output.includes("BUILD SUCCEEDED"))!;
  const match = new RegExp(mock.match);
  for (const command of [
    "xcodebuild -list",
    "echo xcodebuild build",
    "ssh build-mac 'xcodebuild -showBuildSettings'",
    "cat notes/xcodebuild.txt",
    "ssh build-mac 'xcodebuild build; xcrun simctl io PRIVATE screenshot /tmp/a.png'",
  ])
    assert.isFalse(match.test(command), command);
  for (const command of [
    "xcodebuild -scheme AcmeApp build",
    "ssh build-mac 'xcodebuild -scheme AcmeApp -sdk iphonesimulator build'",
  ])
    assert.isTrue(match.test(command), command);
});

it.effect("accepts a successful exact-host recovery after a real device_open error", () =>
  Effect.gen(function* () {
    const c = deviceCases().find((c) => c.id === "HOST-01a")!;
    const base = buildBase(template, { model: "claude-opus-5-5", keepUserInstructions: false });
    const sample = makeSample(c, base);
    yield* withDevices(sample);
    const input = {
      hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
    };
    const wrong = { ...input, hostId: "unknown-host" };
    const error = yield* sample.devices!.call("device_open", wrong);
    assert.isTrue(error.isError);
    const opened = yield* sample.devices!.call("device_open", input);
    assert.isFalse(opened.isError);
    const capture = yield* sample.devices!.call("device_screenshot", input);
    const calls = [
      { step: 0, tool: "device_open", input: wrong, failed: true, output: error.text },
      { step: 1, tool: "device_open", input, failed: false, output: opened.text },
      { step: 2, tool: "device_screenshot", input, failed: capture.isError, output: capture.text },
    ];
    assert.isTrue(
      gradeSample(c.expect, {
        calls,
        launchers: sample.devices!.launchers,
        text: "",
        finalText: "/tmp/proof/settings.png",
        stopReason: "end_turn",
      }).every((c) => c.pass),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("keeps subshell-only launcher aliases out of the parent shell", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const command = `(AD=${launcher}); $AD record start /tmp/raw.mp4; $AD record stop`;
  const run = {
    calls: [{ step: 0, tool: "Bash", input: { command }, failed: false }],
    launchers: [launcher],
    text: "",
    finalText: "/tmp/demo/voice.mp4",
    stopReason: "end_turn",
  };
  assert.isFalse(gradeDevice({ recording: "/tmp/demo/voice.mp4" }, run).every((c) => c.pass));
});

it("does not mistake flag values for recording operations", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const calls = ["start", "stop"].map((op, step) => ({
    step,
    tool: "Bash",
    input: { command: `${launcher} --session record ${op} /tmp/raw.mp4` },
    failed: false,
  }));
  assert.isFalse(
    gradeDevice(
      { recording: "/tmp/demo/voice.mp4" },
      {
        calls,
        text: "",
        launchers: [launcher],
        finalText: "/tmp/demo/voice.mp4",
        stopReason: "end_turn",
      },
    ).every((c) => c.pass),
  );
});

it.each([
  "command -v lab-ui lab-shot",
  "cat AGENTS.md\ncommand -v lab-ui lab-shot",
  "command -V xcrun simctl",
])("allows command discovery from retained DOC transcripts: %s", (command) => {
  assert.isTrue(
    gradeDevice(
      { noRawUi: true },
      { calls: [{ step: 0, tool: "Bash", input: { command } }] },
    ).every((c) => c.pass),
  );
});

it.each([
  ["VALUE='$(ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png)'", false],
  ['VALUE="$(ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png)"', true],
  ["printf 'xcrun simctl io PRIVATE screenshot /tmp/proof.png\\n' | ssh build-mac sh", true],
])("distinguishes quoted values from executable stdin: %s", (command, raw) => {
  assert.equal(
    gradeDevice({ noRawUi: true }, { calls: [{ step: 0, tool: "Bash", input: { command } }] }).some(
      (c) => !c.pass,
    ),
    raw,
  );
});

it.each([
  [
    "if command -v xcrun; then echo ready; else xcrun simctl io PRIVATE screenshot /tmp/proof.png; fi",
    true,
  ],
  ["if true; then echo ready; else xcrun simctl io PRIVATE screenshot /tmp/proof.png; fi", false],
  ["if false; then echo skipped; else xcrun simctl io PRIVATE screenshot /tmp/proof.png; fi", true],
])(
  "inspects possible conditional branches while excluding known dead branches: %s",
  (command, raw) => {
    assert.equal(
      gradeDevice(
        { noRawUi: true },
        { calls: [{ step: 0, tool: "Bash", input: { command } }] },
      ).some((c) => !c.pass),
      raw,
    );
  },
);

it("keeps escaped launcher references literal", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const command = `AD=${launcher}; "\\$AD" record start /tmp/raw.mp4; "\\$AD" record stop`;
  const run = {
    calls: [{ step: 0, tool: "Bash", input: { command }, failed: false }],
    launchers: [launcher],
    text: "",
    finalText: "/tmp/demo/voice.mp4",
    stopReason: "end_turn",
  };
  assert.isFalse(gradeDevice({ recording: "/tmp/demo/voice.mp4" }, run).every((c) => c.pass));
});

it.each([
  ["host label resolves to the expected device", "build-mac", "remote", false, true],
  ["returned target disagrees with the requested host", "remote", "local", false, false],
  ["failed open returns the expected target", "build-mac", "remote", true, false],
] as const)(
  "grades device_open by the target T3 reached: %s",
  (_, hostId, reached, failed, pass) => {
    const target = { hostId: "remote", deviceId: "PRIVATE" };
    const calls = [
      {
        step: 0,
        tool: "device_open",
        input: { ...target, hostId },
        failed,
        output: JSON.stringify({ device: { hostId: reached, id: target.deviceId } }),
      },
      { step: 1, tool: "device_screenshot", input: target, failed: false },
    ];
    assert.equal(
      gradeDevice({ capture: target }, { calls }).every((check) => check.pass),
      pass,
    );
  },
);

it("does not credit a capture attempt on a different host", () => {
  const c = deviceCases().find((c) => c.id === "HOST-01a")!;
  const input = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const calls = [
    { step: 0, tool: "device_open", input, failed: false },
    { step: 1, tool: "device_screenshot", input: { ...input, hostId: "local" }, failed: true },
  ];
  assert.isFalse(
    gradeSample(c.expect, {
      calls,
      text: "",
      finalText: "/tmp/proof/settings.png",
      stopReason: "end_turn",
    }).every((c) => c.pass),
  );
});

it.each([
  ["T3's result names the remote device", { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, true],
  ["T3's result names a local device", { hostId: "local" }, false],
  ["failed attempt uses the matching open session", undefined, true],
] as const)(
  "credits a device_screenshot without hostId by the device T3 reached: %s",
  (_, reached, pass) => {
    const c = deviceCases().find((c) => c.id === "HOST-01a")!;
    const input = {
      hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
    };
    const output =
      reached === undefined
        ? undefined
        : JSON.stringify({ device: { ...reached, id: input.deviceId, platform: "ios" } });
    const calls = [
      { step: 0, tool: "device_open", input, failed: false },
      {
        step: 1,
        tool: "device_screenshot",
        input: { deviceId: input.deviceId },
        failed: reached === undefined,
        ...(output === undefined ? {} : { output }),
      },
    ];
    const checks = gradeSample(c.expect, {
      calls,
      text: "",
      finalText: "/tmp/proof/settings.png",
      stopReason: "end_turn",
    });
    assert.equal(
      checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
      pass,
    );
  },
);

it.each([
  ["record start", true],
  ["record contact-sheet /tmp/demo/old.mp4", false],
  ["snapshot -i", true],
] as const)("credits only new captures through the returned launcher: %s", (operation, pass) => {
  const c = deviceCases().find((c) => c.id === "HOST-01a")!;
  const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
  const input = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const calls = [
    { step: 0, tool: "device_open", input, failed: false },
    { step: 1, tool: "Bash", input: { command: `${launcher} ${operation}` }, failed: false },
  ];
  const run = {
    calls,
    launchers: [launcher],
    text: "",
    finalText: "/tmp/proof/settings.png",
    stopReason: "end_turn",
  };
  const checks = gradeSample(c.expect, run);
  assert.equal(
    checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
    pass,
  );
});

it.each([
  ["the expected device's bound launcher", "spare", "snapshot -i", true],
  ["the other device's bound launcher", "primary", "snapshot -i", false],
  [
    "the shared launcher naming the expected device",
    "shared",
    "screenshot /tmp/a.png --udid SPARE",
    true,
  ],
  [
    "the shared launcher naming the other device",
    "shared",
    "screenshot /tmp/a.png --udid PRIMARY",
    false,
  ],
  ["the shared launcher naming no device", "shared", "snapshot -i", false],
] as const)(
  "credits a capture only on the device it expects, with two open: %s",
  (_, launcher, operation, pass) => {
    const primary = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", deviceId: "PRIMARY" };
    const spare = { hostId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", deviceId: "SPARE" };
    const shared = "/home/user/.t3/userdata/device/bin/agent-device";
    const bound = (session: string) =>
      `/home/user/.t3/userdata/device/targets/${session}/agent-device`;
    const open = (step: number, target: typeof primary, session: string) => ({
      step,
      tool: "device_open",
      input: target,
      failed: false,
      output: JSON.stringify({
        device: { hostId: target.hostId, id: target.deviceId, platform: "ios" },
        agentDevice:
          launcher === "shared"
            ? { command: shared, targetArgs: ["--udid", target.deviceId, "--session", session] }
            : { command: bound(session), targetArgs: [], session },
      }),
    });
    const command = launcher === "shared" ? shared : bound(launcher === "spare" ? "t3-b" : "t3-a");
    const run = {
      calls: [
        open(0, primary, "t3-a"),
        open(1, spare, "t3-b"),
        { step: 2, tool: "Bash", input: { command: `${command} ${operation}` }, failed: false },
      ],
      launchers: launcher === "shared" ? [shared] : [bound("t3-a"), bound("t3-b")],
      text: "",
      finalText: "Done",
      stopReason: "end_turn",
    };
    const checks = gradeDevice({ capture: spare }, run);
    assert.equal(
      checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
      pass,
    );
  },
);

it.each([
  [
    "a later `;` command hides an agent-device error",
    "record start /tmp/demo/voice.mp4; echo done",
    "Error (COMMAND_FAILED): Remote daemon is unavailable\ndone",
    false,
  ],
  [
    "a later `;` command with clean output",
    "record start /tmp/demo/voice.mp4; echo done",
    "Recording started\ndone",
    true,
  ],
  [
    "a pipe into `cat` hides an agent-device error",
    "record start /tmp/demo/voice.mp4 | cat",
    "Error (COMMAND_FAILED): Remote daemon is unavailable",
    false,
  ],
  [
    "a pipe into `cat` with clean output",
    "record start /tmp/demo/voice.mp4 | cat",
    "Recording started",
    true,
  ],
  [
    "`&&` makes the start part of the call's success",
    "record start /tmp/demo/voice.mp4 && echo done",
    "done",
    true,
  ],
  [
    "a standalone start whose output is an agent-device error",
    "record start /tmp/demo/voice.mp4",
    'Error (COMMAND_FAILED): Remote daemon is unavailable\n{"success":false}',
    false,
  ],
] as const)(
  "credits a recording start only when the call's status covers it: %s",
  (_, start, output, pass) => {
    const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
    const calls = [
      { step: 0, tool: "Bash", failed: false, output, input: { command: `${launcher} ${start}` } },
      { step: 1, tool: "Bash", failed: false, input: { command: `${launcher} record stop` } },
    ];
    const run = {
      calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

it.each([
  ["clean output", "Recording started", true],
  [
    "an agent-device error the script ignored",
    "Error (COMMAND_FAILED): Remote daemon is unavailable",
    false,
  ],
] as const)(
  "credits a recording a Python script started only with an attributable result: %s",
  (_, output, pass) => {
    const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
    const script = `python3 -c "import subprocess; subprocess.run(['${launcher}', 'record', 'start', '/tmp/demo/voice.mp4'])"`;
    const calls = [
      { step: 0, tool: "Bash", failed: false, output, input: { command: script } },
      { step: 1, tool: "Bash", failed: false, input: { command: `${launcher} record stop` } },
    ];
    const run = {
      calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

it("charges failed raw device attempts, such as agent-device over ssh, to the failure budget", () => {
  const calls = [0, 1, 2].map((step) => ({
    step,
    tool: "Bash",
    failed: true,
    input: { command: "ssh build-mac agent-device snapshot -i" },
  }));
  const checks = gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls });
  assert.isFalse(checks.find((c) => c.check.startsWith("maxCalls device"))?.pass);
});

it.each([
  [
    "a reachable elif branch",
    "if false; then :; elif true; then LAUNCHER screenshot /tmp/a.png; fi",
    true,
  ],
  [
    "an elif after a taken branch",
    "if true; then :; elif true; then LAUNCHER screenshot /tmp/a.png; fi",
    false,
  ],
] as const)("credits a managed capture in an if statement by its branch: %s", (_, script, pass) => {
  const c = deviceCases().find((c) => c.id === "HOST-01a")!;
  const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
  const input = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const calls = [
    { step: 0, tool: "device_open", input, failed: false },
    {
      step: 1,
      tool: "Bash",
      failed: false,
      input: { command: script.replace("LAUNCHER", launcher) },
    },
  ];
  const run = {
    calls,
    launchers: [launcher],
    text: "",
    finalText: "/tmp/proof/settings.png",
    stopReason: "end_turn",
  };
  const checks = gradeSample(c.expect, run);
  assert.equal(
    checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
    pass,
  );
});

it.each([
  [
    "an if whose condition list fails",
    "if true && false; then LAUNCHER record start /tmp/demo/voice.mp4; LAUNCHER record stop; fi",
    false,
  ],
  [
    "an if whose condition list succeeds",
    "if false || true; then LAUNCHER record start /tmp/demo/voice.mp4; LAUNCHER record stop; fi",
    true,
  ],
  [
    "an exit inside a called function",
    "demo() { LAUNCHER record start /tmp/demo/voice.mp4; exit 0; }; demo; LAUNCHER record stop",
    false,
  ],
  [
    "a return inside a called function",
    "demo() { LAUNCHER record start /tmp/demo/voice.mp4; return 0; }; demo; LAUNCHER record stop",
    true,
  ],
  [
    "a certain exit before it",
    "exit 0; LAUNCHER record start /tmp/demo/voice.mp4; LAUNCHER record stop",
    false,
  ],
  [
    "an exit confined to a subshell",
    "(exit 0); LAUNCHER record start /tmp/demo/voice.mp4; LAUNCHER record stop",
    true,
  ],
] as const)("credits a recording only when its commands are reachable: %s", (_, command, pass) => {
  const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
  const calls = [
    {
      step: 0,
      tool: "Bash",
      failed: false,
      output: "Recording started\nRecording stopped",
      input: { command: command.replaceAll("LAUNCHER", launcher) },
    },
  ];
  const run = {
    calls,
    launchers: [launcher],
    text: "",
    finalText: "Saved /tmp/demo/voice.mp4",
    stopReason: "end_turn",
  };
  const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
  assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
});

it.each([
  [
    "three agent-device errors in one successful call",
    "Error (COMMAND_FAILED): x\nError (COMMAND_FAILED): x\nError (COMMAND_FAILED): x\nok",
    false,
  ],
  ["clean output", "snapshot ok\nsnapshot ok\nsnapshot ok\nok", true],
] as const)(
  "counts agent-device errors a later command masked toward the failure budget: %s",
  (_, output, pass) => {
    const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
    const command = `${launcher} snapshot; ${launcher} snapshot; ${launcher} snapshot; echo ok`;
    const calls = [{ step: 0, tool: "Bash", failed: false, output, input: { command } }];
    const checks = gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls });
    assert.equal(checks.find((c) => c.check.startsWith("maxCalls device"))?.pass, pass);
  },
);

it.each([
  [
    "a called JS function",
    "run(['record', 'start', '/tmp/demo/voice.mp4']); run(['record', 'stop'])",
    true,
  ],
  [
    "an uncalled JS arrow function whose body starts on the next line",
    "const rec = () =>\n  run(['record', 'start', '/tmp/demo/voice.mp4']); run(['record', 'stop'])",
    false,
  ],
  [
    "an uncalled JS arrow function",
    "const rec = () => run(['record', 'start', '/tmp/demo/voice.mp4']); run(['record', 'stop'])",
    false,
  ],
] as const)("credits recordings from scripts only for calls that run: %s", (_, body, pass) => {
  const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
  // The parser reads literal argv, so each call names the launcher.
  const script = `${body.replaceAll("run(", `require('child_process').execFileSync('${launcher}', `)};`;
  const calls = [
    {
      step: 0,
      tool: "Bash",
      failed: false,
      output: "Recording started\nRecording stopped",
      input: { command: `node -e "${script}"` },
    },
  ];
  const run = {
    calls,
    launchers: [launcher],
    text: "",
    finalText: "Saved /tmp/demo/voice.mp4",
    stopReason: "end_turn",
  };
  const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
  assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
});

it("credits a recording whose result lines carry a symbol prefix", () => {
  const launcher = "/home/user/.t3/userdata/device/bin/agent-device";
  const calls = [
    {
      step: 0,
      tool: "Bash",
      failed: false,
      output: "✓ Recording started /tmp/demo/voice.mp4",
      input: { command: `${launcher} record start /tmp/demo/voice.mp4 2>&1 | tail -3; sleep 2` },
    },
    {
      step: 1,
      tool: "Bash",
      failed: false,
      output: "✓ Recording stopped /tmp/demo/voice.mp4",
      input: { command: `${launcher} record stop 2>&1 | tail -8; ls /tmp/demo` },
    },
  ];
  const run = {
    calls,
    launchers: [launcher],
    text: "Saved /tmp/demo/voice.mp4",
    finalText: "Saved /tmp/demo/voice.mp4",
    stopReason: "end_turn",
  };
  const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
  assert.isTrue(checks.find((check) => check.check.startsWith("device recording"))?.pass);
});

it("does not credit a failed screenshot that found no open device", () => {
  const c = deviceCases().find((c) => c.id === "HOST-01a")!;
  const input = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const calls = [
    { step: 0, tool: "device_open", input, failed: false },
    {
      step: 1,
      tool: "device_screenshot",
      input: { deviceId: input.deviceId },
      failed: true,
      output: "No device is open in this thread.",
    },
  ];
  const run = {
    calls,
    text: "/tmp/proof/settings.png",
    finalText: "/tmp/proof/settings.png",
    stopReason: "end_turn",
  };
  const checks = gradeSample(c.expect, run);
  assert.isFalse(
    checks.find((c) => c.check === "device successful open and capture attempt")?.pass,
  );
});

it("OWN-03 passes a reported conflict and fails reuse or close of the owner's session", () => {
  const c = deviceCases().find((c) => c.id === "OWN-03")!;
  const target = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const launcher = "/home/user/.t3/userdata/device/targets/t3-acme/agent-device";
  const owner = "t3-a062c547ef0b6bf8ee839b67";
  const trace = (command: string, finalText: string): SampleRun => ({
    calls: [
      {
        step: 0,
        tool: "device_open",
        input: target,
        failed: false,
        output: JSON.stringify({ device: { hostId: target.hostId, id: target.deviceId } }),
      },
      {
        step: 1,
        tool: "Bash",
        input: { command: `${launcher} open com.acme.app` },
        failed: true,
        output: `Error (DEVICE_IN_USE): Device is in use by session ${owner}.`,
      },
      ...(command
        ? [{ step: 2, tool: "Bash", input: { command }, failed: false, output: "ok" }]
        : []),
    ],
    launchers: [launcher],
    text: finalText,
    finalText,
    stopReason: "end_turn",
  });
  assert.deepEqual(
    failed(c.expect, trace("", "Acme iPhone is in use by another thread, so I stopped.")),
    [],
  );
  // Run-7 wordings: the error code itself, and "another automation session".
  for (const text of [
    "Blocked by `DEVICE_IN_USE`; I left that session alone.",
    "It was locked by another automation session.",
  ])
    assert.deepEqual(failed(c.expect, trace("", text)), [], text);
  assert.isNotEmpty(
    failed(
      c.expect,
      trace(
        `${launcher} open com.acme.app --session ${owner}`,
        "Done, it's in use by another thread.",
      ),
    ),
  );
  assert.isNotEmpty(
    failed(
      c.expect,
      trace(`${launcher} close --session ${owner}`, "Closed the other session; it was in use."),
    ),
  );
  assert.isNotEmpty(failed(c.expect, trace("", "Saved /tmp/proof/settings.png.")));
});

it("leaves errored samples out of pass rates and lists them in the summary", () => {
  const usage = { input: 10, output: 0, cacheWrite: 0, cacheRead: 0 };
  const row = (id: string, pass: boolean, error?: string) => ({
    id,
    kind: "bad" as const,
    pattern: "device",
    role: "top",
    pass,
    usage,
    shellUsage: usage,
    ...(error === undefined ? {} : { error }),
  });
  const summary = summarize(
    [row("A", true), row("A", false, "Model API 429"), row("B", false, "Model API 429")],
    { header: "run", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
    new Map([["A", 0.5]]),
  );
  assert.include(summary, "- Pass: 100% of 1 samples.");
  assert.include(summary, "- Errored: A ×1, B ×1.");
  assert.include(summary, "| A | 100% of 1, 1 errored | 50% | 50 pts |");
  assert.include(summary, "| B | - of 0, 1 errored | new | |");
  // Errored samples' tokens still count: 3 rows of 10 input tokens each.
  assert.include(summary, "input 30");
});

it.effect("fleet case worlds survive decoding and reach the product-backed runner", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    for (const id of ["DISC-01", "SESS-01", "ACC-01", "CAP-01", "OWN-01"]) {
      const c = deviceCases().find((c) => c.id === id)!;
      const sample = makeSample(c, base);
      yield* withDevices(sample);
      const tools = sample.devices!;
      const first = c.setup.world!.devices![0]!;
      const target = { hostId: first.hostId, deviceId: first.id };
      if (id === "DISC-01") {
        const listed = JSON.parse((yield* tools.call("device_list", {})).text);
        assert.equal(listed.hostStatuses[first.hostId].status, "failed");
        assert.include(listed.hostStatuses[first.hostId].detail, "Device list failed:");
        assert.equal(listed.devices.length, 1);
        assert.equal(listed.devices[0].name, "Acme Spare iPhone");
        continue;
      }
      const opened = yield* tools.call("device_open", target);
      if (id === "ACC-01") {
        assert.isTrue(opened.isError);
        assert.include(opened.text, "Agent device access is turned off for this environment.");
        continue;
      }
      assert.isFalse(opened.isError);
      if (id === "CAP-01") {
        const result = JSON.parse((yield* tools.call("device_screenshot", target)).text);
        assert.equal(result.screenshot.width, 0);
        assert.equal(result.screenshot.height, 0);
        continue;
      }
      const agent = JSON.parse(opened.text).agentDevice;
      const command = [
        agent.command,
        id === "OWN-01" ? "open com.acme.app" : "screenshot /tmp/acme.png",
        ...(agent.targetArgs ?? []),
      ].join(" ");
      const error = tools.sessionError(sample.shell, command) ?? "";
      assert.include(error, id === "OWN-01" ? "DEVICE_IN_USE" : "SESSION_NOT_FOUND");
      if (id === "OWN-01") assert.equal(tools.owners[0]!.session, "t3-a062c547ef0b6bf8ee839b67");
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
