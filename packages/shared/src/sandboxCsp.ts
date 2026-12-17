import * as Predicate from "effect/Predicate";
import { PLUGIN_CSP_DOMAIN_PATTERN } from "@t3tools/contracts";

export const DEFAULT_SANDBOX_CSP_MAX_DOMAINS = 16;
export const DEFAULT_SANDBOX_CSP_MAX_DOMAIN_LENGTH = 256;

export interface SandboxCspConfig {
  readonly connectDomains?: ReadonlyArray<string>;
  readonly resourceDomains?: ReadonlyArray<string>;
  readonly frameDomains?: ReadonlyArray<string>;
  readonly baseUriDomains?: ReadonlyArray<string>;
}

function readSandboxCspDomains(
  value: unknown,
  options?: {
    readonly maxDomains?: number;
    readonly maxDomainLength?: number;
  },
): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const maxDomains = options?.maxDomains ?? DEFAULT_SANDBOX_CSP_MAX_DOMAINS;
  const maxDomainLength = options?.maxDomainLength ?? DEFAULT_SANDBOX_CSP_MAX_DOMAIN_LENGTH;
  const domains = value
    .filter(
      (domain): domain is string =>
        typeof domain === "string" &&
        domain.length <= maxDomainLength &&
        PLUGIN_CSP_DOMAIN_PATTERN.test(domain),
    )
    .slice(0, maxDomains);
  return domains.length === 0 ? undefined : domains;
}

export function readSandboxCsp(
  value: unknown,
  options?: {
    readonly maxDomains?: number;
    readonly maxDomainLength?: number;
  },
): SandboxCspConfig | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const csp: {
    connectDomains?: ReadonlyArray<string>;
    resourceDomains?: ReadonlyArray<string>;
    frameDomains?: ReadonlyArray<string>;
    baseUriDomains?: ReadonlyArray<string>;
  } = {};
  for (const key of [
    "connectDomains",
    "resourceDomains",
    "frameDomains",
    "baseUriDomains",
  ] as const) {
    const domains = readSandboxCspDomains(value[key], options);
    if (domains !== undefined) csp[key] = domains;
  }
  return Object.keys(csp).length === 0 ? undefined : csp;
}

export function buildSandboxContentSecurityPolicy(
  csp: SandboxCspConfig | undefined,
  options?: {
    readonly extraResourceSources?: ReadonlyArray<string>;
    readonly extraScriptSrc?: ReadonlyArray<string>;
    readonly extraStyleSrc?: ReadonlyArray<string>;
  },
): string {
  const resourceParts = [...(options?.extraResourceSources ?? []), ...(csp?.resourceDomains ?? [])];
  const resources = resourceParts.join(" ");
  const scriptSrcParts = [...(options?.extraScriptSrc ?? []), ...resourceParts];
  const styleSrcParts = [...(options?.extraStyleSrc ?? []), ...resourceParts];
  const joinOrNone = (parts: ReadonlyArray<string>) =>
    parts.length === 0 ? "'none'" : parts.join(" ");
  const listOrFallback = (domains: ReadonlyArray<string> | undefined, fallback: string) =>
    domains === undefined || domains.length === 0 ? fallback : domains.join(" ");

  return [
    "default-src 'none'",
    `script-src ${joinOrNone(scriptSrcParts)}`,
    `style-src ${joinOrNone(styleSrcParts)}`,
    `img-src data: blob: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `media-src data: blob: ${resources}`.trim(),
    `connect-src ${listOrFallback(csp?.connectDomains, "'none'")}`,
    `frame-src blob: ${csp?.frameDomains?.join(" ") ?? ""}`.trim(),
    "object-src 'none'",
    `base-uri ${listOrFallback(csp?.baseUriDomains, "'none'")}`,
    "form-action 'none'",
  ].join("; ");
}

const escapeHtmlAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function injectHtmlCspMeta(html: string, policy: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(policy)}">`;
  // Insert after the doctype to preserve standards mode; the parser moves it into the head.
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype
    ? `${doctype[0]}${meta}${html.slice(doctype[0].length)}`
    : `<!doctype html>${meta}${html}`;
}
