import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type M, mSource, msg } from "gt-react";

import type { DraftId } from "../../composerDraftStore";

import type { BotDrawerSection } from "../bots/botPresentation";
import { extensionPaneTitle, isExtensionPanePath } from "../../extensions/webExtension";
import type { AppSection } from "../sidebar/mainAppLocation";

const SHELL_LESS_PATHS = new Set([
  "/pair",
  "/connect",
  "/connect-agent",
  "/approve-agent",
  "/guest",
]);

const BOT_DRAWER_SECTIONS: ReadonlySet<BotDrawerSection> = new Set([
  "brain",
  "routines",
  "skills",
  "tools",
  "safety",
  "hosting",
  "computer",
  "settings",
]);

function parseBotDrawerTab(raw: string | null): BotDrawerSection | null {
  return raw !== null && BOT_DRAWER_SECTIONS.has(raw as BotDrawerSection)
    ? (raw as BotDrawerSection)
    : null;
}

export type MessagingManageTab = "people" | "org" | "compliance";
export type BotOrgTab = "bots" | "approvals" | "fleet";
export type UtilityPageKind = "pull-requests" | "issues" | "usage" | "workflows";

export type PaneTarget =
  | { readonly kind: "thread"; readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
  | { readonly kind: "draft"; readonly draftId: DraftId }
  /** A thread shared through Team Relay, read through this person's own environment. */
  | {
      readonly kind: "shared-thread";
      readonly environmentId: EnvironmentId;
      readonly groupId: string;
    }
  | {
      readonly kind: "messaging-chat";
      readonly environmentId: EnvironmentId;
      readonly conversationKey: string;
    }
  | {
      readonly kind: "messaging-manage";
      readonly environmentId: EnvironmentId;
      readonly tab: MessagingManageTab;
    }
  | {
      readonly kind: "bot-hub";
      readonly scope: "local";
      readonly environmentId: EnvironmentId;
      readonly botId: BotId;
      readonly tab?: BotDrawerSection;
      /** The conversation to open on (`new` or a thread id); not part of the pane's identity. */
      readonly chat?: string;
    }
  | { readonly kind: "bot-hub"; readonly scope: "trusphere"; readonly botId: BotId }
  | { readonly kind: "bot-computer"; readonly botId: BotId }
  | { readonly kind: "bot-new" }
  | {
      readonly kind: "bot-org";
      readonly tab?: BotOrgTab;
    }
  | {
      readonly kind: "settings";
      readonly section: string;
      readonly search?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "utility";
      readonly page: UtilityPageKind;
      readonly search?: Readonly<Record<string, string>>;
    }
  /** A route of the build's extension that it offers as a pane; `path` is `/x/<id>/…`. */
  | { readonly kind: "extension"; readonly path: string };

/** Stable identity key for single-instance deduplication across panes. */
export function paneTargetKey(target: PaneTarget): string {
  switch (target.kind) {
    case "thread":
      return `thread:${target.environmentId}:${target.threadId}`;
    case "draft":
      return `draft:${target.draftId}`;
    case "shared-thread":
      return `shared-thread:${target.environmentId}:${target.groupId}`;
    case "messaging-chat":
      return `messaging-chat:${target.environmentId}:${target.conversationKey}`;
    case "messaging-manage":
      return `messaging-manage:${target.environmentId}:${target.tab}`;
    case "bot-hub":
      return target.scope === "local"
        ? `bot-hub:local:${target.environmentId}:${target.botId}`
        : `bot-hub:trusphere:${target.botId}`;
    case "bot-computer":
      return `bot-computer:${target.botId}`;
    case "bot-new":
      return "bot-new";
    case "bot-org":
      return `bot-org:${target.tab ?? "bots"}`;
    case "settings":
      return `settings:${target.section}`;
    case "utility":
      return `utility:${target.page}`;
    case "extension":
      return `extension:${target.path}`;
  }
}

function appendSearchParams(pathname: string, search?: Readonly<Record<string, string>>): string {
  if (!search) return pathname;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined && value !== "") params.set(key, value);
  }
  const query = params.toString();
  return query === "" ? pathname : `${pathname}?${query}`;
}

