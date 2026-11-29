// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const AGENT = "escaped-hash-agent";

// The command stays running until the test's go-ahead, so the row keeps its running label.
const acp = (signals: string) => String.raw`
import { existsSync, watch } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = "escaped-hash-scenario";
const signals = ${JSON.stringify(signals)};
const waitFor = (signal) =>
  new Promise((resolve) => {
    const watcher = watch(signals, (_event, name) => {
      if (name !== signal) return;
      watcher.close();
      resolve();
    });
    if (existsSync(signals + "/" + signal)) {
      watcher.close();
      resolve();
    }
  });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    update({ sessionUpdate: "tool_call", toolCallId: "escaped-hash", title: "Run command", kind: "execute", status: "in_progress", rawInput: { command: "bash -lc 'cd x\\ #tag; git --version'" } });
    await waitFor("finish");
    update({ sessionUpdate: "tool_call_update", toolCallId: "escaped-hash", status: "completed" });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "A running shell script names the program after a hash that follows an escaped space",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const script = NodePath.join(project, "escaped-hash-acp.mjs");
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    const signals = await NodeFSP.mkdtemp(NodePath.join(T3_HOME, "escaped-hash-"));
    await NodeFSP.writeFile(script, acp(signals));
    settings.providerInstances[AGENT] = {
      driver: "acpRegistry",
      displayName: "Escaped hash agent",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [script] },
    };
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      // The settings watcher registers the agent asynchronously; start once the server lists it.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) =>
              (event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : []
              ).some((provider) => provider.instanceId === AGENT),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped),
      );
      const { cli } = makeState(T3_HOME);
      const started = await runPromise(
        cli([
          "thread",
          "start",
          project,
          "Check the git version.",
          "--title",
          "Escaped hash",
          "--provider",
          AGENT,
          "--model",
          "default",
          "--json",
        ]),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };

      await t3.open({ threadId });
      await screen.getByText("Working for", { exact: false }).first().waitFor({ timeout: 60_000 });
      try {
        await expect(screen.getByText("Running git").first()).toBeVisible({ timeout: 15_000 });
      } finally {
        await app.screenshot("running-command-label");
      }
    } finally {
      try {
        await NodeFSP.writeFile(NodePath.join(signals, "finish"), "");
      } finally {
        await NodeFSP.writeFile(settingsPath, originalSettings);
      }
    }
  },
);
