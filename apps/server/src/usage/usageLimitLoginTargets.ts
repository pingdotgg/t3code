// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable synchronous profile keys are shared by quota reads and browser sessions.
import * as NodeCrypto from "node:crypto";
import type { UsageLimitSourceConfig } from "@t3tools/contracts";

import { MEITUAN_OIDC_LOGIN_URL } from "../meituan/MeituanOidcService.ts";

export function usageLimitLoginUrls(config: UsageLimitSourceConfig) {
  if (config.kind !== "http" || config.format === "openaiCosts") return [];
  if (config.format === "meituanOidc") return [MEITUAN_OIDC_LOGIN_URL];
  return [
    ...new Set(
      (config.cookieDomains ?? []).flatMap((raw) => {
        const url = URL.parse(raw.includes("://") ? raw : `https://${raw}`);
        return url && /^https?:$/.test(url.protocol) && !url.username && !url.password
          ? [url.href]
          : [];
      }),
    ),
  ];
}

export function usageLimitLoginProfile(sourceId: string, config: UsageLimitSourceConfig) {
  return `quota-${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([sourceId, config.url, config.cookieDomains]))
    .digest("hex")}`;
}