/** Converts a PaneTarget into its canonical TanStack Router href. */
export function paneTargetToHref(target: PaneTarget): string {
  switch (target.kind) {
    case "thread":
      return `/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}`;
    case "draft":
      return `/draft/${encodeURIComponent(target.draftId)}`;
    case "shared-thread":
      return `/shared/${encodeURIComponent(target.groupId)}`;
    case "messaging-chat":
      return target.conversationKey
        ? `/ping/chat?c=${encodeURIComponent(target.conversationKey)}`
        : "/ping/chat";
    case "messaging-manage":
      return `/ping/${target.tab}`;
    case "bot-hub":
      if (target.scope === "local") {
        const base = `/bots/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.botId)}`;
        return appendSearchParams(base, {
          ...(target.tab ? { tab: target.tab } : {}),
          ...(target.chat ? { chat: target.chat } : {}),
        });
      }
      return `/bots/trusphere/${encodeURIComponent(target.botId)}`;
    case "bot-computer":
      return `/bots/trusphere/${encodeURIComponent(target.botId)}/computer`;
    case "bot-new":
      return "/bots/new";
    case "bot-org":
      return target.tab === "approvals" ? "/bots/org?tab=approvals" : "/bots/org";
    case "settings":
      return appendSearchParams(
        `/settings/${encodeURIComponent(target.section || "general")}`,
        target.search,
      );
    case "utility":
      return appendSearchParams(`/${target.page}`, target.search);
    case "extension":
      return target.path;
  }
}

