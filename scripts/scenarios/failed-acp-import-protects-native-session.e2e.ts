// oxlint-disable effecttsgo/node-builtin-import -- The scenario launches a local ACP fixture.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const SESSION_TITLE = "Native session to recover";
const ACP = `
import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const results = {
    initialize: {
      protocolVersion: 1,
      agentInfo: { name: "session-scenario", version: "1.0.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
      authMethods: [],
    },
    "session/new": { sessionId: "health-probe" },
    "session/list": {
      sessions: [{ sessionId: "native-draft", cwd: params?.cwd, title: ${JSON.stringify(SESSION_TITLE)} }],
    },
    "session/delete": {},
  };
  const error = method === "session/load"
    ? { code: -32603, message: "Native history is temporarily unavailable" }
    : { code: -32601, message: "Method not found" };
  const result = results[method];
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id, ...(result === undefined ? { error } : { result }),
  }) + "\\n");
});
`;

test(
  "A failed history import protects the native session once its T3 thread exists",
  WEB,
  async ({ t3, app, screen }) => {
    const instanceId = ProviderInstanceId.make("scenario-failed-import-agent");
    const project = await t3.project("demo", { "session-agent.mjs": ACP });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Session scenario agent",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(project, "session-agent.mjs")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    await t3.open(`/settings/providers?instanceId=${instanceId}`);
    await screen.getByRole("button", "Advanced", { exact: true }).tap();
    await screen.getByRole("button", "List sessions", { exact: true }).tap({ timeout: 60_000 });
    await screen.getByText(SESSION_TITLE, { exact: true }).waitFor();
    const remove = screen.getByRole("button", "Delete", { exact: true });
    expect(await remove.isEnabled()).toBe(true);
    await screen.getByRole("button", "Import", { exact: true }).tap();
    await screen
      .getByText("Could not import the ACP session history.", { exact: true })
      .waitFor({ timeout: 60_000 });
    await screen.getByRole("button", "Loading", { exact: true }).waitFor({ state: "hidden" });
    await remove.waitFor();
    await app.screenshot("native-session-after-history-import-failed");
    expect(await remove.isEnabled()).toBe(false);
  },
);
