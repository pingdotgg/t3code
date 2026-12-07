// @effect-diagnostics nodeBuiltinImport:off - The test writes a real guard script to run.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ToolCallCheck } from "@t3tools/provider-core/server/ToolCallPolicy";
import { ToolCallPolicy as ToolCallPolicyTag } from "@t3tools/provider-core/server/ToolCallPolicy";

import * as ToolCallPolicy from "./ToolCallPolicy.ts";

// A guard in the line protocol: refuses `rm -rf /`, never answers `sleep`, exits on `exit`.
const GUARD = `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const command = String(req.tool_input?.command ?? "");
  if (command === "exit") process.exit(3);
  if (command === "sleep") return;
  const output = command === "rm -rf /"
    ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no rm of / (" + req.thread_id + ")" } }
    : null;
  process.stdout.write(JSON.stringify({ id: req.id, output }) + "\\n");
});
`;

const guardPath = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-guard-"));
  const file = NodePath.join(dir, "guard.cjs");
  NodeFS.writeFileSync(file, GUARD, { mode: 0o755 });
  return file;
};

const call = (command: string): ToolCallCheck => ({
  thread_id: "thread-1",
  provider: "claudeAgent",
  session_id: "s",
  cwd: "/tmp",
  tool_name: "Bash",
  tool_input: { command },
});

const withGuards = (value: string, events?: string) =>
  ToolCallPolicy.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_PRE_TOOL_GUARDS: value,
          ...(events === undefined ? {} : { T3CODE_PRE_TOOL_GUARD_EVENTS: events }),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

it.effect("a guard's deny reaches the caller with its reason; other calls run", () =>
  Effect.gen(function* () {
    const policy = yield* ToolCallPolicyTag;
    assert.deepStrictEqual(yield* policy.check(call("ls")), { allow: true });
    assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), {
      allow: false,
      reason: "no rm of / (thread-1)",
    });
  }).pipe(Effect.provide(withGuards(guardPath()))),
);

// Live clock: the hung call is let through by the real 2 s timeout.
it.live(
  "a guard that dies or hangs lets the call through, is restarted and reported once per change",
  () => {
    const guard = guardPath();
    const events = NodePath.join(NodePath.dirname(guard), "events.jsonl");
    return Effect.gen(function* () {
      const policy = yield* ToolCallPolicyTag;
      assert.deepStrictEqual(yield* policy.check(call("exit")), { allow: true });
      assert.deepStrictEqual(yield* policy.check(call("sleep")), { allow: true });
      assert.isFalse((yield* policy.check(call("rm -rf /"))).allow);
      const lines = NodeFS.readFileSync(events, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepStrictEqual(
        lines.map((line) => [line.state, line.provider, line.why]),
        [
          ["failed", "claudeAgent", "ended before answering"],
          ["recovered", "claudeAgent", "answers again"],
        ],
      );
    }).pipe(Effect.provide(withGuards(guard, events)));
  },
);

it.effect("no guards configured: every call runs", () =>
  Effect.gen(function* () {
    const policy = yield* ToolCallPolicyTag;
    assert.isFalse(policy.enabled);
    assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), { allow: true });
  }).pipe(Effect.provide(withGuards(""))),
);

it("reads Claude Code's deny and the older block decision", () => {
  assert.strictEqual(
    ToolCallPolicy.guardDenial({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: " why " },
    }),
    "why",
  );
  assert.strictEqual(ToolCallPolicy.guardDenial({ decision: "block", reason: "r" }), "r");
  assert.isNull(
    ToolCallPolicy.guardDenial({ hookSpecificOutput: { permissionDecision: "allow" } }),
  );
  assert.isNull(ToolCallPolicy.guardDenial(null));
  assert.isNull(ToolCallPolicy.parseGuards("relative:/abs"));
});
