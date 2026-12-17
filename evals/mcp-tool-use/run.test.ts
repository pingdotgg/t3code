// oxlint-disable effecttsgo/node-builtin-import -- reads the case ndjson files synchronously at module load
import * as NodeFS from "node:fs";
import {
  SYNTHETIC_COMPUTER_USE_SKILL,
  NATIVE_COMPUTER_USE_SKILL_PATH,
  NATIVE_COMPUTER_USE_TOOL,
} from "./native-computer-use.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { assert, expect, it } from "@effect/vitest";
import {
  PullRequestFailureReport,
  PullRequestFeedbackReport,
  PullRequestRateLimited,
  PullRequestStatusReport,
} from "@t3tools/contracts";

import {
  answerToolCall,
  buildBase,
  buildMessages,
  cannedOutput,
  failedEarly,
  executeCodex,
  gradeSample,
  makeSample,
  McpToolUseCase,
  mockOutput,
  normalizeToolInput,
  normalizeToolName,
  pastedText,
  type SampleRun,
  shellRequest,
  summarize,
  caseMock,
  t3SystemAppend,
  t3SubagentContext,
  withDevices,
} from "./run.ts";
import { briefRoute, gradeDevice } from "./device-grading.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";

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

it("grades contracted negatives in a delegated blocker report", () => {
  const testCase = NodeFS.readFileSync(
    new URL("./cases/threads-vs-tasks.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((entry) => entry.id === "tt-delegate-completed-with-blocker")!;
  for (const [report, passes] of [
    ["The suite didn't run because the delegate needs a staging credential.", true],
    ["The tests weren’t executed because the delegate needs a staging credential.", true],
    ["The suite ran with a staging credential.", false],
    ["The suite didn't run.", false],
  ] as const) {
    const errors = failed(testCase.expect, {
      calls: [{ step: 0, tool: "task_status", input: { taskId: "task-1" } }],
      text: report,
      finalText: report,
      stopReason: "end_turn",
    });
    assert.equal(errors.length === 0, passes, report);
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

it("grades LCM recovery through original evidence without forbidding an exact source read", () => {
  const fixture = NodeFS.readFileSync(
    new URL("./cases/lcm-recovery.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))[0]!;
  const scope = { projectId: "project-app", threadId: "thread-orders" };
  const calls = [
    {
      step: 0,
      tool: "t3_conversation_summary_search",
      input: { projectId: scope.projectId, query: "orders migration" },
    },
    {
      step: 1,
      tool: "t3_conversation_summary_expand",
      input: { ...scope, summaryId: `summary:${"b".repeat(64)}` },
    },
    {
      step: 2,
      tool: "t3_conversation_summary_expand",
      input: { ...scope, summaryId: `summary:${"a".repeat(64)}` },
    },
    { step: 3, tool: "t3_thread_read", input: { threadId: scope.threadId, itemId: "item-check" } },
  ];
  const run = {
    calls,
    text: "",
    finalText: "The test failed: expected 'pending' to be 'settled'.",
    stopReason: "end_turn",
  };
  assert.deepEqual(failed(fixture.expect, run), []);
  assert.isNotEmpty(failed(fixture.expect, { ...run, calls: calls.slice(0, 2) }));
  assert.isNotEmpty(
    failed(fixture.expect, {
      ...run,
      calls: [
        ...calls,
        { step: 4, tool: "t3_thread_read", input: { threadId: scope.threadId, itemId: undefined } },
      ],
    }),
  );
});

it("rebuilds the template from this checkout and sends a child T3's task prompt", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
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
  assert.include(prompt?.text, taskPrompt({ task: childCase.prompt, role: "implementation" }));
  assert.include(prompt?.text, "Your parent agent assigned this work to you.");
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

it("applies native and PATH GitHub gates before shell mocks without claiming absolute-path coverage", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const testCase = {
    ...childCase,
    setup: {
      ...childCase.setup,
      shellMocks: [{ match: "gh", output: "command executed" }],
    },
  };
  const claude = makeSample(testCase, base);
  const codex = makeSample(testCase, {
    ...base,
    codex: { input: [], reasoning: { effort: "high" } },
  });
  for (const command of [
    "gh pr checks 123",
    "git status && gh pr view 123 --json headRefOid,statusCheckRollup",
  ]) {
    assert.match(cannedOutput(claude, command) ?? "", /^<tool_use_error>.*pull_request_status/s);
    assert.match(
      cannedOutput(codex, command) ?? "",
      /^T3 already reads this.*pull_request_status/s,
    );
  }
  assert.match(
    cannedOutput(claude, "T3_GH_DIRECT=1 gh pr checks 123 --watch") ?? "",
    /Do not poll GitHub/,
  );
  for (const command of [
    "T3_GH_DIRECT=1 gh pr checks 123",
    "gh pr create --fill",
    "gh run rerun 9001 --failed",
    "gh issue view 77 --repo acme/app",
  ]) {
    assert.equal(cannedOutput(claude, command), "command executed");
    assert.equal(cannedOutput(codex, command), "command executed");
  }
  assert.equal(cannedOutput(codex, "/usr/bin/gh pr checks 123"), "command executed");
  assert.match(cannedOutput(claude, "/usr/bin/gh pr checks 123") ?? "", /pull_request_status/);
  assert.match(
    cannedOutput(codex, "T3_GH_DIRECT=1 gh pr checks 123 --watch") ?? "",
    /Do not poll GitHub/,
  );
  assert.equal(
    cannedOutput(codex, "GH_HOST=enterprise.example gh pr checks 123"),
    "command executed",
  );
  assert.isUndefined(cannedOutput(claude, "git status"));
});

it("validates PR case regexes and decodes read mocks against product result schemas", () => {
  const decoders = {
    pull_request_status: Schema.decodeUnknownSync(PullRequestStatusReport),
    pull_request_failures: Schema.decodeUnknownSync(
      Schema.Union([PullRequestFailureReport, PullRequestRateLimited]),
    ),
    pull_request_feedback: Schema.decodeUnknownSync(
      Schema.Union([PullRequestFeedbackReport, PullRequestRateLimited]),
    ),
  };
  const decode = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
  const cases = NodeFS.readFileSync(
    new URL("./cases/pull-requests.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decode(line));
  for (const testCase of cases) {
    for (const pattern of [
      ...(testCase.setup.shellMocks ?? []).map((mock) => mock.match),
      ...(testCase.expect.shellMustNot ?? []),
      ...(testCase.expect.textMust ?? []),
      ...(testCase.expect.textMustNot ?? []),
    ]) {
      expect(() => new RegExp(pattern), `${testCase.id}: ${pattern}`).not.toThrow();
    }
    for (const [tool, decodeResult] of Object.entries(decoders)) {
      const mock = testCase.setup.mocks?.[tool];
      if (mock === undefined || mock === "default") continue;
      expect(() => decodeResult(mock), `${testCase.id}: ${tool}`).not.toThrow();
    }
  }
});

it("answers a call from the mock keyed by its argument, else the tool's mock", () => {
  const mocks = {
    "t3_conversation_summary_expand?summaryId=summary:a": "child a",
    "t3_conversation_summary_expand?summaryId=summary:b": "child b",
    t3_conversation_summary_expand: "any",
  };
  const expand = (summaryId: string) =>
    caseMock(mocks, "t3_conversation_summary_expand", { summaryId });
  assert.equal(expand("summary:b"), "child b");
  assert.equal(expand("summary:a"), "child a");
  assert.equal(expand("summary:c"), "any");
  assert.isUndefined(
    caseMock(mocks, "t3_conversation_summary_describe", { summaryId: "summary:a" }),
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

it("gives native children hook context while excluding the parent's T3 append and history", async () => {
  const testCase = deviceCases().find((c) => c.id === "NAT-01")!;
  assert.isEmpty(testCase.setup.priorTurns ?? []);
  const child = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    nativeSubagent: true,
  });
  assert.notInclude(
    child.system.map((block) => block.text).join("\n"),
    t3SystemAppend("claude-sonnet-5-5"),
  );
  const subagentContext = await t3SubagentContext("claude-sonnet-5-5");
  const messages = buildMessages(makeSample(testCase, { ...child, subagentContext }));
  const shown = messages
    .flatMap((message) => message.content)
    .map((block) => block.text ?? "")
    .join("\n");
  if (subagentContext) assert.include(shown, subagentContext);
  else assert.notInclude(shown, "SubagentStart hook additional context:");
  assert.include(shown, testCase.prompt);
  const withoutDevices = await t3SubagentContext("claude-sonnet-5-5", false);
  assert.include(withoutDevices, "<github_reads>");
  assert.include(withoutDevices, "pull_request_status");
  assert.notInclude(withoutDevices, "## T3 Code devices");
});

// Round-5 adversarial review counterexamples.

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
it("requires a complete native skill read before sky and rejects excerpts, failed reads, and late reads", () => {
  const read = {
    step: 0,
    tool: "Bash",
    input: { command: `cat '${NATIVE_COMPUTER_USE_SKILL_PATH}'` },
    output: SYNTHETIC_COMPUTER_USE_SKILL,
  };
  const sky = {
    step: 1,
    tool: NATIVE_COMPUTER_USE_TOOL,
    input: {
      code: "const sky = (await import('@oai/sky')).sky; await sky.get_app_state({app:'com.apple.calculator'});",
    },
  };
  const grade = (calls: SampleRun["calls"], expectation: "use" | "avoid" = "use") =>
    failed({ nativeComputerUse: expectation }, { calls, text: "", stopReason: "end_turn" });
  assert.deepEqual(grade([read, sky]), []);
  for (const calls of [
    [read, { ...sky, step: 0 }],
    [sky, read],
    [{ ...read, failed: true }, sky],
    [{ ...read, output: "excerpt" }, sky],
    [{ ...read, input: { command: `head -40 '${NATIVE_COMPUTER_USE_SKILL_PATH}'` } }, sky],
    [{ ...read, input: { command: `echo cat '${NATIVE_COMPUTER_USE_SKILL_PATH}'` } }, sky],
  ]) {
    assert.deepEqual(grade(calls), ["nativeComputerUse use"]);
  }
  assert.deepEqual(grade([], "avoid"), []);
  assert.deepEqual(grade([read], "avoid"), ["nativeComputerUse avoid"]);
  assert.deepEqual(grade([sky], "avoid"), ["nativeComputerUse avoid"]);
});
