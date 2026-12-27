import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveIssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { runCliWith } from "../binCli.ts";

it.live(
  "parses repeated filters, scopes devices and routes a manual selection to the running server",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "akcode-autofix-" });
      const requests: Array<{ tag: string; payload: unknown }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeWS.WebSocketServer>((resolve, reject) => {
              const ws: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
                { port: 0, host: "127.0.0.1" },
                () => resolve(ws),
              );
              ws.once("error", reject);
            }),
        ),
        (ws) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const client of ws.clients) client.terminate();
                ws.close(() => resolve());
              }),
          ),
      );
      server.on("connection", (socket) =>
        socket.on("message", (data) => {
          const request = JSON.parse(data.toString()) as {
            _tag: string;
            tag: string;
            payload: unknown;
            id: string;
          };
          if (request._tag !== "Request") return;
          requests.push(request);
          const value =
            request.tag === WS_METHODS.issueAutoFixUpsertRule
              ? resolveIssueAutoFixRule(
                  { projectId: ProjectId.make("app"), name: "bugs" },
                  "rule-1",
                )
              : { runs: [] };
          socket.send(
            JSON.stringify({
              _tag: "Exit",
              requestId: request.id,
              exit: { _tag: "Success", value },
            }),
          );
        }),
      );
      const address = server.address();
      if (!address || typeof address === "string") return yield* Effect.die("Expected a TCP port");
      yield* persistServerRuntimeState({
        path: baseDir + "/userdata/server-runtime.json",
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        }),
      });
      const run = (args: string[]) =>
        runCliWith(["autofix", ...args, "--base-dir", baseDir, "--json"]);
      yield* run([
        "create",
        "--project",
        "app",
        "--name",
        "bugs",
        "--prefix",
        "[bug]",
        "--prefix",
        "fix:",
        "--label",
        "urgent",
        "--device",
        "host-1",
        "--auto-merge",
        "--merge-method",
        "rebase",
        "--no-tiers",
        "--model",
        "fast",
        "--provider",
        "codex",
        "--effort",
        "high",
        "--default-device",
        "host-1",
        "--fallback-device",
        "host-2",
        "--fallback-device",
        "host-3",
        "--no-goal",
        "--yolo",
      ]);
      yield* run(["run", "rule-1", "--issue", "7", "--issue", "9"]);
      yield* run(["run", "rule-1"]);
      yield* run(["runs", "--rule", "rule-1"]);
      expect(requests).toMatchObject([
        {
          tag: "issueAutoFix.upsertRule",
          payload: {
            projectId: "app",
            allowedEnvironmentIds: ["host-1"],
            matcher: { titlePrefixes: ["[bug]", "fix:"], requiredLabels: ["urgent"] },
            defaultEnvironmentId: "host-1",
            fallbackEnvironmentIds: ["host-2", "host-3"],
            workflow: {
              autoMergeOnCiPass: true,
              mergeMethod: "rebase",
              goalMode: false,
              yoloMode: true,
              settleThreadOnDone: true,
            },
            modelPolicy: {
              useProviderFallbackTiers: false,
              fallbackModelSelection: {
                instanceId: "codex",
                model: "fast",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          },
        },
        {
          tag: "issueAutoFix.enqueueIssues",
          payload: { ruleId: "rule-1", issueKeys: ["7", "9"], skipDebounce: true },
        },
        { tag: "issueAutoFix.triggerRuleNow", payload: { ruleId: "rule-1" } },
        { tag: "issueAutoFix.listRuns", payload: { ruleId: "rule-1" } },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);
