// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const ACP = `
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [verificationSession] = process.argv.slice(2);
let authenticatedHere = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
      authMethods: [{ id: "local", name: "Local demo account" }],
    };
  } else if (method === "authenticate") {
    authenticatedHere = true;
    result = {};
  } else if (method === "session/new") {
    if (authenticatedHere) writeFileSync(verificationSession, "");
    result = { sessionId: authenticatedHere ? "verification" : "probe" };
  } else if (method === "session/list") {
    result = {
      sessions: [
        { sessionId: "existing", cwd: params.cwd, title: "Existing conversation" },
        ...(existsSync(verificationSession)
          ? [{ sessionId: "verification", cwd: params.cwd, title: "Untitled conversation" }]
          : []),
      ],
    };
  } else if (method === "session/delete") {
    if (params.sessionId === "verification") rmSync(verificationSession, { force: true });
    result = {};
  }
  const response = result === undefined
    ? { id, error: { code: -32601, message: "Method not found" } }
    : { id, result };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\\n");
}
`;

test(
  "Signing in to an ACP agent leaves its native session history unchanged",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "account-agent.mjs": ACP });
    const instanceId = ProviderInstanceId.make("scenario-sign-in-session");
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
              displayName: "Local Account Agent",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [
                  NodePath.join(project, "account-agent.mjs"),
                  NodePath.join(project, "verification-session"),
                ],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    await t3.open(`/settings/providers?instanceId=${instanceId}`);
    await screen.getByRole("button", "List sessions", { exact: true }).tap({ timeout: 60_000 });
    await screen.getByText("Existing conversation", { exact: true }).waitFor();
    await screen.getByRole("button", "Sign in", { exact: true }).tap({ timeout: 60_000 });
    await screen.getByText("Signed in.", { exact: true }).waitFor();
    await t3.open(`/settings/providers?instanceId=${instanceId}`);
    await screen.getByRole("button", "List sessions", { exact: true }).tap({ timeout: 60_000 });
    await screen.getByText("Existing conversation", { exact: true }).waitFor();

    const verification = screen.getByText("Untitled conversation", { exact: true });
    await app.screenshot("native-sessions-after-sign-in");
    expect(await verification.isVisible()).toBe(false);
  },
);
