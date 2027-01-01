// Devin Cloud demo with mocked HTTP: no key, no network, nothing sent.
// Usage: node apps/server/src/devin-cloud/demo.mjs [repo-path]
// Without a path it builds a sample repo with a declared .srp/ contract.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { acceptDevinCloudProposal, gateDevinCloudProposal } from "./DevinCloudGate.ts";
import * as DevinCloud from "./DevinCloudService.ts";

const sampleRepo = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-cloud-demo-"));
  NodeFS.mkdirSync(NodePath.join(root, ".srp", "contracts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "manifest.yaml"),
    "repository:\n  id: urn:srp:example.org:repository:demo\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "contracts", "contracts.json"),
    JSON.stringify({
      identity: "urn:srp:example.org:contract:demo-contracts",
      compatibility: "unknown",
      "x-paths": ["packages/contracts/"],
    }),
  );
  return root;
};

const root = process.argv[2] ?? sampleRepo();
console.log(`Repository: ${root}\n`);

const requests = [];
const mockHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.suspend(() => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push(`${request.method} ${request.url}`);
      const payload = {
        session_id: "devin-demo123",
        url: "https://app.devin.ai/sessions/devin-demo123",
        status: request.method === "DELETE" ? "exit" : "running",
        status_detail: "working",
        acus_consumed: 0.5,
        pull_requests: [{ pr_url: "https://github.com/example/repo/pull/1", pr_state: "open" }],
        structured_output: { summary: "demo", changed_paths: ["src/index.ts"] },
      };
      if (request.method === "POST" && body.length > 0) {
        console.log("== Prompt sent to the (mocked) Devin API ==\n");
        console.log(JSON.parse(body).prompt ?? JSON.parse(body).message, "\n");
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  ),
);

const program = Effect.gen(function* () {
  const devin = yield* DevinCloud.DevinCloudService;
  const created = yield* devin.createSession({
    prompt: "Fix the parser and add a regression test",
    repositoryRoot: root,
    title: "Parser fix (demo)",
  });
  console.log("== Session lifecycle (mocked) ==");
  console.log(`created: ${created.sessionId} status=${created.status} url=${created.url}`);
  const fetched = yield* devin.getSession(created.sessionId);
  console.log(`status: ${fetched.status}/${fetched.statusDetail} acus=${fetched.acusConsumed}`);
  yield* devin.sendMessage({ sessionId: created.sessionId, message: "Also update the docs" });
  console.log("message sent (mocked)");
  const terminated = yield* devin.terminateSession({ sessionId: created.sessionId, archive: true });
  console.log(`terminated: status=${terminated.status}\n`);
  console.log(`requests:\n  ${requests.join("\n  ")}\n`);

  console.log("== SRP gate on the returned proposal ==");
  const touchingContract = gateDevinCloudProposal({
    repositoryRoot: root,
    session: fetched,
    diff: "diff --git a/packages/contracts/src/index.ts b/packages/contracts/src/index.ts\n+++ b/packages/contracts/src/index.ts\n",
  });
  console.log(`contract diff: ${touchingContract.decision}: ${touchingContract.reasons[0]}`);
  const clear = gateDevinCloudProposal({
    repositoryRoot: root,
    session: fetched,
    diff: "diff --git a/src/index.ts b/src/index.ts\n+++ b/src/index.ts\n",
  });
  console.log(`plain diff: ${clear.decision}: ${clear.reasons[0]}`);
  try {
    acceptDevinCloudProposal({ verdict: clear, approved: false });
  } catch (error) {
    console.log(`accept without approval refused: ${error.message}`);
  }
  console.log(
    `accept with approval: ${acceptDevinCloudProposal({ verdict: clear, approved: true }).accepted}`,
  );
});

await Effect.runPromise(
  program.pipe(
    Effect.provide(
      DevinCloud.layer({
        apiKey: Redacted.make("cog_demo-mock-only"),
        organizationId: "org-demo123",
      }).pipe(Layer.provide(mockHttp)),
    ),
  ),
);
