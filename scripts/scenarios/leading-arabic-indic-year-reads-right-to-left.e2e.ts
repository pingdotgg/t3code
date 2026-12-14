import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const QUESTION = "Which year should the report cover?";
const YEAR = "۱۴۰۵";

const recording = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo-session",
        mode: "form",
        message: QUESTION,
        requestedSchema: {
          type: "object",
          properties: {
            year: { type: "string", title: "Year", description: QUESTION, enum: ["2025", "2026"] },
            year__other: { type: "string", title: "Other" },
          },
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId: "<session-id>",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Thanks." },
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "A leading Arabic-Indic year stays on the right while typing and in the answer history",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const replayAgent = await runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const agentPath = yield* path.fromFileUrl(
          new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
        );
        return yield* (yield* FileSystem.FileSystem).readFileString(agentPath);
      }),
    );
    const project = await t3.project("Report demo", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": recording,
    });
    const instanceId = ProviderInstanceId.make("scenario-year-agent");
    await runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Year fixture",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [path.join(project, "replay/dev-replay-agent.ts")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const { cli } = makeState(T3_HOME);
    const started = await runPromise(
      cli(
        [
          "thread",
          "start",
          project,
          "Ask me which year the report covers.",
          "--title",
          "Report year",
          "--provider",
          instanceId,
          "--model",
          "default",
          "--wait",
          "--json",
        ],
        [2],
      ),
    );
    const { threadId } = JSON.parse(started.stdout) as { threadId: string };
    await t3.open({ threadId });
    await screen.getByText(QUESTION, { exact: true }).first().waitFor();

    // Where the year sits inside its own line: "right" when it hugs the line's right edge.
    const yearSide = (selector: string) =>
      browser.evaluate(
        ({ selector, year }) => {
          const line = [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
            element.textContent?.startsWith(year),
          );
          if (!line) return null;
          const range = document.createRange();
          range.selectNodeContents(line);
          const text = range.getBoundingClientRect();
          const box = line.getBoundingClientRect();
          return box.right - text.right < 2 ? "right" : text.left - box.left < 2 ? "left" : "?";
        },
        { selector, year: YEAR },
      );

    await screen.getByTestId("composer-editor").tap();
    await browser.keyboard.type(`${YEAR} `);
    await app.screenshot("year-typed");
    const whileTyping = await yearSide('[data-testid="composer-editor"] p');

    await browser.keyboard.press("Enter");
    await screen.getByText("Thanks.", { exact: true }).waitFor({ timeout: 60_000 });
    await screen.getByText(QUESTION, { exact: true }).last().tap();
    await app.screenshot("answer-history");
    const inHistory = await yearSide("p.whitespace-pre-wrap");

    expect({ whileTyping, inHistory }).toEqual({ whileTyping: "right", inHistory: "right" });
  },
);