function recordFromSearchParams(
  params: URLSearchParams,
): Readonly<Record<string, string>> | undefined {
  const entries: Record<string, string> = {};
  let hasAny = false;
  for (const [key, value] of params.entries()) {
    if (value !== "") {
      entries[key] = value;
      hasAny = true;
    }
  }
  return hasAny ? entries : undefined;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const RESERVED_TOP_LEVEL_SEGMENTS = new Set([
  "draft",
  "shared",
  "ping",
  "messaging",
  "comms",
  "bots",
  "settings",
  "pull-requests",
  "issues",
  "usage",
  "workflows",
  "projects",
  "linked",
  "threads",
  "team-relay",
  "new",
  "welcome",
  "pair",
  "connect",
  "connect-agent",
  "approve-agent",
  "guest",
  "x",
]);

/** Translates a router href (pathname + optional query string) into a PaneTarget, or null for non-pane routes. */
export function hrefToPaneTarget(
  href: string,
  options?: { readonly defaultEnvironmentId?: EnvironmentId | null },
): PaneTarget | null {
  const withoutHash = href.split("#", 1)[0] ?? "";
  const queryIndex = withoutHash.indexOf("?");
  const rawPathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1);
  const pathname =
    rawPathname.length > 1 && rawPathname.endsWith("/") ? rawPathname.slice(0, -1) : rawPathname;

  if (
    pathname === "" ||
    pathname === "/" ||
    pathname === "/welcome" ||
    SHELL_LESS_PATHS.has(pathname)
  ) {
    return null;
  }

  const params = new URLSearchParams(rawQuery);
  // Ping panes need an environment; without one these paths are not pane targets yet.
  const defaultEnv = options?.defaultEnvironmentId ?? null;

  if (pathname === "/ping/chat" || pathname === "/messaging/chat") {
    if (defaultEnv === null) return null;
    return {
      kind: "messaging-chat",
      environmentId: defaultEnv,
      conversationKey: params.get("c") ?? "",
    };
  }
  const pingTab =
    pathname === "/ping/people" || pathname === "/messaging/people"
      ? "people"
      : pathname === "/ping/org" || pathname === "/messaging/org"
        ? "org"
        : pathname === "/ping/compliance" || pathname === "/messaging/compliance"
          ? "compliance"
          : null;
  if (pingTab !== null) {
    if (defaultEnv === null) return null;
    return { kind: "messaging-manage", environmentId: defaultEnv, tab: pingTab };
  }
  if (pathname === "/bots/new") {
    return { kind: "bot-new" };
  }
  if (pathname === "/bots/org") {
    const tabParam = params.get("tab");
    const tab: BotOrgTab | undefined =
      tabParam === "approvals" || tabParam === "fleet" || tabParam === "bots"
        ? tabParam
        : undefined;
    return tab ? { kind: "bot-org", tab } : { kind: "bot-org" };
  }

  const segments = pathname.split("/").filter(Boolean);
  if (
    segments.length === 4 &&
    segments[0] === "bots" &&
    segments[1] === "trusphere" &&
    segments[3] === "computer"
  ) {
    const botId = safeDecode(segments[2]!).trim();
    return botId === "" ? null : { kind: "bot-computer", botId: BotId.make(botId) };
  }
  if (segments.length === 3 && segments[0] === "bots" && segments[1] === "trusphere") {
    const botId = safeDecode(segments[2]!).trim();
    return botId === "" ? null : { kind: "bot-hub", scope: "trusphere", botId: BotId.make(botId) };
  }
  if (
    segments.length === 3 &&
    segments[0] === "bots" &&
    segments[1] !== "new" &&
    segments[1] !== "org" &&
    segments[1] !== "trusphere"
  ) {
    const environmentId = safeDecode(segments[1]!).trim();
    const botId = safeDecode(segments[2]!).trim();
    if (environmentId === "" || botId === "") return null;
    const tab = parseBotDrawerTab(params.get("tab"));
    const chat = params.get("chat");
    return {
      kind: "bot-hub",
      scope: "local",
      environmentId: EnvironmentId.make(environmentId),
      botId: BotId.make(botId),
      ...(tab !== null ? { tab } : {}),
      ...(chat ? { chat } : {}),
    };
  }

  if (segments.length === 2 && segments[0] === "draft") {
    const draftId = safeDecode(segments[1]!).trim();
    return draftId === "" ? null : { kind: "draft", draftId: draftId as DraftId };
  }

  if (segments.length === 2 && segments[0] === "shared") {
    const groupId = safeDecode(segments[1]!).trim();
    if (groupId === "" || defaultEnv === null) return null;
    return { kind: "shared-thread", environmentId: defaultEnv, groupId };
  }

  if (segments[0] === "settings") {
    const section = segments[1] ? safeDecode(segments[1]) : "general";
    const search = recordFromSearchParams(params);
    return {
      kind: "settings",
      section,
      ...(search ? { search } : {}),
    };
  }

  if (
    segments.length === 1 &&
    (segments[0] === "pull-requests" ||
      segments[0] === "issues" ||
      segments[0] === "usage" ||
      segments[0] === "workflows")
  ) {
    const search = recordFromSearchParams(params);
    return {
      kind: "utility",
      page: segments[0],
      ...(search ? { search } : {}),
    };
  }

  if (segments[0] === "x" && isExtensionPanePath(pathname)) {
    return { kind: "extension", path: pathname };
  }

  if (segments.length === 2 && !RESERVED_TOP_LEVEL_SEGMENTS.has(segments[0]!)) {
    const environmentId = safeDecode(segments[0]!).trim();
    const threadId = safeDecode(segments[1]!).trim();
    if (environmentId === "" || threadId === "") return null;
    return {
      kind: "thread",
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
  }

  return null;
}

export function appSectionForPaneTarget(target: PaneTarget): AppSection {
  switch (target.kind) {
    case "messaging-chat":
    case "messaging-manage":
      return "messaging";
    case "bot-hub":
    case "bot-computer":
    case "bot-new":
    case "bot-org":
      return "bots";
    case "thread":
    case "draft":
    case "shared-thread":
    case "settings":
    case "utility":
      return "code";
    case "extension":
      return "extension";
  }
}

export function isModalLikePaneTarget(target: PaneTarget): boolean {
  return target.kind === "settings" || (target.kind === "utility" && target.page === "usage");
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

export function isPaneTarget(value: unknown): value is PaneTarget {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case "thread":
      return (
        typeof candidate.environmentId === "string" &&
        candidate.environmentId.length > 0 &&
        typeof candidate.threadId === "string" &&
        candidate.threadId.length > 0
      );
    case "draft":
      return typeof candidate.draftId === "string" && candidate.draftId.length > 0;
    case "shared-thread":
      return (
        typeof candidate.environmentId === "string" &&
        candidate.environmentId.length > 0 &&
        typeof candidate.groupId === "string" &&
        candidate.groupId.length > 0
      );
    case "messaging-chat":
      return (
        typeof candidate.environmentId === "string" && typeof candidate.conversationKey === "string"
      );
    case "messaging-manage":
      return (
        typeof candidate.environmentId === "string" &&
        (candidate.tab === "people" || candidate.tab === "org" || candidate.tab === "compliance")
      );
    case "bot-hub":
      if (candidate.scope === "local") {
        return (
          typeof candidate.environmentId === "string" &&
          candidate.environmentId.length > 0 &&
          typeof candidate.botId === "string" &&
          candidate.botId.length > 0
        );
      }
      if (candidate.scope === "trusphere") {
        return typeof candidate.botId === "string" && candidate.botId.length > 0;
      }
      return false;
    case "bot-computer":
      return typeof candidate.botId === "string" && candidate.botId.length > 0;
    case "bot-new":
      return true;
    case "bot-org":
      return (
        candidate.tab === undefined ||
        candidate.tab === "bots" ||
        candidate.tab === "approvals" ||
        candidate.tab === "fleet"
      );
    case "settings":
      return (
        typeof candidate.section === "string" &&
        candidate.section.length > 0 &&
        (candidate.search === undefined || isStringRecord(candidate.search))
      );
    case "utility":
      return (
        (candidate.page === "pull-requests" ||
          candidate.page === "issues" ||
          candidate.page === "usage" ||
          candidate.page === "workflows") &&
        (candidate.search === undefined || isStringRecord(candidate.search))
      );
    case "extension":
      return typeof candidate.path === "string" && candidate.path.startsWith("/x/");
    default:
      return false;
  }
}

export interface PaneHistoryEntry {
  readonly target: PaneTarget;
  readonly visitedAt: number;
  readonly scrollTop?: number;
}

export function isPaneHistoryEntry(value: unknown): value is PaneHistoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isPaneTarget(candidate.target) &&
    typeof candidate.visitedAt === "number" &&
    Number.isFinite(candidate.visitedAt) &&
    (candidate.scrollTop === undefined ||
      (typeof candidate.scrollTop === "number" && Number.isFinite(candidate.scrollTop)))
  );
}

