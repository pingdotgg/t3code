import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { ContextAgentSettings } from "../settings.ts";
import { makeContextAgentAcpAdapterFlavor } from "./adapter.ts";
import { buildInitialContextAgentSnapshot } from "./status.ts";

const settings = Schema.decodeSync(ContextAgentSettings)({ enabled: true });

describe("context-agent compaction", () => {
  it.effect("offers T3's own compaction, which sends the bridge's /compact", () =>
    Effect.gen(function* () {
      const flavor = makeContextAgentAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("contextAgent"),
        settings,
        environment: {},
        selfInvocation: { command: "t3", entrypoint: undefined },
        engineCatalog: () => Effect.succeed(new Map()),
        httpClient: HttpClient.make(() => Effect.die("this test asks the app nothing")),
      });
      const provider = yield* buildInitialContextAgentSnapshot(settings);
      // T3 offers `/compact` only for a provider whose commands name it, and then compacts by
      // sending it: a list without the flavor's setting would offer a compaction that fails.
      assert.isTrue(provider.slashCommands.some((command) => command.name === "compact"));
      assert.isTrue(flavor.compactViaAdvertisedCommand);
    }),
  );
});
