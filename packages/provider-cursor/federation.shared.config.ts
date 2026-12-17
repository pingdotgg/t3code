import * as NodeURL from "node:url";

import { providerShareConfig } from "@t3tools/plugin-api/sharing";

export const grokProducerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...providerShareConfig(key), shareKey: key, import: false as const };
      // Helpers also reach host service modules through relative imports.
      return [
        [key, config] as const,
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config] as const,
      ];
    }),
  );