export function paneTargetFallbackTitle(target: PaneTarget, m: M = mSource): string {
  switch (target.kind) {
    case "thread":
      return m(msg("Thread"));
    case "draft":
      return m(msg("New thread"));
    case "shared-thread":
      return m(msg("Shared thread"));
    case "messaging-chat":
      return target.conversationKey.startsWith("g:")
        ? `#${target.conversationKey.slice(2)}`
        : target.conversationKey.startsWith("c:")
          ? m(msg("Confidential DM"))
          : m(msg("Ping"));
    case "messaging-manage":
      if (target.tab === "people") return m(msg("People"));
      if (target.tab === "org") return m(msg("Org & migration"));
      return m(msg("Compliance"));
    case "bot-hub":
      return m(msg("Bot"));
    case "bot-computer":
      return m(msg("Bot Computer"));
    case "bot-new":
      return m(msg("New bot"));
    case "bot-org":
      return target.tab === "approvals" ? m(msg("Team bot approvals")) : m(msg("Org team bots"));
    case "settings":
      return m(msg`Settings: ${{ section: target.section }}`);
    case "utility":
      if (target.page === "pull-requests") return m(msg("Pull requests"));
      if (target.page === "issues") return m(msg("Issues"));
      if (target.page === "usage") return m(msg("Usage"));
      return m(msg("Workflows"));
    case "extension":
      return extensionPaneTitle(target.path);
  }
}
