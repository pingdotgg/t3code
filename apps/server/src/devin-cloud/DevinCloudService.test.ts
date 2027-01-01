import {
  DEFAULT_SERVER_SETTINGS,
  DevinCloudSettings,
  secretSettingsFields,
} from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodePath from "node:path";

import {
  acceptDevinCloudProposal,
  DevinCloudProposalBlockedError,
  DevinCloudProposalNotApprovedError,
  gateDevinCloudProposal,
} from "./DevinCloudGate.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DevinCloud from "./DevinCloudService.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const sessionPayload = {
  session_id: "devin-abc123",
  url: "https://app.devin.ai/sessions/devin-abc123",
  status: "running",
  status_detail: "working",
  acus_consumed: 1.5,
  pull_requests: [{ pr_url: "https://github.com/example/repo/pull/1", pr_state: "open" }],
  structured_output: { summary: "done", changed_paths: ["src/index.ts"] },
};

const mockHttp = (
  requests: Array<RecordedRequest>,
  reply: (request: RecordedRequest) => { status: number; body: unknown },
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const recorded: RecordedRequest = {
          method: request.method,
          url: request.url,
          authorization: request.headers["authorization"],
          body: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
        };
        requests.push(recorded);
        const { status, body } = reply(recorded);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }),
    ),
  );

const layerV3 = (
  requests: Array<RecordedRequest>,
  reply: (request: RecordedRequest) => { status: number; body: unknown } = () => ({
    status: 200,
    body: sessionPayload,
  }),
) =>
  DevinCloud.layer({
    apiKey: Redacted.make("cog_test-only"),
    organizationId: "org-test123",
  }).pipe(Layer.provide(mockHttp(requests, reply)));

const layerV1 = (requests: Array<RecordedRequest>) =>
  DevinCloud.layer({ apiKey: Redacted.make("apk_test-only") }).pipe(
    Layer.provide(mockHttp(requests, () => ({ status: 200, body: sessionPayload }))),
  );

const layerFromSettings = (
  requests: Array<RecordedRequest>,
  apiKey: string,
  organizationId: string,
) =>
  DevinCloud.layerFromSettings.pipe(
    Layer.provide(mockHttp(requests, () => ({ status: 200, body: sessionPayload }))),
    Layer.provide(
      Layer.succeed(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            devinCloud: {
              apiKey,
              organizationId,
              wikiAutoUpdate: { enabled: true, intervalMinutes: 60 },
              sshHosts: [],
            },
          }),
        } as never),
      ),
    ),
    Layer.provide(Layer.succeed(SecretResolver.SecretResolver, {} as never)),
  );

const makeDeclaredRepo = (): string => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-devin-cloud-"));
  NodeFS.mkdirSync(NodePath.join(root, ".srp", "contracts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "manifest.yaml"),
    "repository:\n  id: urn:srp:example.org:repository:fixture\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "contracts", "contracts.json"),
    JSON.stringify({
      identity: "urn:srp:example.org:contract:fixture-contracts",
      compatibility: "unknown",
      "x-paths": ["packages/contracts/"],
    }),
  );
  return root;
};

