// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const ACP = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Real agents persist credentials, so later probe processes stay signed in.
const marker = new URL("./signed-in", import.meta.url);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\\n");
  if (method === "initialize") {
    send({ result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "current-login", name: "Current login" }] } });
  } else if (method === "authenticate" && params.methodId === "current-login") {
    writeFileSync(marker, "");
    send({ result: {} });
  } else if (method === "session/new") {
    if (existsSync(marker)) send({ result: { sessionId: "signed-in" } });
    else send({ error: { code: -32000, message: "Authentication required" } });
  } else {
    send({ error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "Sign in uses the only method an updated ACP agent offers",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "updated-sign-in.mjs": ACP });
    const instanceId = ProviderInstanceId.make("updated-sign-in");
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
              displayName: "Updated sign-in agent",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(project, "updated-sign-in.mjs")],
                authMethodId: "previous-login",
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    await t3.open(`/settings/providers?instanceId=${instanceId}`);
    await screen.getByRole("button", "Sign in", { exact: true }).tap();
    const status = screen.getByRole("status").filter({
      hasText: /Signed in\.|The provider did not advertise this sign-in method/,
    });
    await status.waitFor();
    await app.screenshot("sign-in-with-one-advertised-method");
    await expect(status).toHaveText("Signed in.", { timeout: 2_000 });
  },
);
