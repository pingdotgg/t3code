// oxlint-disable effecttsgo/node-builtin-import -- this fixture exercises the SDK's real HTTP serialization.
import * as NodeHttp from "node:http";
import { ProvisionOperation, provisionSandboxId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";

import {
  createNamespaceAllocationClient,
  makeNamespaceAllocationPorts,
  namespaceMacImage,
  resolveNamespaceIdentity,
} from "./namespaceAllocation.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeProvisionOperation = Schema.decodeUnknownSync(ProvisionOperation);
const workloadRequest = {
  requestId: "7314a443-30af-4c88-bc3a-9b70940eb563",
  provider: "namespace",
  tenantId: "tenant-test",
  providerInstanceId: "codex",
  sourceRevision: null,
  preparationHash: "a".repeat(64),
  size: "m",
  image: namespaceMacImage,
  region: "iad",
  idleTimeoutMinutes: 30,
};
const makeOperation = (request: object) =>
  decodeProvisionOperation({
    request,
    requestHash: "b".repeat(64),
    revision: 1,
    createdAt: "2026-09-14T00:00:00.000Z",
    updatedAt: "2026-09-14T00:00:00.000Z",
    state: { kind: "create_issued" },
  });
const operation = makeOperation({ ...workloadRequest, creator: "user-test" });
// A federated workload credential has a tenant but no actor, so its request has no creator.
const workloadOperation = makeOperation(workloadRequest);

const jwt = (claims: object) =>
  `nsct_e30.${Buffer.from(encodeJson(claims)).toString("base64url")}.signature`;

function devbox(id = "box-1") {
  return {
    id,
    name: `t3-${operation.request.requestId}`,
    creator: "user-test",
    site: "iad",
    repository: "",
    imageRef: "",
    accessMode: "USER_PRIVATE",
    workspaceDir: "/Users/runner/workspaces",
    instanceShape: {
      os: "macos",
      machineArch: "arm64",
      virtualCpu: 6,
      memoryMegabytes: 14336,
      selectors: [
        { name: "macos.version", value: "26.x" },
        { name: "macos.purpose", value: "githubrunner" },
        { name: "image.with", value: "xcode-latest" },
      ],
    },
  };
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function makeFixture(respond: (method: string, body: string) => unknown) {
  const requests: Array<{ method: string; body: string }> = [];
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    request.once("end", () => {
      const method = request.url?.split("/").pop() ?? "";
      requests.push({ method, body });
      response.setHeader("content-type", "application/json");
      response.end(encodeJson(respond(method, body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const client = await createNamespaceAllocationClient({
    token: "fixture-token",
    baseUrl: `http://127.0.0.1:${address.port}`,
  });
  return { client, requests };
}

const fixture = Effect.fn("namespaceAllocation.test.fixture")(
  (respond: Parameters<typeof makeFixture>[0]) => Effect.promise(() => makeFixture(respond)),
);

describe("Namespace identity", () => {
  it.effect("owns by actor for a user login and by tenant alone for a federated credential", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.promise(() =>
          resolveNamespaceIdentity(jwt({ actor_id: "user-test", tenant_id: "tenant-test" })),
        ),
      ).toEqual({ creator: "user-test", tenantId: "tenant-test" });
      expect(
        yield* Effect.promise(() => resolveNamespaceIdentity(jwt({ tenant_id: "tenant-test" }))),
      ).toEqual({ tenantId: "tenant-test" });
      // Every credential must still name its tenant.
      const refused = yield* Effect.exit(
        Effect.promise(() => resolveNamespaceIdentity(jwt({ actor_id: "user-test" }))),
      );
      expect(refused._tag).toBe("Failure");
    }),
  );
});

describe("Namespace durable allocation through the SDK", () => {
  it.effect("refuses a changed account before creating or discovering resources", () =>
    Effect.gen(function* () {
      const server = yield* fixture(() => ({ devboxes: [devbox()] }));
      let creates = 0;
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "another-tenant" },
        client: server.client,
        execute: async () => {
          creates += 1;
        },
      });
      expect((yield* Effect.flip(ports.create(operation))).message).toContain("account");
      expect((yield* Effect.flip(ports.recoverCreate(operation))).message).toContain("account");
      expect(creates).toBe(0);
      expect(server.requests).toEqual([]);
    }),
  );
  it.effect(
    "creates the stable named Mac without copying credentials or checking out a mutable branch",
    () =>
      Effect.gen(function* () {
        const server = yield* fixture((method) =>
          method === "List"
            ? { devboxes: [devbox()] }
            : { devbox: devbox(), instanceId: "instance-1" },
        );
        const commands: ReadonlyArray<string>[] = [];
        const ports = makeNamespaceAllocationPorts({
          identity: { creator: "user-test", tenantId: "tenant-test" },
          client: server.client,
          execute: async (args) => {
            commands.push(args);
          },
        });
        expect(yield* ports.create(operation)).toEqual({
          provider: "namespace",
          devboxId: "box-1",
          devboxName: `t3-${operation.request.requestId}`,
          instanceId: "instance-1",
          region: "iad",
          workspaceDir: "/Users/runner/workspaces",
        });
        expect(commands).toEqual([
          [
            "create",
            "--name",
            "t3-7314a443-30af-4c88-bc3a-9b70940eb563",
            "--activate",
            "--platform",
            "macos/arm64",
            "--size",
            "m",
            "--image",
            "tahoe-slim",
            "--site",
            "iad",
            "--auto_stop_idle_timeout",
            "30m",
            "--no_checkout",
            "--access_mode",
            "private",
          ],
        ]);
        expect(server.requests.map(({ method }) => method)).toEqual(["List", "Fetch"]);
        expect(decodeJson(server.requests[1]?.body ?? "null")).toMatchObject({
          id: "box-1",
          returnActivatedInstance: true,
        });
      }),
  );

  it.effect("adopts a claimed spare by waking its Devbox instead of creating one", () =>
    Effect.gen(function* () {
      const spare = { ...devbox("spare-box"), name: "t3-spare-build" };
      // A Devbox under the chat's own id is not its machine once it claimed a spare.
      const server = yield* fixture((method) =>
        method === "List"
          ? { devboxes: [devbox(), spare] }
          : { devbox: spare, instanceId: "woken-instance" },
      );
      const commands: ReadonlyArray<string>[] = [];
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute: async (args) => {
          commands.push(args);
        },
      });
      const claimed = makeOperation({
        ...workloadRequest,
        creator: "user-test",
        devboxName: "t3-spare-build",
      });
      const resource = {
        provider: "namespace",
        devboxId: "spare-box",
        devboxName: "t3-spare-build",
        instanceId: "woken-instance",
        region: "iad",
        workspaceDir: "/Users/runner/workspaces",
      };
      expect([yield* ports.create(claimed), yield* ports.recoverCreate(claimed)]).toEqual([
        resource,
        [resource],
      ]);
      expect(commands).toEqual([
        ["exec", "t3-spare-build", "--", "true"],
        ["exec", "t3-spare-build", "--", "true"],
      ]);
    }),
  );

  it.effect("recovers a lost CLI response without another create", () =>
    Effect.gen(function* () {
      const server = yield* fixture((method) =>
        method === "List"
          ? { devboxes: [devbox()] }
          : { devbox: devbox(), instanceId: "instance-1" },
      );
      let creates = 0;
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute: async () => {
          creates += 1;
          throw new Error("lost CLI response");
        },
      });
      expect((yield* Effect.flip(ports.create(operation))).message).toContain("uncertain");
      const recovered = yield* ports.recoverCreate(operation);
      expect(recovered.map(provisionSandboxId)).toEqual(["box-1"]);
      expect(creates).toBe(1);
    }),
  );

  it.effect(
    "reads every page and returns every matching candidate so ambiguity remains visible",
    () =>
      Effect.gen(function* () {
        const server = yield* fixture((method, body) => {
          if (method === "Fetch")
            return {
              devbox: devbox(body.includes("box-2") ? "box-2" : "box-1"),
              instanceId: "instance",
            };
          if (body.includes("bmV4dA==")) return { devboxes: [devbox("box-2")] };
          return {
            devboxes: [devbox(), { ...devbox("foreign"), creator: "another-user" }],
            paginationCursor: "bmV4dA==",
          };
        });
        let creates = 0;
        const ports = makeNamespaceAllocationPorts({
          identity: { creator: "user-test", tenantId: "tenant-test" },
          client: server.client,
          execute: async () => {
            creates += 1;
          },
        });
        const recovered = yield* ports.recoverCreate(operation);
        expect(recovered).toHaveLength(2);
        expect(server.requests.map(({ method }) => method)).toEqual([
          "List",
          "List",
          "Fetch",
          "Fetch",
        ]);
        expect(creates).toBe(0);
      }),
  );

  it.effect("rejects mismatched owner, image selectors, platform, site and checkout metadata", () =>
    Effect.gen(function* () {
      const server = yield* fixture(() => ({
        devboxes: [
          { ...devbox("owner"), creator: "foreign" },
          { ...devbox("image"), instanceShape: { ...devbox().instanceShape, selectors: [] } },
          { ...devbox("os"), instanceShape: { ...devbox().instanceShape, os: "linux" } },
          { ...devbox("site"), site: "zrh" },
          { ...devbox("repository"), repository: "https://github.com/other/repo" },
        ],
      }));
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute: async () => {
          throw new Error("must not create");
        },
      });
      expect(yield* ports.recoverCreate(operation)).toEqual([]);
      expect(server.requests.map(({ method }) => method)).toEqual(["List"]);
    }),
  );

  it.effect("keeps inactive resources unresolved without activating or recreating them", () =>
    Effect.gen(function* () {
      const server = yield* fixture((method) =>
        method === "List" ? { devboxes: [devbox()] } : { devbox: devbox() },
      );
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute: async () => {
          throw new Error("must not create");
        },
      });
      expect((yield* Effect.flip(ports.recoverCreate(operation))).message).toContain("unresolved");
    }),
  );

  it.effect("never returns partial matches when discovery is truncated", () =>
    Effect.gen(function* () {
      const server = yield* fixture(() => ({ devboxes: [devbox()], paginationCursor: "bmV4dA==" }));
      const ports = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute: async () => {},
        maxRecoveryPages: 1,
      });
      expect((yield* Effect.flip(ports.recoverCreate(operation))).message).toContain("unresolved");
      expect(server.requests.map(({ method }) => method)).toEqual(["List"]);
    }),
  );
  it.effect(
    "creates a workspace-shared Mac for a credential with no actor and adopts it by tenant",
    () =>
      Effect.gen(function* () {
        const shared = { ...devbox(), creator: "", accessMode: "TENANT_WIDE" };
        const server = yield* fixture((method) =>
          method === "List"
            ? { devboxes: [shared, { ...devbox("private"), creator: "" }] }
            : { devbox: shared, instanceId: "instance-1" },
        );
        const commands: ReadonlyArray<string>[] = [];
        const ports = makeNamespaceAllocationPorts({
          identity: { tenantId: "tenant-test" },
          client: server.client,
          execute: async (args) => {
            commands.push(args);
          },
        });
        expect(yield* ports.create(workloadOperation)).toMatchObject({ devboxId: "box-1" });
        expect(commands[0]?.slice(-2)).toEqual(["--access_mode", "shared"]);
        expect(server.requests.map(({ method }) => method)).toEqual(["List", "Fetch"]);
        expect(decodeJson(server.requests[0]?.body ?? "null")).not.toHaveProperty("matchCreator");
      }),
  );

  it.effect("keeps a user login's requests and a federated credential's requests apart", () =>
    Effect.gen(function* () {
      const server = yield* fixture(() => ({ devboxes: [devbox()] }));
      const execute = async () => {
        throw new Error("must not create");
      };
      const workload = makeNamespaceAllocationPorts({
        identity: { tenantId: "tenant-test" },
        client: server.client,
        execute,
      });
      const user = makeNamespaceAllocationPorts({
        identity: { creator: "user-test", tenantId: "tenant-test" },
        client: server.client,
        execute,
      });
      expect((yield* Effect.flip(workload.recoverCreate(operation))).message).toContain("account");
      expect((yield* Effect.flip(user.recoverCreate(workloadOperation))).message).toContain(
        "account",
      );
      expect(server.requests).toEqual([]);
    }),
  );
});
