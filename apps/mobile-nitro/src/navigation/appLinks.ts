import type { ServerSettingsPage, SettingsRoutes } from "../routes.ts";

/**
 * Where a link opens. apps/mobile's paths (Stack.tsx), mapped onto the trial's tabs: threads in
 * Chats, pull requests and issues in PRs, settings pages in Settings.
 */
export type AppLink =
  | { readonly kind: "chats" }
  | { readonly kind: "usage" }
  | { readonly kind: "workflows" }
  | { readonly kind: "workflow-run"; readonly environmentId: string; readonly runId: string }
  | { readonly kind: "new-chat" }
  | { readonly kind: "thread"; readonly environmentId: string; readonly threadId: string }
  | { readonly kind: "thread-review"; readonly environmentId: string; readonly threadId: string }
  | {
      readonly kind: "thread-device";
      readonly environmentId: string;
      readonly threadId: string;
      readonly deviceKey?: string;
    }
  | {
      readonly kind: "thread-terminal";
      readonly environmentId: string;
      readonly threadId: string;
      readonly terminalId?: string;
    }
  | {
      readonly kind: "pull-request";
      readonly environmentId: string;
      readonly projectId: string;
      readonly repository: string;
      readonly number: number;
      readonly host?: string;
    }
  | {
      readonly kind: "issue";
      readonly environmentId: string;
      readonly projectId: string;
      readonly tracker: string;
      readonly scope: string;
      readonly issueKey: string;
      readonly host?: string;
    }
  | { readonly kind: "settings"; readonly screen: SettingsLinkScreen };

export type SettingsLinkScreen =
  | { readonly name: "Settings" }
  | { readonly name: "Environments" }
  | { readonly name: "Environment"; readonly environmentId: string }
  | { readonly name: "AddEnvironment"; readonly pairingUrl?: string }
  | { readonly name: "ServerSettings"; readonly page: ServerSettingsPage }
  | {
      readonly name: Exclude<
        keyof SettingsRoutes,
        | "Environment"
        | "AddEnvironment"
        | "ServerSettings"
        | "VoiceModels"
        | "ScheduledTask"
        | "Project"
      >;
    };

/** This app's URL schemes, distinct from apps/mobile's `t3code` so neither takes the other's links. */
const APP_SCHEME = /^t3nitro(?:-dev)?:\/*/i;

const SETTINGS_PAGES: Readonly<Record<string, SettingsLinkScreen>> = {
  "": { name: "Settings" },
  environments: { name: "Environments" },
  "environment-new": { name: "AddEnvironment" },
  notifications: { name: "Notifications" },
  appearance: { name: "Appearance" },
  language: { name: "General" },
  "project-grouping": { name: "General" },
  "follow-ups": { name: "Chat" },
  keyboard: { name: "Keyboard" },
  voice: { name: "Voice" },
  microphone: { name: "Voice" },
  "provider-accounts": { name: "Providers" },
  "new-threads": { name: "ServerSettings", page: "threads" },
  "source-control": { name: "ServerSettings", page: "source-control" },
  worktrees: { name: "ServerSettings", page: "worktrees" },
  maintenance: { name: "ServerSettings", page: "maintenance" },
  "scheduled-tasks": { name: "ScheduledTasks" },
  project: { name: "Projects" },
  about: { name: "About" },
  "client-storage": { name: "ClientStorage" },
  "open-source-licenses": { name: "Licenses" },
  legal: { name: "Legal" },
  labs: { name: "Labs" },
  archive: { name: "Archive" },
};

function decode(segment: string | undefined): string | null {
  if (segment === undefined || segment === "") return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function withHost<A extends object>(link: A, host: string | null): A & { readonly host?: string } {
  return host ? { ...link, host } : link;
}

/**
 * The screen `href` opens: a `t3nitro://` URL, or an app path such as a notification's
 * `/threads/<environmentId>/<threadId>`. `null` for other URLs and paths this app has no screen for.
 */
