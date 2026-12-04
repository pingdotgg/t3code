import { CommandId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { ScenarioError } from "./shell.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const decodeLaunch = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: Schema.Struct({ threadId: ThreadId }) }),
    }),
  ),
);

const launchThroughMcp = Effect.fn("scenario.launchThroughMcp")(function* (
  origin: string,
  args: object,
) {
  const { stdout } = yield* makeState(T3_HOME).cli([
    "auth",
    "session",
    "issue",
    "--subject",
    "mcp-client",
    "--scope",
    "orchestration:read",
    "--scope",
    "orchestration:operate",
    "--token-only",
  ]);
  const client = yield* HttpClient.HttpClient;
  let sessionId: string | undefined;
  const send = Effect.fnUntraced(function* (message: object) {
    const response = yield* client.execute(
      HttpClientRequest.post(`${origin}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${stdout.trim()}`,
          ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
        }),
        HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
      ),
    );
    sessionId = response.headers["mcp-session-id"] ?? sessionId;
    return yield* response.text;
  });
  yield* send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "scenario", version: "1" },
    },
  });
  yield* send({ method: "notifications/initialized" });
  const body = yield* send({
    id: 2,
    method: "tools/call",
    params: { name: "t3_thread_launch", arguments: args },
  });
  const payload =
    body
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice(6) ?? body;
  const launch = yield* decodeLaunch(payload).pipe(
    Effect.mapError(() => new ScenarioError({ message: `The MCP launch failed: ${payload}` })),
  );
  return launch.result.structuredContent.threadId;
}, Effect.provide(FetchHttpClient.layer));

test(
  "A launch on a linked environment stays reachable from its parent's Lineage",
  WEB,
  async ({ t3, app, screen }) => {
    const origin = app.baseUrl ?? "";
    const project = await t3.project("coordinator");
    const parent = await t3.thread({
      project,
      title: "Coordinator",
      messages: ["Coordinate the remote work"],
    });
    const parentEnvironment = await runPromise(environmentId(origin));
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      const remote = makeState(SECOND_HOME);
      const remoteProject = await remote.state.project("worker");
      const title = "Remote launch";
      const childId = await runPromise(
        Effect.gen(function* () {
          const primary = yield* rpcClient(T3_HOME, origin);
          const client = yield* rpcClient(SECOND_HOME, host);
          for (const connection of [primary, client]) {
            yield* connection["server.updateSettings"]({
              patch: { linkedEnvironmentsEnabled: true },
            });
          }
          const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
          const { credential } = yield* decodePairing(pairing.stdout);
          yield* primary["peerLinks.link"]({
            url: host,
            pairingCode: credential,
            access: "full-access",
          });
          const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
          const projectId = projects.find((entry) => entry.workspaceRoot === remoteProject)?.id;
          if (projectId === undefined)
            return yield* new ScenarioError({ message: "Missing worker project" });
          // Until its first probe finishes, the replay provider advertises only a placeholder model.
          for (const connection of [primary, client]) {
            yield* connection.subscribeServerConfig({}).pipe(
              Stream.filter((event) =>
                (event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses" || event.type === "providerStatusDeltas"
                    ? event.payload.providers
                    : []
                ).some(
                  (provider) =>
                    provider.instanceId === "devReplay" &&
                    (provider.models ?? []).some((model) => model.slug === "showcase"),
                ),
              ),
              Stream.runHead,
            );
          }
          return yield* launchThroughMcp(origin, {
            environmentId: yield* environmentId(host),
            projectId,
            title,
            modelSelection: { instanceId: "devReplay", model: "showcase" },
            delegatedFrom: {
              environmentId: parentEnvironment,
              threadId: ThreadId.make(parent.threadId),
              title: "Coordinator",
            },
          });
        }).pipe(Effect.scoped),
      );
      await runPromise(
        remote.cli(["thread", "send", childId, "Do the remote work", "--wait", "--json"], [2]),
      );
      const requestId = await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(SECOND_HOME, host);
          const { thread, runtimeRequests } = yield* client["orchestration.getThreadProjection"]({
            threadId: childId,
          });
          const request = runtimeRequests.find((entry) => entry.status === "pending");
          if (thread.delegatedFrom?.threadId !== parent.threadId || request === undefined)
            return yield* new ScenarioError({
              message: "The linked launch did not reach approval",
            });
          return request.id;
        }).pipe(Effect.scoped),
      );

      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const pairing = screen.getByRole("dialog");
      await pairing.getByPlaceholder("backend.example.com").fill(host);
      await pairing.getByPlaceholder("PAIRCODE").fill(token);
      await pairing.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor();

      await t3.open(parent);
      const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
      await details.waitFor();
      if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
      const childRow = screen.getByRole("button", /Remote launch on Scenario/);
      try {
        await expect(childRow).toBeVisible();
      } finally {
        await app.screenshot("cross-environment-launch-waiting");
      }
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(SECOND_HOME, host);
          yield* client["orchestration.dispatchCommand"]({
            type: "runtime-request.respond",
            commandId: CommandId.make("scenario:approve-linked-launch"),
            threadId: childId,
            requestId,
            decision: "accept",
          });
        }).pipe(Effect.scoped),
      );
      await screen.getByRole("button", /Previous agents/).tap();
      await expect(childRow).toBeVisible();
      await app.screenshot("cross-environment-launch-completed");
    } finally {
      await server.stop();
    }
  },
);