describe("DevinCloudService v3", () => {
  it.effect(
    "creates, reads, messages and terminates a session with SRP context in the prompt",
    () =>
      Effect.gen(function* () {
        const requests: Array<RecordedRequest> = [];
        const root = makeDeclaredRepo();
        const result = yield* Effect.gen(function* () {
          const devin = yield* DevinCloud.DevinCloudService;
          const created = yield* devin.createSession({
            prompt: "Fix the parser",
            repositoryRoot: root,
            title: "Parser fix",
            repos: ["example/repo"],
            maxAcuLimit: 10,
          });
          const fetched = yield* devin.getSession(created.sessionId);
          const messaged = yield* devin.sendMessage({
            sessionId: created.sessionId,
            message: "Also add a regression test",
          });
          const terminated = yield* devin.terminateSession({
            sessionId: created.sessionId,
            archive: true,
          });
          return { created, fetched, messaged, terminated, apiVersion: yield* devin.apiVersion };
        }).pipe(Effect.provide(layerV3(requests)));

        expect(result.apiVersion).toBe("v3");
        expect(result.created.sessionId).toBe("devin-abc123");
        expect(result.created.pullRequests[0]?.url).toContain("/pull/1");
        expect(result.fetched.statusDetail).toBe("working");
        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          "POST https://api.devin.ai/v3/organizations/org-test123/sessions",
          "GET https://api.devin.ai/v3/organizations/org-test123/sessions/devin-abc123",
          "POST https://api.devin.ai/v3/organizations/org-test123/sessions/devin-abc123/messages",
          "DELETE https://api.devin.ai/v3/organizations/org-test123/sessions/devin-abc123?archive=true",
        ]);
        expect(requests.every((r) => r.authorization === "Bearer cog_test-only")).toBe(true);
        const createBody = requests[0]?.body as { prompt: string; repos: string[] };
        expect(createBody.prompt).toContain("Fix the parser");
        expect(createBody.prompt).toContain("<srp>");
        expect(createBody.prompt).toContain("Discovering is not authorizing");
        expect(createBody.prompt).toContain("comes back as a proposal");
        expect(createBody.repos).toEqual(["example/repo"]);
        expect(requests[2]?.body).toEqual({ message: "Also add a regression test" });
      }),
  );

  it.effect("lists sessions and surfaces RFC 9457 errors without the key", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const listed = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        return yield* devin.listSessions({ first: 5 });
      }).pipe(
        Effect.provide(
          layerV3(requests, () => ({ status: 200, body: { items: [sessionPayload] } })),
        ),
      );
      expect(listed).toHaveLength(1);
      expect(requests[0]?.url).toContain("first=5");

      const failure = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        return yield* Effect.exit(devin.getSession("devin-missing"));
      }).pipe(
        Effect.provide(
          layerV3([], () => ({
            status: 404,
            body: {
              type: "about:blank",
              title: "Not Found",
              status: 404,
              detail: "no such session",
            },
          })),
        ),
      );
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(String(failure.cause)).toContain("no such session");
        expect(String(failure.cause)).not.toContain("cog_test-only");
      }
    }),
  );

  it.effect("refuses an over-limit prompt before sending anything", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const failure = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        return yield* Effect.exit(
          devin.createSession({ prompt: "x".repeat(DevinCloud.DEVIN_CLOUD_MAX_PROMPT_CHARS) }),
        );
      }).pipe(Effect.provide(layerV3(requests)));
      expect(failure._tag).toBe("Failure");
      expect(requests).toEqual([]);
    }),
  );
});

describe("DevinCloudService v1 fallback", () => {
  it.effect("creates and reads via v1; message and terminate are formal unknowns", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const result = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        const created = yield* devin.createSession({ prompt: "Fix the parser" });
        const fetched = yield* devin.getSession(created.sessionId);
        const message = yield* Effect.exit(
          devin.sendMessage({ sessionId: created.sessionId, message: "hi" }),
        );
        const terminate = yield* Effect.exit(
          devin.terminateSession({ sessionId: created.sessionId }),
        );
        return { created, fetched, message, terminate, apiVersion: yield* devin.apiVersion };
      }).pipe(Effect.provide(layerV1(requests)));

      expect(result.apiVersion).toBe("v1");
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST https://api.devin.ai/v1/sessions",
        "GET https://api.devin.ai/v1/session/devin-abc123",
      ]);
      expect(result.message._tag).toBe("Failure");
      expect(result.terminate._tag).toBe("Failure");
      if (result.terminate._tag === "Failure") {
        expect(String(result.terminate.cause)).toContain("DevinCloudUnsupportedError");
      }
    }),
  );

  it.effect("reads the key and organization from T3 settings", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const created = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        return yield* devin.createSession({ prompt: "Fix the parser" });
      }).pipe(Effect.provide(layerFromSettings(requests, "cog_from-settings", "org-test123")));
      expect(created.sessionId).toBe("devin-abc123");
      expect(requests[0]?.url).toBe("https://api.devin.ai/v3/organizations/org-test123/sessions");
      expect(requests[0]?.authorization).toBe("Bearer cog_from-settings");
    }),
  );

  it.effect("without a key in T3 settings, sends nothing and fails as not configured", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const failure = yield* Effect.gen(function* () {
        const devin = yield* DevinCloud.DevinCloudService;
        return yield* Effect.exit(devin.createSession({ prompt: "Fix the parser" }));
      }).pipe(Effect.provide(layerFromSettings(requests, "", "")));
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(String(failure.cause)).toContain("DevinCloudNotConfiguredError");
      }
      expect(requests).toEqual([]);
    }),
  );

  it("declares apiKey as a settings secret, empty by default", () => {
    expect(secretSettingsFields(DevinCloudSettings)).toEqual(["apiKey"]);
    expect(DEFAULT_SERVER_SETTINGS.devinCloud).toEqual({
      apiKey: "",
      organizationId: "",
      wikiAutoUpdate: { enabled: true, intervalMinutes: 60 },
      sshHosts: [],
    });
  });
});

