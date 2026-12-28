import * as NodeURL from "node:url";

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { retain } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

const ZONE = "t3.codes";

export const StatusDeployment = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const suffix = stage === "prod" ? "" : `-${stage.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;
  return {
    databaseName: `t3-status${suffix}`,
    publicDomain: `status${suffix}.${ZONE}`,
    adminDomain: `status-admin${suffix}.${ZONE}`,
  };
});

export const Database = StatusDeployment.pipe(
  Effect.flatMap(({ databaseName }) =>
    Cloudflare.D1.Database("Incidents", {
      name: databaseName,
      migrations: NodeURL.fileURLToPath(new URL("../migrations", import.meta.url)),
    }).pipe(retain()),
  ),
);
