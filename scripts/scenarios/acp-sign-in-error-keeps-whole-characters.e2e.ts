import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

const DETAIL = "Could not reach the demo sign-in server.";
// The key emoji straddles the 500-unit limit on the agent's diagnostic.
const DIAGNOSTIC = `${`${DETAIL} ${"Connection refused. ".repeat(26)}`.slice(0, 499)}🔑 Try again.`;
const ACP = String.raw`
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? {
    protocolVersion: 2,
    info: { name: "demo-sign-in-agent", version: "1.0.0" },
    authMethods: [{ type: "agent", methodId: "login", name: "Sign in" }],
  } : method === "auth/logout" ? {} : undefined;
  const error = method === "auth/login"
    ? { code: -32603, message: ${JSON.stringify(DIAGNOSTIC)} }
    : method === "session/new"
      ? { code: -32000, message: "Authentication required" }
      : { code: -32601, message: "Method not found" };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error }) }) + "\n");
}
`;

test(
  "ACP sign-in errors keep whole characters when shortened",
  WEB,
  async ({ dume, app, screen }) => {
    const instanceId = ProviderInstanceId.make("demo-sign-in-agent");
    const project = await dume.project("demo", { "sign-in-agent.mjs": ACP });
    await runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Demo sign-in agent",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [path.join(project, "sign-in-agent.mjs")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    try {
      await dume.open(`/settings/providers?instanceId=${instanceId}`);
      await screen.getByRole("button", "Sign in", { exact: true }).tap();
      const failure = screen.getByText(
        /^The ACP agent could not complete sign-in\. Could not reach the demo sign-in server\./,
      );
      try {
        await failure.waitFor();
        expect(await failure.textContent()).toBe(
          `The ACP agent could not complete sign-in. ${DIAGNOSTIC.slice(0, 499)}…`,
        );
      } finally {
        await app.screenshot("acp-request-error");
      }
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId },
          });
        }).pipe(Effect.scoped),
      );
    }
  },
);
