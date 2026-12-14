import { defineSourceControlPlugin } from "@t3tools/source-control-core/server/plugin";

import { definition } from "../shared/definition.ts";

export const plugin = defineSourceControlPlugin({
  apiVersion: 1,
  definition,
  loadDriver: () => import("./driver.ts").then((module) => module.driver),
});
