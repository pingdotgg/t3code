import * as NodeURL from "node:url";
import react from "react/package.json" with { type: "json" };
import effect from "effect/package.json" with { type: "json" };

// Rslib can resolve a shared specifier before federation sees the import.
export const prLensProducerShares = Object.fromEntries(
  ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "effect/Schema"].flatMap((key) => {
    const config = {
      shareKey: key,
      import: false as const,
      singleton: true,
      strictVersion: true,
      requiredVersion: key === "effect/Schema" ? effect.version : react.version,
    };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);
