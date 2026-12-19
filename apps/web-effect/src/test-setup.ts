import { preloadThreadFindText } from "./queries/LoadThreadFindText.ts";

// Node's navigator reports the host OS; tests press macOS shortcuts (Meta as Mod) on every host.
Object.defineProperty(globalThis.navigator, "platform", { value: "MacIntel", configurable: true });

// Story tests stub the query that loads find's text, so the module is loaded before they run.
await preloadThreadFindText();
