import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Story from "effect/ui/testing/Story";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CloudEnvironmentSelectRows,
  CloudEnvironmentSelectRowsMessage,
} from "./CloudEnvironmentSelectRows.ts";
import { Toast } from "../../ui/index.ts";
import { ConnectRelayEnvironment } from "./cloudConnectionCommands.ts";

const environmentId = EnvironmentId.make("env-office");
const discovery = {
  machines: [
    {
      environmentId,
      label: "Office Mac",
      availability: "online" as const,
      offlineReason: null,
      compatibilityError: null,
      error: null,
      machine: "laptop" as const,
      providerKind: "relay",
    },
  ],
  listed: true,
  refreshing: false,
  offline: false,
  error: null,
};

describe("CloudEnvironmentSelectRows", () => {
  it.effect("leaves adding listed machines to the connection runtime, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CloudEnvironmentSelectRows, {});
      s.send(CloudEnvironmentSelectRowsMessage.ReceivedDiscovery({ discovery }));
      assert.deepStrictEqual(s.pending, []);
      assert.deepStrictEqual(s.model.selected, []);
    }),
  );

  it.effect("adds a machine the user ticks", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CloudEnvironmentSelectRows, {});
      s.send(CloudEnvironmentSelectRowsMessage.ReceivedDiscovery({ discovery }))
        .send(
          CloudEnvironmentSelectRowsMessage.ToggledMachine({
            environmentId,
            label: "Office Mac",
            checked: true,
          }),
        )
        .expectExact(ConnectRelayEnvironment);
      s.resolve(ConnectRelayEnvironment, { error: null, traceId: null }).sent(
        Toast.Owner,
        Toast.add({
          id: `cloud-connect:${environmentId}`,
          variant: "success",
          title: "Environment added",
          description: "Connecting to Office Mac through T3 Connect.",
        }),
      );
      assert.deepStrictEqual(s.model.selected, [environmentId]);
    }),
  );
});
