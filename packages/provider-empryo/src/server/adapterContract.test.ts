import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EmpryoSettings } from "../settings.ts";
import { makeEmpryoAdapter } from "./adapter.ts";
import { EMPRYO_DRIVER_KIND } from "./constants.ts";

const SETTINGS = Schema.decodeSync(EmpryoSettings)({ enabled: true });

AdapterContract.suite(
  "EmpryoAdapter",
  makeAcpContractDriver({
    driver: EMPRYO_DRIVER_KIND,
    defaultModel: "default",
    runtimeDefaults: {
      configOptions: [
        {
          id: "approvals",
          name: "Approvals",
          type: "select",
          currentValue: "review",
          options: ["ask", "review", "full"].map((value) => ({ value, name: value })),
        },
      ],
    },
    makeAdapter: Effect.fn("makeEmpryoContractAdapter")(function* ({ attach }) {
      return yield* makeEmpryoAdapter({
        instanceId: ProviderInstanceId.make("empryo-contract"),
        settings: SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        defaultModel: () => Effect.undefined,
        makeRuntime: (input) => Effect.succeed(attach(input)),
      });
    }),
  }),
);
