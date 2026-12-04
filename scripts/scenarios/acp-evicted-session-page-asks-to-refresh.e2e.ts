// @effect-diagnostics nodeBuiltinImport:off -- The scenario stages a local ACP executable.
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const ACP = `
import { createInterface } from "node:readline";

const session = (number, cwd) => ({
  sessionId: "native-" + number,
  cwd,
  title: "Native conversation " + number,
});
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result =
    method === "initialize" ? {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    } :
    method === "session/new" ? { sessionId: "health-probe" } :
    method === "session/list" ? (
      params.cursor === undefined
        ? { sessions: Array.from({ length: 257 }, (_, index) => session(index + 1, params.cwd)) }
        : undefined
    ) :
    undefined;
  const response = result === undefined
    ? { id, error: method === "session/list"
        ? { code: -32602, message: "Unknown session cursor" }
        : { code: -32601, message: "Method not found" } }
    : { id, result };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\\n");
}
`;

test(
  "An evicted native session page tells the reader to refresh",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "session-agent.mjs": ACP });
    const instanceId = ProviderInstanceId.make("scenario-expired-session-page");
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
    await screen.getByRole("button", "List sessions", { exact: true }).tap({ timeout: 60_000 });
    const more = screen.getByRole("button", "Load more", { exact: true });
    await more.waitFor();

    // Other clients can refresh this same provider while the first client still has its list open.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const projectId = projects.find((entry) => entry.workspaceRoot === project)?.id;
        if (!projectId) throw new Error("The scenario project was not found.");
        for (let index = 0; index < 16; index++) {
          yield* client["server.listAcpRegistrySessions"]({ instanceId, projectId });
        }
      }).pipe(Effect.scoped),
    );

    await more.tap();
    await screen.getByText("Could not list ACP sessions", { exact: true }).waitFor();
    await app.screenshot("evicted-session-page");
    expect(
      await screen.getByText("The ACP session list expired. List sessions again.").isVisible(),
    ).toBe(true);
  },
);
