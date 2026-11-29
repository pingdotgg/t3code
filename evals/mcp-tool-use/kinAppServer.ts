/**
 * `--harness app-server`: a Kin lead's sample in `codex app-server`, as Kin runs GPT models
 * (`lead/turn/providers/codex.ts`). run.ts calls it from runSample; it runs only after run.ts loaded.
 */
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";

import {
  CONFINED_CONFIG,
  FULL_SESSION_CONFIG,
} from "../../apps/server/src/kin/lead/turn/providers/codex.ts";
import { TRIAGE_SEAT_INSTRUCTIONS } from "../../apps/server/src/kin/lead/outsideTriage.ts";
import { kinSeatOf } from "./kin-seat.ts";
import type { AppServer, AppServerEvent } from "./appServer.ts";
import {
  kinDelivery,
  isText,
  KIN_SHARED_PROMPT,
  filledEvent,
  kinInstructions,
  kinSessionOf,
  kinTurnFiles,
  replyFollowUp,
  shownText,
  writtenText,
} from "./kin.ts";
import {
  answerToolCall,
  buildMessages,
  EvalToolCallError,
  makeSample,
  normalizeToolName,
  ranCalls,
  settle,
  type ApiMessage,
  type Base,
  type RunConfig as Config,
  type McpToolUseCase,
  type Sample,
  type Usage,
} from "./run.ts";

const T3_PREFIX = "mcp__t3-code__";
const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

/** Earlier turns as Responses items; a tool call carries its namespace, as Codex records one. */
const responsesHistory = (messages: ReadonlyArray<ApiMessage>, namespace: string): Array<unknown> =>
  messages.flatMap((message) =>
    message.content.flatMap((block): Array<unknown> => {
      if (block.type === "tool_use")
        return [
          {
            type: "function_call",
            call_id: block.id,
            name: valueText(block.name).replace(T3_PREFIX, ""),
            namespace,
            arguments: JSON.stringify(block.input ?? {}),
          },
        ];
      if (block.type === "tool_result")
        return [
          {
            type: "function_call_output",
            call_id: block.tool_use_id,
            output: valueText(block.content),
          },
        ];
      if (!isText(block)) return [];
      return [
        {
          type: "message",
          role: message.role,
          content: [
            { type: message.role === "user" ? "input_text" : "output_text", text: block.text },
          ],
        },
      ];
    }),
  );

const APP_SERVER_NAMESPACE = "t3_code";
const eventBlock = (event: AppServerEvent) =>
  event.type === "text"
    ? { type: "text", text: event.text }
    : { type: "tool_use", id: event.id, name: `${T3_PREFIX}${event.tool}`, input: event.args };

/**
 * One sample in `codex app-server`, confined as Kin's Codex descriptor confines a Kin thread: Kin's
 * instructions as the base instructions, no environment, and the turn's T3 and Kin tools as dynamic
 * tools that the case's mocks answer. A Claude lead's ToolSearch list becomes Codex's deferred loading.
 */
