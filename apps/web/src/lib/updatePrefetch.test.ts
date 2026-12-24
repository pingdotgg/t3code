import { expect, it } from "vite-plus/test";

import { startupFiles } from "./updatePrefetch";

it("lists what a chat page loads at start, without lazy chunks", () => {
  const manifest = {
    "index.html": { file: "assets/index.js", imports: ["_shared.js"] },
    "src/main.tsx": { file: "assets/main.js", css: ["assets/main.css"], imports: ["_shared.js"] },
    "src/routes/_chat.tsx?tsr-split=component": { file: "assets/chat.js" },
    "_shared.js": { file: "assets/shared.js", imports: ["src/main.tsx"] },
    "src/routes/settings.tsx": { file: "assets/settings.js" },
    "src/i18n/translations/de.json": { file: "assets/de.js" },
  };
  const names = ["chat.js", "index.js", "main.css", "main.js", "shared.js"];
  const paths = names.map((name) => `assets/${name}`);
  expect([...startupFiles(manifest, "en")].toSorted()).toEqual(paths);
  expect([...startupFiles(manifest, "de")].toSorted()).toEqual(
    [...paths, "assets/de.js"].toSorted(),
  );
});
