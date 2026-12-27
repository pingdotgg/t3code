import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { CHECKLIST_SPECS } from "@t3tools/shared/crystalChecklist";
import { formatReferenceToken, formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Crystals from "./crystal/service.ts";
import * as KnowledgeHttp from "./http.ts";
import { layerKnowledgeTest } from "./knowledge.testkit.ts";
import * as Links from "./references/links.ts";
import * as Registry from "./references/registry.ts";
import * as Scratch from "./references/scratch.ts";

class TestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.pipelineKnowledge,
) {}
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const authLayer = Auth.layer.pipe(
  Layer.provide([
    ManagedPolicy.layerTest(),
    ServerSecretStore.layer,
    ServerEnvironment.layerIdentity,
  ]),
);

it.effect(
  "only an authenticated operating user can formalize a complete, conflict-free crystal",
  () =>
    Effect.gen(function* () {
      const auth = yield* Auth.EnvironmentAuth;
      const crystals = yield* Crystals.CrystalService;
      const links = yield* Links.ReferenceLinks;
      const sql = yield* SqlClient.SqlClient;
      const [readOnly, operator, mcp] = yield* Effect.all([
        auth.issueSession({ scopes: [AuthOrchestrationReadScope] }),
        auth.issueSession({ scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] }),
        auth.issueSession({
          subject: "mcp-client",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        }),
      ]);
      const layerRoutes = HttpApiBuilder.layer(TestApi).pipe(
        Layer.provide(KnowledgeHttp.layer),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide([
          Layer.succeed(Auth.EnvironmentAuth, auth),
          Layer.succeed(Crystals.CrystalService, crystals),
          Layer.succeed(Links.ReferenceLinks, links),
          Layer.succeed(Registry.ReferenceRegistry, yield* Registry.ReferenceRegistry),
          Layer.succeed(Scratch.ScratchReferences, yield* Scratch.ScratchReferences),
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.succeed(Clock.Clock, yield* Clock.Clock),
          HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak)),
        ]),
        Layer.provide([NodeServices.layer, NodeCrypto.layer]),
      );
      const router = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );

      const candidate = yield* crystals.createSeed("Project Quartz");
      yield* crystals.act({ action: "setType", id: candidate.id, type: "concept" });
      const uri = formatReferenceUri("crystal", candidate.id);
      const target = "pipeline://bws/BILLING_KEY";
      yield* links.addManual({ fromUri: uri, toUri: target, label: "manual" });
      const route = `/api/pipeline/crystal/${candidate.id}/confirm`;
      const post = (path: string, body: unknown, token?: string) =>
        router.handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: encodeJson(body),
          }),
        );
      const checklist = Object.fromEntries(
        CHECKLIST_SPECS.concept.map((key) => [
          key,
          {
            value: key === "definition" ? formatReferenceToken("Billing", target) : key,
            sources: ["turn:record"],
          },
        ]),
      );

      const result = yield* Effect.promise(async () => {
        expect((await post(route, { checklist })).status).toBe(401);
        expect((await post(route, { checklist }, readOnly.token)).status).toBe(403);
        expect((await post(route, { checklist }, mcp.token)).status).toBe(401);
        const incomplete = await post(route, {}, operator.token);
        expect(incomplete.status).toBe(409);
        expect(await incomplete.json()).toMatchObject({
          code: "not_ready",
          validation: { ready: false },
        });
        const conflicted = await post(
          route,
          {
            checklist: {
              ...checklist,
              source: { value: "conflict", sources: ["turn:record"], conflict: true },
            },
          },
          operator.token,
        );
        expect(conflicted.status).toBe(409);
        expect(await conflicted.json()).toMatchObject({
          code: "not_ready",
          validation: { conflicted: ["source"] },
        });
        expect(
          (
            await post(
              "/api/pipeline/crystal/actions",
              { action: "confirm", id: candidate.id },
              operator.token,
            )
          ).status,
        ).toBe(400);
        const result = await post(route, { name: "Quartz", checklist }, operator.token);
        expect(result.status).toBe(200);
        expect(result.headers.get("cache-control")).toBe("no-store");
        return await result.json();
      });
      expect(result).toMatchObject({
        id: candidate.id,
        stage: "formal",
        slot: null,
        name: "Quartz",
      });
      expect((yield* crystals.overview()).slots).toHaveLength(0);
      expect(yield* links.outlinks(uri)).toMatchObject([
        { toUri: target, source: "body", label: "Billing" },
        { toUri: target, source: "manual", label: "manual" },
      ]);
      yield* crystals.act({
        action: "saveChecklist",
        id: candidate.id,
        checklist: {
          ...checklist,
          definition: { value: "new definition", sources: ["turn:record"] },
        },
      });
      expect(yield* links.outlinks(uri)).toMatchObject([{ toUri: target, source: "manual" }]);
    }).pipe(Effect.provide(authLayer.pipe(Layer.provideMerge(layerKnowledgeTest)))),
);