export const runAppServerSample = Effect.fn("evaluateMcpToolUse.runAppServerSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  server: AppServer,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage },
) {
  const t3 = [...new Map(base.t3.map((tool) => [tool.name, tool])).values()];
  const sample: Sample = {
    ...makeSample(testCase, base),
    tools: t3,
    shellUsage: spent.shellUsage,
  };
  sample.kinFiles = yield* kinTurnFiles(testCase);
  const messages = buildMessages(sample, "legacy", true).map((message) => ({
    ...message,
    // Claude Code's reminders (its ToolSearch list) are its harness, not the case.
    content: message.content.filter((block) => !base.reminders.includes(block)),
  }));
  const last = messages.at(-1);
  if (testCase.prompt === "" || last?.role !== "user")
    return yield* Effect.die(new Error(`${testCase.id}: the app-server harness needs a prompt.`));
  const prompt = last.content
    .filter(isText)
    .map((block) => block.text)
    .join("\n\n");
  // As Kin's sessions decide (`toolSearch`): a tool waits only where the model can look it up.
  const outsideTriage = kinSeatOf(testCase) === "outside-triage";
  const lookup = !outsideTriage && (yield* Effect.promise(() => server.knowsModel(config.model)));
  const deferred = new Set(lookup ? base.deferred.map((tool) => tool.name) : []);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const { calls } = sample;
  let step = 0;
  const ownerSession = kinSessionOf(testCase) && !KIN_SHARED_PROMPT.test(testCase.prompt);
  const runTurn = (
    prompt: string,
    history: ReturnType<typeof responsesHistory>,
    images?: ReadonlyArray<string>,
  ) =>
    Effect.tryPromise({
      try: () =>
        server.runTurn({
          model: config.model,
          effort: config.effort,
          // An owner-only session's note says it has a shell, as Kin's does; the eval runs none, so
          // it keeps the session's web search and no sub-agents nobody here would answer.
          baseInstructions: outsideTriage
            ? TRIAGE_SEAT_INSTRUCTIONS
            : kinInstructions(ownerSession ? "owner" : "confined", "codex").text,
          ...(outsideTriage ? { disableConfiguredMcpServers: true } : {}),
          config: ownerSession
            ? { ...FULL_SESSION_CONFIG, "agents.enabled": false }
            : CONFINED_CONFIG,
          namespace: APP_SERVER_NAMESPACE,
          tools: t3.map((tool) => ({
            name: tool.name.replace(T3_PREFIX, ""),
            description: valueText(tool.description),
            inputSchema: tool.input_schema,
            deferLoading: deferred.has(tool.name),
          })),
          history,
          prompt,
          images,
          maxToolCalls:
            outsideTriage || config.maxSteps === 0
              ? Infinity
              : Math.max(config.maxSteps, testCase.maxSteps ?? 0) * 3,
          onEvent: (event) => sample.responses.push([eventBlock(event)]),
          onToolCall: (tool, args) => {
            const use = {
              type: "tool_use" as const,
              id: `call_${step}`,
              name: `${T3_PREFIX}${tool}`,
              input: args,
            };
            const [recorded] = ranCalls(sample, step++, [use]);
            if (recorded !== undefined) calls.push(recorded);
            return runPromise(
              answerToolCall(sample, config, filledEvent(testCase, use, normalizeToolName)).pipe(
                Effect.map((answer) => {
                  settle(recorded, answer);
                  return { text: valueText(answer.content), failed: answer.is_error === true };
                }),
              ),
            );
          },
        }),
      catch: (cause) => new EvalToolCallError({ tool: "app-server", cause }),
    });
  const record = (result: Awaited<ReturnType<AppServer["runTurn"]>>) => {
    spent.usage.input += result.usage.input - result.usage.cached;
    spent.usage.cacheRead += result.usage.cached;
    spent.usage.output += result.usage.output;
    return result.events.findLast((event) => event.type === "text" && event.phase !== "commentary");
  };
  const history = responsesHistory(messages.slice(0, -1), APP_SERVER_NAMESPACE);
  const initial = yield* runTurn(
    prompt,
    history,
    sample.kinFiles?.images.map((image) => `data:${image.mimeType};base64,${image.data}`),
  );
  const firstFinal = record(initial);
  let finalText = firstFinal?.type === "text" ? firstFinal.text : "";
  const followUp = initial.stopReason === "end_turn" ? replyFollowUp(sample, finalText) : undefined;
  let { stopReason } = initial;
  let reasoningTokens = initial.usage.reasoning;
  const transcript = [...initial.items];
  if (followUp !== undefined) {
    const exchange: Array<ApiMessage> = [last];
    let callIndex = 0;
    for (const event of initial.events) {
      if (event.type === "text") {
        exchange.push({ role: "assistant", content: [eventBlock(event)] });
      } else {
        exchange.push(
          { role: "assistant", content: [eventBlock(event)] },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: event.id,
                content: calls[callIndex++]?.output ?? "",
              },
            ],
          },
        );
      }
    }
    const result = yield* runTurn(followUp.prompt, [
      ...history,
      ...responsesHistory(exchange, APP_SERVER_NAMESPACE),
    ]);
    const final = record(result);
    finalText = final?.type === "text" ? final.text : "";
    stopReason = result.stopReason;
    reasoningTokens += result.usage.reasoning;
    transcript.push(...result.items);
  }
  return {
    calls,
    text: shownText(sample.responses),
    wroteText: writtenText(sample.responses),
    ...kinDelivery(sample),
    stopReason,
    finalText,
    ...(followUp?.kind === "rescue" ? { rescue: followUp.prompt } : {}),
    ...(followUp?.kind === "nudge" ? { nudge: followUp.prompt, nudged: true } : {}),
    silent: replyFollowUp(sample, finalText)?.kind === "rescue",
    linked: [...sample.linked],
    usage: spent.usage,
    shellUsage: sample.shellUsage,
    reasoningTokens,
    transcript,
  };
});
