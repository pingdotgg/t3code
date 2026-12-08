import { installTunnelTransport } from "@t3tools/spacetime-tunnel/client";
import { loadableAssetUrl, makeStubTunnelFiles } from "@t3tools/spacetime-tunnel/files";
import { readTunnelAccess } from "@t3tools/spacetime-tunnel/protocol";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const STORAGE_KEY = "t3code:spacetime-tunnels:v1";

const SavedTunnels = Schema.Record(
  Schema.String,
  Schema.Struct({ server: Schema.String, token: Schema.String }),
);

const readSaved = () => getLocalStorageItem(STORAGE_KEY, SavedTunnels) ?? {};

const install = () => installTunnelTransport((database) => readSaved()[database]);

/** Experimental: routes saved Spacetime tunnel origins through their tunnel databases. */
export function startSpacetimeTunnels() {
  if (Object.keys(readSaved()).length > 0) install();
}

/** Saves the SpacetimeDB access in a `t3 pair --spacetime` link, so its tunnel origin connects. */
export function rememberSpacetimeTunnelLink(input: string) {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return;
  }
  const tunnel = readTunnelAccess(url);
  if (tunnel === undefined) return;
  setLocalStorageItem(
    STORAGE_KEY,
    { ...readSaved(), [tunnel.database]: { server: tunnel.server, token: tunnel.token } },
    SavedTunnels,
  );
  install();
}

/** Images, videos and downloads from a tunnel origin, which the browser cannot load itself. */
export const spacetimeTunnelAssetUrl = loadableAssetUrl(makeStubTunnelFiles());
