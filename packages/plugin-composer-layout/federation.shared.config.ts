import * as NodeURL from "node:url";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";

export const composerProducerShares = Object.fromEntries(
  uiClientShareKeys.flatMap((key) => {
    const config = { ...uiShareConfig(key), shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);