export function parseAppLink(href: string): AppLink | null {
  const trimmed = href.trim();
  let rest: string;
  if (APP_SCHEME.test(trimmed)) rest = trimmed.replace(APP_SCHEME, "");
  else if (trimmed.startsWith("/") && !trimmed.startsWith("//")) rest = trimmed.slice(1);
  else return null;

  const queryStart = rest.search(/[?#]/);
  const path = (queryStart === -1 ? rest : rest.slice(0, queryStart)).replace(/\/+$/, "");
  const query = new URLSearchParams(
    queryStart === -1 ? "" : rest.slice(queryStart + 1).replace(/#.*$/, ""),
  );
  const segments = path === "" ? [] : path.split("/");
  const host = query.get("host");

  switch (segments[0]) {
    case undefined:
      return { kind: "chats" };
    case "new":
      return segments.length === 1 ? { kind: "new-chat" } : null;
    case "threads": {
      const environmentId = decode(segments[1]);
      const threadId = decode(segments[2]);
      if (!environmentId || !threadId) return { kind: "chats" };
      if (segments[3] === "review" && segments.length === 4) {
        return { kind: "thread-review", environmentId, threadId };
      }
      if (segments[3] === "terminal" && segments.length === 4) {
        const terminalId = query.get("terminalId");
        return terminalId
          ? { kind: "thread-terminal", environmentId, threadId, terminalId }
          : { kind: "thread-terminal", environmentId, threadId };
      }
      if (segments[3] === "device" && segments.length === 4) {
        const deviceKey = query.get("deviceKey");
        return deviceKey
          ? { kind: "thread-device", environmentId, threadId, deviceKey }
          : { kind: "thread-device", environmentId, threadId };
      }
      // Thread sub-pages the trial has no screen for still open the thread.
      return { kind: "thread", environmentId, threadId };
    }
    case "workflows": {
      if (segments.length === 1) return { kind: "workflows" };
      const environmentId = decode(segments[1]);
      const runId = decode(segments[2]);
      if (!environmentId || !runId || segments.length !== 3) return null;
      return { kind: "workflow-run", environmentId, runId };
    }
    case "pull-requests": {
      const [environmentId, projectId, repository] = segments.slice(1, 4).map(decode);
      const number = Number(segments[4]);
      if (!environmentId || !projectId || !repository || !Number.isInteger(number) || number <= 0)
        return null;
      return withHost(
        { kind: "pull-request" as const, environmentId, projectId, repository, number },
        host,
      );
    }
    case "issues": {
      const [environmentId, projectId, tracker, scope, issueKey] = segments.slice(1, 6).map(decode);
      if (!environmentId || !projectId || !tracker || !scope || !issueKey) return null;
      return withHost(
        { kind: "issue" as const, environmentId, projectId, tracker, scope, issueKey },
        host,
      );
    }
    case "connect-onboarding":
      return segments.length === 1
        ? { kind: "settings", screen: { name: "ConnectOnboarding" } }
        : null;
    case "connections":
    case "settings": {
      if (segments[0] === "connections") {
        if (segments.length === 1) return { kind: "settings", screen: { name: "Environments" } };
        if (segments[1] !== "new" || segments.length > 2) return null;
      } else if (segments[1] === "usage" && segments.length === 2) {
        return { kind: "usage" };
      } else if (segments[1] === "environments" && segments.length === 3) {
        const environmentId = decode(segments[2]);
        return environmentId
          ? { kind: "settings", screen: { name: "Environment", environmentId } }
          : null;
      }
      const page = segments[0] === "connections" ? "environment-new" : (segments[1] ?? "");
      const screen = segments.length <= 2 ? SETTINGS_PAGES[page] : undefined;
      if (!screen) return null;
      if (screen.name !== "AddEnvironment") return { kind: "settings", screen };
      // The form is only filled in; the user still reads the address and taps Add.
      const pairingUrl = query.get("pairingUrl")?.trim();
      return {
        kind: "settings",
        screen: pairingUrl ? { name: "AddEnvironment", pairingUrl } : { name: "AddEnvironment" },
      };
    }
    default:
      return null;
  }
}
