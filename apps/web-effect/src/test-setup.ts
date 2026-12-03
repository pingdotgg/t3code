// Node's navigator reports the host OS; tests press macOS shortcuts (Meta as Mod) on every host.
Object.defineProperty(globalThis.navigator, "platform", { value: "MacIntel", configurable: true });
