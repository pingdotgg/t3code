/**
 * The built tunnel module (`vp run module:build`). Only a host that creates its own tunnel
 * database reads it; once the relay creates them, hosts never need it.
 */
export const moduleBundleUrl = new URL("../module/dist/bundle.js", import.meta.url);
