import { describe, expect, it } from "@effect/vitest";
import { installedExtension } from "@t3tools/contracts/extension";
import {
  installExtensionForTest,
  resetInstalledExtensionForTest,
} from "../../../contracts/src/testing/extension.ts";
import * as Effect from "effect/Effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import { extensionContracts } from "../../../extension-api/fixtures/example/contracts.ts";
import { withLateExtensionRpcs } from "./lateExtensionClient.ts";

describe.runIf(installedExtension() === null)("withLateExtensionRpcs", () => {
  it.effect(
    "leaves built-in methods alone and serves late extension RPCs from a second client",
    () =>
      Effect.gen(function* () {
        const builtIn = { "server.getConfig": () => Effect.succeed("config") };
        const groups: Array<RpcGroup.RpcGroup<never>> = [];
        const client = withLateExtensionRpcs(builtIn, (group) => {
          groups.push(group);
          return Effect.succeed({
            "ext.example.ping": (payload: unknown) => Effect.succeed({ echoed: payload }),
          });
        });
        const methods = client as unknown as Record<string, unknown>;
        expect(methods["ext.example.ping"]).toBeUndefined();

        installExtensionForTest(
          extensionContracts as unknown as Parameters<typeof installExtensionForTest>[0],
        );
        try {
          expect(yield* builtIn["server.getConfig"]()).toBe("config");
          const ping = () =>
            methods["ext.example.ping"] as (payload: unknown) => Effect.Effect<unknown>;
          expect(yield* ping()({ name: "Ada" })).toEqual({ echoed: { name: "Ada" } });
          expect(yield* ping()({ name: "Lin" })).toEqual({ echoed: { name: "Lin" } });
          // One extension client per socket, holding exactly the extension's RPCs.
          expect(groups).toHaveLength(1);
          expect([...groups[0]!.requests.keys()].toSorted()).toEqual([
            "ext.example.ping",
            "ext.example.rename",
          ]);
          expect(methods["ext.other.ping"]).toBeUndefined();
        } finally {
          resetInstalledExtensionForTest();
        }
      }),
  );
});
