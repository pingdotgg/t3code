import * as NodeURL from "node:url";
import { providerShareConfig } from "@t3tools/plugin-api/sharing";

export const fixtureProducerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...providerShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
