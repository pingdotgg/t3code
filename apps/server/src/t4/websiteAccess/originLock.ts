// oxlint-disable effecttsgo/node-builtin-import -- Effect has no synchronous SHA-256 digest.
import {
  type WebsiteAction,
  type WebsiteActionKind,
  type WebsiteGrantId,
  WebsiteOrigin,
  WebsiteUrl,
} from "@t3tools/contracts/websiteAccess";
import * as NodeCrypto from "node:crypto";

const MUTATING_ACTIONS: ReadonlySet<WebsiteActionKind> = new Set([
  "click",
  "fill",
  "select",
  "submit",
]);

const MAX_PREVIEW_VALUE_CHARS = 80;

export const isMutatingWebsiteAction = (action: WebsiteActionKind): boolean =>
  MUTATING_ACTIONS.has(action);

/**
 * Parses an http(s) URL, refusing non-web schemes and embedded credentials (`user:pass@host`)
 * that can disguise the real host.
 */
const parseStrictWebUrl = (raw: string): URL | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
  if (parsed.origin === "null") return undefined;
  return parsed;
};

export const normalizeWebsiteOrigin = (raw: string): WebsiteOrigin | undefined => {
  const parsed = parseStrictWebUrl(raw);
  return parsed === undefined ? undefined : WebsiteOrigin.make(parsed.origin);
};

export const normalizeWebsiteUrl = (raw: string): WebsiteUrl | undefined => {
  const parsed = parseStrictWebUrl(raw);
  return parsed === undefined ? undefined : WebsiteUrl.make(parsed.toString());
};

export type OriginCheckResult =
  | { readonly ok: true; readonly url: WebsiteUrl; readonly origin: WebsiteOrigin }
  | {
      readonly ok: false;
      readonly reason: "invalid_url" | "origin_not_allowed";
      readonly origin?: string;
    };

export const checkOriginAllowed = (
  rawUrl: string,
  allowedOrigins: ReadonlyArray<string>,
): OriginCheckResult => {
  const parsed = parseStrictWebUrl(rawUrl);
  if (parsed === undefined) {
    return { ok: false, reason: "invalid_url" };
  }
  const origin = WebsiteOrigin.make(parsed.origin);
  if (!allowedOrigins.includes(origin)) {
    return { ok: false, reason: "origin_not_allowed", origin };
  }
  return { ok: true, url: WebsiteUrl.make(parsed.toString()), origin };
};

export const resolveActionTarget = (action: WebsiteAction): string | null =>
  action.target ?? action.locator ?? action.selector ?? null;

const truncatePreview = (value: string): string =>
  value.length <= MAX_PREVIEW_VALUE_CHARS
    ? value
    : `${value.slice(0, MAX_PREVIEW_VALUE_CHARS)}… (${value.length} chars)`;

export const buildActionPayloadPreview = (action: WebsiteAction, origin: WebsiteOrigin): string => {
  const target = resolveActionTarget(action);
  const parts: string[] = [action.action];
  if (target !== null) parts.push(`target=${JSON.stringify(target)}`);
  if (action.value !== undefined)
    parts.push(`value=${JSON.stringify(truncatePreview(action.value))}`);
  if (action.values !== undefined) {
    parts.push(`values=${JSON.stringify(action.values.slice(0, 5).map(truncatePreview))}`);
  }
  if (action.url !== undefined) parts.push(`url=${action.url}`);
  parts.push(`origin=${origin}`);
  return parts.join(" ");
};

/**
 * Deterministic SHA-256 digest over the canonical action payload.
 * Any change to grant, origin, URL, action kind, target, or values yields a different hash.
 */
export const computeActionPayloadHash = (input: {
  readonly grantId: WebsiteGrantId;
  readonly origin: WebsiteOrigin;
  readonly url: WebsiteUrl;
  readonly action: WebsiteAction;
}): string => {
  const canonical = JSON.stringify({
    grantId: input.grantId,
    origin: input.origin,
    url: input.url,
    action: input.action.action,
    target: input.action.target ?? null,
    locator: input.action.locator ?? null,
    selector: input.action.selector ?? null,
    value: input.action.value ?? null,
    clear: input.action.clear ?? null,
    values: input.action.values ?? null,
    deltaX: input.action.deltaX ?? null,
    deltaY: input.action.deltaY ?? null,
    text: input.action.text ?? null,
  });
  return NodeCrypto.createHash("sha256").update(canonical).digest("hex");
};

const interpolate = (template: string, variables: Readonly<Record<string, string>>): string =>
  template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? (variables[key] ?? match) : match,
  );

export const renderRecipeAction = (
  action: WebsiteAction,
  variables: Readonly<Record<string, string>> | undefined,
): WebsiteAction => {
  if (variables === undefined || Object.keys(variables).length === 0) return action;
  return {
    ...action,
    ...(action.url === undefined ? {} : { url: interpolate(action.url, variables) }),
    ...(action.target === undefined ? {} : { target: interpolate(action.target, variables) }),
    ...(action.locator === undefined ? {} : { locator: interpolate(action.locator, variables) }),
    ...(action.selector === undefined ? {} : { selector: interpolate(action.selector, variables) }),
    ...(action.value === undefined ? {} : { value: interpolate(action.value, variables) }),
    ...(action.values === undefined
      ? {}
      : { values: action.values.map((entry) => interpolate(entry, variables)) }),
    ...(action.text === undefined ? {} : { text: interpolate(action.text, variables) }),
    ...(action.reason === undefined ? {} : { reason: interpolate(action.reason, variables) }),
  };
};
