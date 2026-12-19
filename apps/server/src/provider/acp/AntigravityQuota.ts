import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpClient from "effect-acp/client";

import { makeAntigravityStdoutTransform } from "../antigravityAuthSupport.ts";
import { acpUsageSupport } from "../antigravityCliRelease.ts";

const limitLine = /^\s+- (Five Hour|Weekly) Limit Remaining: (\d{1,3}(?:\.\d+)?)%(.*)$/;
const resetSuffix = /^ \(resets (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\)$/;

function parseLimit(line: string, family: string) {
  const match = limitLine.exec(line);
  if (!match) return [];
  const [, label, percent, suffix] = match;
  const remaining = Number(percent);
  const reset = suffix ? resetSuffix.exec(suffix) : undefined;
  if (remaining > 100 || reset === null) return [];
  const window = label === "Weekly" ? "weekly" : "5h";
  return [
    {
      id: `${family}-${window}`,
      window,
      remaining_fraction: remaining / 100,
      ...(reset ? { reset_time: `${reset[1]}T${reset[2]}:00Z` } : {}),
    },
  ];
}

// /usage also reports context usage. Only read top-level model groups under Quota.
function parseQuota(markdown: string) {
  const [, body] = markdown.split(/^### Quota\s*$/m);
  if (!body) return undefined;
  const [quota = ""] = body.split(/^#/m, 1);
  const groups = quota.split(/^- /m).flatMap((block) => {
    const [heading = "", ...lines] = block.split(/\r?\n/);
    const name = /^\*\*(Gemini|Claude and GPT) [Mm]odels\*\*$/.exec(heading)?.[1];
    if (!name) return [];
    const family = name === "Gemini" ? "gemini" : "3p";
    return [{ name, buckets: lines.flatMap((line) => parseLimit(line, family)) }];
  });
  return groups.length ? groups : undefined;
}

const requestQuota = Effect.fn("AntigravityQuota.request")(function* (
  cwd: string,
  advertised: Queue.Queue<boolean>,
) {
  const acp = yield* AcpClient.AcpClient;
  const { agentInfo } = yield* acp.agent.initialize({ protocolVersion: 1 });
  const support = acpUsageSupport(agentInfo?.version);
  if (support === "unknown") return undefined;
  if (support === "updateRequired") return support;

  const session = yield* acp.agent.createSession({ cwd, mcpServers: [] });
  yield* acp.handleSessionUpdate(({ sessionId, update }) => {
    if (sessionId !== session.sessionId || update.sessionUpdate !== "available_commands_update") {
      return Effect.void;
    }
    const supported = update.availableCommands.some((command) => command.name === "usage");
    return Queue.offer(advertised, supported).pipe(Effect.asVoid);
  });

  const response = yield* Ref.make("");
  yield* acp.handleSessionUpdate(({ sessionId, update }) => {
    if (sessionId !== session.sessionId || update.sessionUpdate !== "agent_message_chunk")
      return Effect.void;
    const { content } = update;
    if (content.type !== "text") return Effect.void;
    return Ref.update(response, (text) => (text + content.text).slice(0, 256 * 1024));
  });
  if (!(yield* Queue.take(advertised))) return undefined;
  const result = yield* acp.agent.prompt({
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "/usage" }],
  });
  return result.stopReason === "end_turn" ? parseQuota(yield* Ref.get(response)) : undefined;
});

export const readAcpQuota = Effect.fn("AntigravityQuota.read")(function* (input: {
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly logFile: string;
}) {
  const { executablePath, cwd, env } = input;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Reuse the CLI probe's private home without starting a login or loading user customizations.
  const args = [
    "acp",
    "--gemini-dir",
    path.join(cwd, ".gemini"),
    "--app-data-dir",
    "antigravity-cli",
    "--include-default-customizations=false",
    "--log-file",
    input.logFile,
  ];
  const resolved = yield* resolveSpawnCommand(executablePath, args, { env });
  const child = yield* spawner.spawn(
    ChildProcess.make(resolved.command, resolved.args, {
      cwd,
      env,
      extendEnv: false,
      shell: resolved.shell,
      stderr: "ignore",
      forceKillAfter: "5 seconds",
    }),
  );
  // ACP may buffer several command lists during session/new. Only the latest can authorize /usage.
  const advertised = yield* Queue.sliding<boolean>(1);
  return yield* requestQuota(cwd, advertised).pipe(
    Effect.provide(
      AcpClient.layerChildProcess(child, {
        transformStdout: makeAntigravityStdoutTransform(),
        onTermination: () => Queue.offer(advertised, false).pipe(Effect.asVoid),
      }),
    ),
  );
}, Effect.scoped);