describe("DevinCloudGate", () => {
  const session: DevinCloud.DevinCloudSession = {
    sessionId: "devin-abc123",
    status: "exit",
    statusDetail: "finished",
    pullRequests: [{ url: "https://github.com/example/repo/pull/1", state: "open" }],
    apiVersion: "v3",
  };

  it("blocks a diff touching a declared contract without a System Change", () => {
    const root = makeDeclaredRepo();
    const verdict = gateDevinCloudProposal({
      repositoryRoot: root,
      session,
      diff: "diff --git a/packages/contracts/src/index.ts b/packages/contracts/src/index.ts\n+++ b/packages/contracts/src/index.ts\n",
    });
    expect(verdict.decision).toBe("blocked");
    expect(verdict.preflight?.gate).toBe("blocked");
    expect(() => acceptDevinCloudProposal({ verdict, approved: true })).toThrow(
      DevinCloudProposalBlockedError,
    );
  });

  it("clear preflight still waits for explicit human approval", () => {
    const root = makeDeclaredRepo();
    const verdict = gateDevinCloudProposal({
      repositoryRoot: root,
      session,
      diff: "diff --git a/src/index.ts b/src/index.ts\n+++ b/src/index.ts\n",
    });
    expect(verdict.decision).toBe("awaiting-human-approval");
    expect(() => acceptDevinCloudProposal({ verdict, approved: false })).toThrow(
      DevinCloudProposalNotApprovedError,
    );
    expect(acceptDevinCloudProposal({ verdict, approved: true }).accepted).toBe(true);
  });

  it("blocks a pull-request link with no diff evidence, and a diff carrying a secret", () => {
    const root = makeDeclaredRepo();
    const noEvidence = gateDevinCloudProposal({ repositoryRoot: root, session });
    expect(noEvidence.decision).toBe("blocked");
    expect(noEvidence.reasons.join(" ")).toContain("not evidence");

    const withSecret = gateDevinCloudProposal({
      repositoryRoot: root,
      session,
      diff: 'diff --git a/src/config.ts b/src/config.ts\n+++ b/src/config.ts\n+const api_key = "sk-live-1234567890";\n',
    });
    expect(withSecret.decision).toBe("blocked");
    expect(withSecret.reasons.join(" ")).toContain("clear-text");
    expect(withSecret.reasons.join(" ")).not.toContain("sk-live-1234567890");
  });

  it("uses structured-output changed paths when no diff was fetched", () => {
    const root = makeDeclaredRepo();
    const verdict = gateDevinCloudProposal({
      repositoryRoot: root,
      session: {
        ...session,
        structuredOutput: { summary: "done", changed_paths: ["packages/contracts/src/index.ts"] },
      },
    });
    expect(verdict.decision).toBe("blocked");
    expect(verdict.changedPaths).toEqual(["packages/contracts/src/index.ts"]);
  });
});
