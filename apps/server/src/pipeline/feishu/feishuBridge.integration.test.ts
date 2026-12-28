import { it, expect } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { startFeishuRelay, type FeishuTransport } from "@t3tools/feishu-relay/relay";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import { formatReferenceToken } from "@t3tools/shared/pipelineReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import { layerKnowledgeTest } from "../knowledge.testkit.ts";
import { buildReferencedObjectsContext } from "../references/context.ts";
import * as Registry from "../references/registry.ts";
import * as FeishuBridge from "./bridge.ts";
import * as Sandbox from "./sandbox.ts";

const token = "local-integration-relay-token";
const projectId = ProjectId.make("product-project");
const reference = {
  provider: SecretProviderId.make("bws"),
  reference: "bws://PIPELINE_RELAY_TOKEN",
};
const layer = FeishuBridge.layer.pipe(
  Layer.provideMerge(Sandbox.layer),
  Layer.provideMerge(Projects.layer),
  Layer.provideMerge(layerKnowledgeTest),
  Layer.provide(
    Layer.succeed(SecretResolver, {
      read: (references) =>
        Effect.succeed(
          references.map((input) => (input.reference === reference.reference ? token : undefined)),
        ),
      invalidate: () => Effect.void,
      label: () => Effect.succeed("BWS fixture"),
    }),
  ),
);
const inbound = (id: string, question: string) => ({
  sender: { sender_type: "user", sender_id: { open_id: "ou_member" } },
  message: {
    message_id: id,
    chat_id: "oc_product",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "@_user_1 " + question }),
    mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
  },
});

it.live(
  "drains the relay into the read-only sandbox, handles live Topics, and pushes owner alerts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const projects = yield* Projects.ProjectStoreV2;
      const bridge = yield* FeishuBridge.FeishuBridge;
      const registry = yield* Registry.ReferenceRegistry;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "feishu-bridge-test-" });
      const service = path.join(root, "service");
      const client = path.join(root, "client");
      yield* fs.makeDirectory(service);
      yield* fs.makeDirectory(client);
      const code = "export const billingMode = 'checkout-v2';\n";
      yield* fs.writeFileString(path.join(client, "billing.ts"), code);
      yield* fs.writeFileString(path.join(client, ".env"), "billing appears only in VAULT_CANARY");
      yield* fs.writeFileString(
        path.join(root, "outside.ts"),
        "billing appears only in OUTSIDE_CANARY",
      );
      yield* fs.symlink(path.join(root, "outside.ts"), path.join(client, "billing-alias.ts"));
      const when = "2026-12-28T00:00:00.000Z";
      yield* projects.apply({
        aggregateKind: "project",
        aggregateId: projectId,
        sequence: 1,
        eventId: EventId.make("feishu-project"),
        type: "project.created",
        occurredAt: when,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          workspaceRoot: service,
          title: "Product",
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [{ path: client, name: "client" }],
          createdAt: when,
          updatedAt: when,
        },
      });
      yield* sql`
      INSERT INTO pipeline_crystals (id, name, origin, stage, type, checklist, created_at, updated_at, formal_at)
      VALUES
        ('billing-rule', 'Billing checkout', 'seed', 'formal', 'concept',
          '{"definition":{"value":"Billing checkout uses the payment ledger","sources":[]}}', ${when}, ${when}, ${when}),
        ('candidate-rule', 'Billing candidate', 'seed', 'candidate', 'concept',
          '{"definition":{"value":"Billing appears only in CANDIDATE_CANARY","sources":[]}}', ${when}, ${when}, NULL)
    `;

      const offline = Promise.withResolvers<Parameters<FeishuTransport["reply"]>[0]>();
      const online = Promise.withResolvers<Parameters<FeishuTransport["reply"]>[0]>();
      const replies: Array<Parameters<FeishuTransport["reply"]>[0]> = [];
      const alerts: Array<Parameters<FeishuTransport["notify"]>[0]> = [];
      const relay = yield* Effect.acquireDisposable(
        Effect.promise(() =>
          startFeishuRelay({
            host: "127.0.0.1",
            port: 0,
            databasePath: path.join(root, "relay.sqlite"),
            token,
            botOpenId: "ou_bot",
            ownerUnionId: "on_owner",
            transport: {
              reply: (reply) => {
                replies.push(reply);
                if (!reply.text.startsWith("已收到")) {
                  (reply.messageId === "om_offline" ? offline : online).resolve(reply);
                }
                return Promise.resolve();
              },
              notify: (notification) => {
                alerts.push(notification);
                return Promise.resolve();
              },
            },
          }),
        ),
      );

      yield* Effect.promise(() =>
        relay.receive(inbound("om_offline", "Where is billing configured?")),
      );
      expect(replies).toEqual([
        expect.objectContaining({
          messageId: "om_offline",
          text: expect.stringContaining("已收到并记入队列"),
          replyInThread: true,
        }),
      ]);
      yield* bridge.setConfig({
        relayUrl: relay.url,
        relayToken: reference,
        projectId,
        autoReadOnlyReply: true,
        replyInThread: true,
        notifyOnNeedsYou: true,
      });
      expect((yield* bridge.testConnection()).state).toBe("connected");
      const drained = yield* Effect.promise(() => offline.promise);
      expect(drained.replyInThread).toBe(true);
      expect(drained.text).toContain("checkout-v2");
      expect(drained.text).toContain("结晶「Billing checkout」");
      expect(drained.text).not.toContain("pipeline://crystal/");
      expect(drained.text).toContain("Billing checkout uses the payment ledger");
      expect(drained.text).not.toMatch(/(?:VAULT|OUTSIDE|CANDIDATE)_CANARY/);
      const [ticket] = yield* bridge.tickets();
      expect(ticket).toMatchObject({
        text: "Where is billing configured?",
        status: "answered",
        projectId,
      });
      const uri = "pipeline://feishu/" + ticket?.id;
      expect(yield* registry.resolve(uri, true, {})).toMatchObject({ uri, exists: true });
      const context = yield* buildReferencedObjectsContext({
        currentMessageText: formatReferenceToken("Feishu intake", uri),
        priorMessages: [],
        scope: {},
      });
      expect(context).toContain("<referenced_objects>");
      expect(context).toContain(uri);
      expect((yield* registry.graph(uri, 1, {})).nodes).toEqual([
        expect.objectContaining({ uri, exists: true, kind: "feishu" }),
      ]);
      const [savedConfig] = yield* sql`SELECT * FROM pipeline_feishu_config`;
      expect(savedConfig?.relay_token_reference).toBe(reference.reference);
      expect(JSON.stringify(savedConfig)).not.toContain(token);

      expect(yield* registry.search({ q: "@飞书:billing" }, {})).toEqual([
        expect.objectContaining({ uri, kind: "feishu" }),
      ]);

      yield* Effect.promise(() =>
        relay.receive(inbound("om_online", "What billing mode is active?")),
      );
      const realtime = yield* Effect.promise(() => online.promise);
      expect(realtime.replyInThread).toBe(true);
      expect(replies.filter((reply) => reply.messageId === "om_online")).toEqual([realtime]);

      yield* bridge.notifyOwner({
        text: "Needs You",
        dedupeKey: "needs-you-fixture",
        kind: "needs-you",
      });
      expect(alerts).toEqual([
        expect.objectContaining({
          receiveType: "union_id",
          receiveId: "on_owner",
          text: "Needs You",
        }),
      ]);
      expect(yield* fs.readFileString(path.join(client, "billing.ts"))).toBe(code);
    }).pipe(Effect.provide(layer)),
);
