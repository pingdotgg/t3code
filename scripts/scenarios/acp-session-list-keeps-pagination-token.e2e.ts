// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP executable.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const ACP = `
import { createInterface } from "node:readline";

// An opaque cursor can encode the IDs the agent has already returned.
const ids = Array.from({ length: 60 }, (_, index) => "sample-conversation-session-" + index);
const nextCursor = Buffer.from(JSON.stringify(ids)).toString("base64url");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "probe" } });
  } else if (method === "session/list" && params.cursor === undefined) {
    send({ id, result: {
      nextCursor,
      sessions: ids.map((sessionId, index) => ({
        sessionId,
        cwd: params.cwd,
        title: "Native conversation " + (index + 1),
      })),
    } });
  } else if (method === "session/list" && params.cursor === nextCursor) {
    send({ id, result: {
      sessions: [{ sessionId: "archived", cwd: params.cwd, title: "Older conversation" }],
    } });
  } else {
    send({ id, error: method === "session/list"
      ? { code: -32602, message: "Invalid session cursor" }
      : { code: -32601, message: "Method not found" },
    });
  }
}
`;

test(
  "Load more opens the next ACP session page when its cursor is long",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "session-agent.mjs": ACP });
    const instanceId = ProviderInstanceId.make("scenario-long-session-cursor");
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
              displayName: "Local Session Agent",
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
    await screen.getByRole("button", "Load more", { exact: true }).tap();
    await screen.getByRole("button", "Refresh", { exact: true }).waitFor();

    const older = screen.getByText("Older conversation", { exact: true });
    await app.screenshot("native-sessions-after-load-more");
    expect(await older.isVisible()).toBe(true);
  },
);
