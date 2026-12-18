import * as NodeURL from "node:url";

import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";

export const threadContextProducerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
