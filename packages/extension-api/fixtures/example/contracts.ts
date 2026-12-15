/**
 * A test-only extension that proves the slot end to end; it is never shipped. Build with
 * `TRUCODE_EXTENSION_DIR=packages/extension-api/fixtures/example` to include it.
 */
import { defineExtensionContracts, ExtensionError } from "@t3tools/extension-api";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

export const ExamplePing = Rpc.make("ext.example.ping", {
  payload: Schema.Struct({ name: Schema.String }),
  success: Schema.Struct({ greeting: Schema.String, environmentId: Schema.String }),
  error: ExtensionError,
});

export const ExampleRename = Rpc.make("ext.example.rename", {
  payload: Schema.Struct({ name: Schema.String }),
  success: Schema.Struct({ name: Schema.String }),
  error: ExtensionError,
});

export const extensionContracts = defineExtensionContracts({
  id: "example",
  rpcs: RpcGroup.make(ExamplePing, ExampleRename),
  access: { "ext.example.ping": "read", "ext.example.rename": "write" },
});
