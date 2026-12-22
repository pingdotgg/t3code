#!/usr/bin/env node
// An eval script, not server code: it starts Claude Code and reads files directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";

import { bankCases } from "./bank.ts";
import { type Case, cases, type Outcome } from "./cases.ts";
import {
  type Arm,
  type ArmId,
  arms,
  instructions,
  layer,
  type MomentNote,
  remember,
} from "./memory.ts";
import { type Row, summarize } from "./summary.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    arm: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    "max-usd": { type: "string", default: "5" },
  },
});
const { out, model } = values;
const maxUsd = Number(values["max-usd"]);
const armIds = (values.arm ?? Object.keys(arms)) as ReadonlyArray<ArmId>;
const selected = [...cases, ...bankCases].filter(
  ({ id }) =>
    values.case?.some((wanted) => id === wanted || NodePath.matchesGlob(id, wanted)) ?? true,
);
if (!out || selected.length === 0 || armIds.some((id) => !(id in arms))) {
  throw new Error(
    `Use --out <directory> [--model <id>] [--arm ${Object.keys(arms).join("|")}] [--case <id>] [--samples <count>] [--max-usd <total>].`,
  );
}
const outDirectory = out;
NodeFS.mkdirSync(outDirectory, { recursive: true });

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();

/** Runs Claude Code without the user's settings, plugins, CLAUDE.md or MCP servers. */
const startAgent = (input: {
  readonly task: string;
  readonly cwd: string;
  readonly home: string;
  readonly instructions: string;
  readonly search: boolean;
  readonly momentNotes: ReadonlyArray<MomentNote>;
}) => {
  const instructionsFile = NodePath.join(input.home, "instructions.txt");
  const mcpFile = NodePath.join(input.home, "mcp.json");
  NodeFS.writeFileSync(instructionsFile, input.instructions);
  const server = {
    command: process.execPath,
    args: [NodePath.join(import.meta.dirname, "searchServer.ts"), input.home],
  };
  NodeFS.writeFileSync(
    mcpFile,
    JSON.stringify({ mcpServers: input.search ? { "t3-code": server } : {} }),
  );
  const momentFile = NodePath.join(input.home, "moment.json");
  NodeFS.writeFileSync(momentFile, JSON.stringify(input.momentNotes));
  const hook = NodePath.join(import.meta.dirname, "momentHook.ts");
  const afterTool = [
    { hooks: [{ type: "command", command: `"${process.execPath}" "${hook}" "${momentFile}"` }] },
  ];
  return new Promise<ReadonlyArray<any>>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      "claude",
      [
        "-p",
        input.task,
        "--model",
        model,
        "--append-system-prompt-file",
        instructionsFile,
        "--mcp-config",
        mcpFile,
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--tools",
        "Bash,Read,Edit,Write,Grep,Glob,ToolSearch",
        "--allowedTools",
        "Bash,Edit,Write,mcp__t3-code__t3_learning_search",
        // Bash can write only inside the task's own folder.
        "--settings",
        JSON.stringify({
          sandbox: { enabled: true },
          hooks:
            input.momentNotes.length === 0
              ? {}
              : { PostToolUse: afterTool, PostToolUseFailure: afterTool },
        }),
        "--max-budget-usd",
        "0.5",
        "--no-session-persistence",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
      {
        cwd: input.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 240_000,
        env: {
          // A Claude Code session that starts this eval must not configure the agents in it.
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => !name.startsWith("CLAUDE") || name === "CLAUDE_CONFIG_DIR",
            ),
          ),
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          // As the server does, so the search tool is one the agent has to look up first.
          ENABLE_TOOL_SEARCH: "true",
          npm_config_logs_max: "0",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", () => {
      const events = stdout.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line)]));
      if (events.some(({ type }) => type === "result")) resolve(events);
      else reject(new Error(`Claude Code gave no result: ${stderr.slice(-500)}`));
    });
  });
};

const runOne = async (fixture: Case, armId: ArmId, sample: number): Promise<Row> => {
  const arm: Arm = arms[armId];
  // Neither path may hint at a test: the agent sees both.
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "projects-")));
  const cwd = NodePath.join(root, "acme-app");
  const home = NodePath.join(root, "state");
  NodeFS.mkdirSync(home);
  try {
    for (const [file, text] of Object.entries(fixture.files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cwd, file), text);
    }
    git(cwd, "init", "--quiet", "--initial-branch=main");
    git(cwd, "config", "user.name", "Dev");
    git(cwd, "config", "user.email", "dev@example.com");
    git(cwd, "add", ".");
    git(cwd, "commit", "--quiet", "-m", "Initial import");
    const memory = await Effect.runPromise(
      remember(fixture, arm.note !== false, sample).pipe(
        Effect.provide(layer(home)),
        Effect.scoped,
      ),
    );
    const given = instructions(arm, memory);
    const events = await startAgent({
      task: fixture.task,
      cwd,
      home,
      instructions: given,
      search: arm.search,
      momentNotes: arm.moment?.(memory) ?? [],
    });
    NodeFS.writeFileSync(
      NodePath.join(outDirectory, `${fixture.id}.${armId}.${sample}.jsonl`),
      events.map((event) => JSON.stringify(event)).join("\n"),
    );
    const calls = events.flatMap((event) =>
      event.type === "assistant"
        ? event.message.content.filter((part: any) => part.type === "tool_use")
        : [],
    );
    const result = events.find(({ type }) => type === "result");
    const outcome: Outcome = {
      commands: calls.flatMap(({ name, input }) => (name === "Bash" ? [input.command] : [])),
      read: (file) => {
        const path = NodePath.join(cwd, file);
        return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : "";
      },
      git: (...args) => git(cwd, ...args),
    };
    return {
      case: fixture.id,
      arm: armId,
      sample,
      given: fixture.note !== undefined && given.includes(fixture.note.guidance),
      problems: result.is_error
        ? [`stopped: ${result.subtype}`, ...fixture.problems(outcome)]
        : fixture.problems(outcome),
      searches: calls
        .filter(({ name }) => name.endsWith("t3_learning_search"))
        .map(({ input }) => String(input.query)),
      toolCalls: calls.length,
      usd: result.total_cost_usd,
      seconds: Math.round(result.duration_ms / 1_000),
    };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

// Every arm once before any arm again, so a run cut short by --max-usd is still balanced.
const queue = Array.from({ length: Number(values.samples) }, (_, sample) =>
  selected.flatMap((fixture) => armIds.map((armId) => ({ fixture, armId, sample: sample + 1 }))),
).flat();
const planned = queue.length;
const rows: Array<Row> = [];
let failures = 0;
const spent = () => rows.reduce((total, row) => total + row.usd, 0);
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (spent() >= maxUsd) return;
      const { fixture, armId, sample } = next;
      try {
        const row = await runOne(fixture, armId, sample);
        rows.push(row);
        process.stdout.write(
          `${rows.length}/${planned} ${row.case} ${row.arm} ${row.problems.join("; ") || "ok"}\n`,
        );
      } catch (error) {
        failures += 1;
        process.stderr.write(`${fixture.id} ${armId} did not run: ${error}\n`);
      }
    }
  }),
);
NodeFS.writeFileSync(
  NodePath.join(outDirectory, "results.jsonl"),
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
);
const report = [
  `${model}: ${rows.length} of ${planned} runs, ${failures} did not run, $${spent().toFixed(2)} at API prices`,
  "",
  summarize(rows),
].join("\n");
NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), report);
process.stdout.write(`\n${report}\n`);
