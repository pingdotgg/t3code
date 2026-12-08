import { CLOUDFLARED_RELEASE_ASSETS } from "@t3tools/shared/cloudflaredRelease";

import { SANDBOX_CLOUDFLARED_PATH, SANDBOX_LOCAL_STATE_ROOT } from "./sandboxBlueprint.ts";

/** Build args of the Plana sandbox image's Dockerfile (`infra/plana/sandbox-image`). */
export function planaSandboxImageBuildArgs(): Record<string, string> {
  const cloudflared = CLOUDFLARED_RELEASE_ASSETS["linux-x64"]!;
  return {
    CLOUDFLARED_URL: cloudflared.url,
    CLOUDFLARED_SHA256: cloudflared.sha256,
    CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
    T3_STATE_ROOT: SANDBOX_LOCAL_STATE_ROOT,
  };
}
