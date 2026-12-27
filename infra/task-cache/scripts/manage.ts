import * as Cloudflare from "@alchemy.run/cloudflare";
import * as KV from "@distilled.cloud/cloudflare/kv";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthProvidersLive } from "alchemy/Auth/AuthProvider";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type CredentialRole, credentialKey, isCredentialName } from "../src/developerAuth.ts";

class ManagementError extends Schema.TaggedError<ManagementError>()("ManagementError", {
  message: Schema.String,
}) {}

const decodeEndpoint = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ endpoint: Schema.String })),
);
const encodeCredential = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ endpoint: Schema.String, name: Schema.String, token: Schema.String }),
  ),
);

// Owned by the prod stack (src/resources.ts); administered with the operator's Alchemy profile.
const namespaceTitle = "t3-task-cache-credentials";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const credentials = Effect.gen(function* () {
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const namespace = yield* KV.listNamespaces.items({ accountId, perPage: 100 }).pipe(
    Stream.filter((item) => item.title === namespaceTitle),
    Stream.runHead,
  );
  if (namespace._tag === "None")
    return yield* new ManagementError({
      message: `KV namespace ${namespaceTitle} not found. Deploy infra/task-cache first.`,
    });
  return { accountId, namespaceId: namespace.value.id };
});

const validName = (name: string) =>
  isCredentialName(name)
    ? Effect.succeed(name)
    : Effect.fail(new ManagementError({ message: "Names are 1-64 of [a-z0-9-]." }));

const add = Effect.fn("TaskCache.addCredential")(function* (role: CredentialRole, name: string) {
  yield* validName(name);
  const fs = yield* FileSystem.FileSystem;
  const { endpoint } = yield* decodeEndpoint(
    yield* fs.readFileString(`${import.meta.dirname}/../../../.task-cache.json`),
  );
  const token = hex(yield* (yield* SecureRandom.SecureRandom).randomBytes(32));
  const digest = hex(
    yield* (yield* Digest.Digest).digest(Digest.sha256, new TextEncoder().encode(token)),
  );
  yield* KV.putNamespaceValue({
    ...(yield* credentials),
    keyName: credentialKey(role, name),
    value: digest,
  });
  // The token exists only in this output; the store keeps its digest.
  yield* Console.log(yield* encodeCredential({ endpoint, name, token }));
  yield* Console.error(
    `${role} ${name} is active within a minute. Send the JSON above through a private channel; it is not saved anywhere.`,
  );
});

const revoke = Effect.fn("TaskCache.revokeCredential")(function* (
  role: CredentialRole,
  name: string,
) {
  yield* validName(name);
  yield* KV.deleteNamespaceValue({ ...(yield* credentials), keyName: credentialKey(role, name) });
  yield* Console.error(`Revoked ${role} ${name}; edge caches drop it within a minute.`);
});

const list = Effect.gen(function* () {
  const names = yield* KV.listNamespaceKeys.items(yield* credentials).pipe(Stream.runCollect);
  for (const { name } of names) yield* Console.log(name);
});

const name = Argument.String("name").pipe(Argument.withDescription("Lowercase credential name"));

const command = Command.make("task-cache").pipe(
  Command.withSubcommands([
    Command.make("add-writer", { name }, ({ name }) => add("writer", name)),
    Command.make("add-reader", { name }, ({ name }) => add("reader", name)),
    Command.make("revoke-writer", { name }, ({ name }) => revoke("writer", name)),
    Command.make("revoke-reader", { name }, ({ name }) => revoke("reader", name)),
    Command.make("list", {}, () => list),
  ]),
);

Command.run(command, { version: "2.0.0" }).pipe(
  Effect.provide(
    Cloudflare.CloudflareApiLive().pipe(
      Layer.provideMerge(AuthProvidersLive),
      Layer.provideMerge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
      ),
    ),
  ),
  NodeRuntime.runMain,
);
