import { promptLinkSearchFromQuery } from "../features/prompt-links/prompt-link-model.ts";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import type { ServerSettingsPage, SettingsRoutes } from "../routes.ts";

/**
 * Where a link opens. apps/mobile's paths (Stack.tsx), mapped onto Nitro's tabs: threads and
 * workflow runs in Chats, pull requests and issues in PRs, settings pages in Settings.
 */
export type AppLink =
  | { readonly kind: "chats" }
  | { readonly kind: "usage" }
  | { readonly kind: "wrapped" }
  | { readonly kind: "workflows" }
  | { readonly kind: "workflow-run"; readonly environmentId: string; readonly runId: string }
  | { readonly kind: "new-chat"; readonly promptSearch?: string }
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      readonly promptSearch?: string;
    }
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
  | { readonly kind: "thread-files"; readonly environmentId: string; readonly threadId: string }
  | {
      readonly kind: "thread-file";
      readonly environmentId: string;
      readonly threadId: string;
      readonly path: string;
    }
  | {
      readonly kind: "thread-browser";
      readonly environmentId: string;
      readonly threadId: string;
      readonly tabId?: string;
    }
  | { readonly kind: "thread-git"; readonly environmentId: string; readonly threadId: string }
  | {
      readonly kind: "thread-git-commit";
      readonly environmentId: string;
      readonly threadId: string;
    }
  | {
      readonly kind: "thread-git-branches";
      readonly environmentId: string;
      readonly threadId: string;
    }
  | {
      readonly kind: "thread-mcp-app";
      readonly environmentId: string;
      readonly threadId: string;
      readonly itemId: string;
      readonly conversationThreadId?: string;
      readonly revision?: string;
      readonly title?: string;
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
  | {
      readonly name: "AccessClient";
      readonly clientKey: string;
      readonly everywhere?: boolean;
    }
  | { readonly name: "AddEnvironment"; readonly pairingUrl?: string }
  | { readonly name: "ServerSettings"; readonly page: ServerSettingsPage }
  | { readonly name: "ScheduledTaskNew"; readonly environmentId?: string }
  | { readonly name: "ScheduledTask"; readonly environmentId: string; readonly taskId: string }
  | {
      readonly name: "SourceControlProvider";
      readonly environmentId: string;
      readonly kind: SourceControlProviderKind;
    }
  | { readonly name: "LicenseDetail"; readonly entryKey: string }
  | {
      readonly name: Exclude<
        keyof SettingsRoutes,
        | "Environment"
        | "AccessPermissions"
        | "AccessClient"
        | "PairingLink"
        | "LinkEnvironment"
        | "LinkedEnvironments"
        | "EnvironmentRoute"
        | "EnvironmentDiagnosis"
        | "AddEnvironment"
        | "ServerSettings"
        | "TextSetting"
        | "ProviderEnvironments"
        | "Provider"
        | "ProviderModels"
        | "CustomModel"
        | "CustomModelOption"
        | "CustomModelChoice"
        | "CustomModelCopy"
        | "ProviderSecret"
        | "SecretProvider"
        | "ProviderSessions"
        | "ProviderVariable"
        | "UsageSource"
        | "UsageSourceForm"
        | "TextGenerator"
        | "TextGeneratorForm"
        | "TextGeneratorModels"
        | "AddProvider"
        | "AddProviderEnvironments"
        | "AddProviderAgent"
        | "AddProviderDetails"
        | "AddProviderSecret"
        | "AddProviderVariable"
        | "AddProviderSignIn"
        | "SourceControlProvider"
        | "SourceControlHost"
        | "IssueTrackerOverview"
        | "SourceControlCredential"
        | "WritingInstructions"
        | "VoiceModels"
        | "CloudVoice"
        | "ScheduledTask"
        | "ScheduledTaskBranch"
        | "ScheduledTaskDeliveries"
        | "ScheduledTaskDelivery"
        | "ScheduledTaskSignature"
        | "ScheduledTaskThread"
        | "ToolsServer"
        | "McpServer"
        | "McpServerVariable"
        | "ThemeEditor"
        | "Project"
        | "LicenseDetail"
        | "OverflowChats"
        | "OverflowPullRequests"
        | "OverflowIssues"
        | "OverflowUsage"
      >;
    };

/** Custom schemes (`t3nitro`, `t3nitro-dev`, `t3code`, `t3code-dev`, `t3code-preview`) and hosted universal links. */
const APP_SCHEME = /^(?:t3nitro(?:-dev)?|t3code(?:-dev|-preview)?):\/*/i;
const HOSTED_UNIVERSAL_LINK = /^https:\/\/app\.t3\.codes(?:\/|$|\?|#)/i;
const IGNORED_LIFECYCLE_LINK =
  /:\/\/(?:expo-development-client|expo-sharing|incoming-share)(?:\/|$|\?|#)/i;

const SETTINGS_PAGES: Readonly<Record<string, SettingsLinkScreen>> = {
  "": { name: "Settings" },
  environments: { name: "Environments" },
  connections: { name: "Environments" },
  access: { name: "Access" },
  "environment-new": { name: "AddEnvironment" },
  notifications: { name: "Notifications" },
  appearance: { name: "Appearance" },
  "thread-rows": { name: "ThreadRows" },
  navigation: { name: "NavigationTabs" },
  "navigation-tabs": { name: "NavigationTabs" },
  language: { name: "Language" },
  general: { name: "General" },
  "project-grouping": { name: "General" },
  organization: { name: "General" },
  chat: { name: "Chat" },
  "follow-ups": { name: "Chat" },
  keyboard: { name: "Keyboard" },
  keybindings: { name: "Keyboard" },
  voice: { name: "Voice" },
  microphone: { name: "Voice" },
  providers: { name: "Providers" },
  "provider-accounts": { name: "Providers" },
  secrets: { name: "Secrets" },
  threads: { name: "ServerSettings", page: "threads" },
  "new-threads": { name: "ServerSettings", page: "threads" },
  "agent-behavior": { name: "ServerSettings", page: "threads" },
  "thread-preferences": { name: "ServerSettings", page: "threads" },
  "source-control": { name: "ServerSettings", page: "source-control" },
  worktrees: { name: "ServerSettings", page: "worktrees" },
  maintenance: { name: "ServerSettings", page: "maintenance" },
  storage: { name: "ServerSettings", page: "maintenance" },
  "scheduled-tasks": { name: "ScheduledTasks" },
  tools: { name: "Tools" },
  "home-widgets": { name: "HomeWidgets" },
  projects: { name: "Projects" },
  project: { name: "Projects" },
  about: { name: "About" },
  "client-storage": { name: "ClientStorage" },
  diagnostics: { name: "Diagnostics" },
  "open-source-licenses": { name: "Licenses" },
  legal: { name: "Legal" },
  diffs: { name: "Diffs" },
  labs: { name: "Labs" },
  beta: { name: "Labs" },
  archived: { name: "Archive" },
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

function decodePathSegments(segments: ReadonlyArray<string>): string | null {
  if (segments.length === 0) return null;
  // `files//home/a.ts` splits into an empty first segment: the leading slash of an absolute path.
  const absolute = segments.length > 1 && segments[0] === "";
  const decoded: string[] = [];
  for (const segment of absolute ? segments.slice(1) : segments) {
    const part = decode(segment);
    if (part === null) return null;
    decoded.push(part);
  }
  return `${absolute ? "/" : ""}${decoded.join("/")}`;
}

function withHost<A extends object>(link: A, host: string | null): A & { readonly host?: string } {
  return host ? { ...link, host } : link;
}

/**
 * The screen `href` opens: a `t3nitro://`, `t3code://`, or `https://app.t3.codes/...` URL, or an
 * app path such as a notification's `/threads/<environmentId>/<threadId>`. `null` for unsupported URLs.
 */
export function parseAppLink(href: string): AppLink | null {
  const trimmed = href.trim();
  const routeOnly = trimmed.split(/[?#]/)[0] ?? "";
  if (IGNORED_LIFECYCLE_LINK.test(routeOnly)) return null;

  let rest: string;
  if (APP_SCHEME.test(trimmed)) {
    rest = trimmed.replace(APP_SCHEME, "");
  } else if (HOSTED_UNIVERSAL_LINK.test(trimmed)) {
    rest = trimmed.replace(/^https:\/\/app\.t3\.codes\/?/i, "");
  } else if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    rest = trimmed.slice(1);
  } else {
    return null;
  }

  rest = rest.split("#")[0] ?? "";
  const queryStart = rest.indexOf("?");
  const path = (queryStart === -1 ? rest : rest.slice(0, queryStart)).replace(/\/+$/, "");
  const query = new URLSearchParams(queryStart === -1 ? "" : rest.slice(queryStart + 1));
  const segments = path === "" ? [] : path.split("/");
  const host = query.get("host");

  switch (segments[0]) {
    case undefined:
      return { kind: "chats" };
    case "new": {
      if (segments.length !== 1 && !(segments.length === 2 && segments[1] === "project")) {
        return null;
      }
      const promptSearch = promptLinkSearchFromQuery(query);
      return promptSearch ? { kind: "new-chat", promptSearch } : { kind: "new-chat" };
    }
    case "wrapped":
      return segments.length === 1 ? { kind: "wrapped" } : null;
    case "workflows": {
      if (segments.length === 1) return { kind: "workflows" };
      const environmentId = decode(segments[1]);
      const runId = decode(segments[2]);
      if (!environmentId || !runId || segments.length !== 3) return null;
      return { kind: "workflow-run", environmentId, runId };
    }
    case "threads": {
      const environmentId = decode(segments[1]);
      const threadId = decode(segments[2]);
      if (!environmentId || !threadId) return { kind: "chats" };
      const sub = segments[3];
      if (sub === undefined) {
        const promptSearch = promptLinkSearchFromQuery(query, ["prompt"]);
        return promptSearch
          ? { kind: "thread", environmentId, threadId, promptSearch }
          : { kind: "thread", environmentId, threadId };
      }
      if (sub === "review" && segments.length === 4) {
        return { kind: "thread-review", environmentId, threadId };
      }
      if (sub === "terminal" && segments.length === 4) {
        const terminalId = query.get("terminalId");
        return terminalId
          ? { kind: "thread-terminal", environmentId, threadId, terminalId }
          : { kind: "thread-terminal", environmentId, threadId };
      }
      if ((sub === "device" || sub === "devices") && segments.length === 4) {
        const deviceKey = query.get("deviceKey");
        return deviceKey
          ? { kind: "thread-device", environmentId, threadId, deviceKey }
          : { kind: "thread-device", environmentId, threadId };
      }
      if (sub === "files") {
        if (segments.length === 4) {
          return { kind: "thread-files", environmentId, threadId };
        }
        const filePath = decodePathSegments(segments.slice(4));
        if (filePath !== null) {
          return { kind: "thread-file", environmentId, threadId, path: filePath };
        }
      }
      if (sub === "browser" && segments.length === 4) {
        const tabId = query.get("tabId");
        return tabId
          ? { kind: "thread-browser", environmentId, threadId, tabId }
          : { kind: "thread-browser", environmentId, threadId };
      }
      if (sub === "git") {
        if (segments.length === 4) {
          return { kind: "thread-git", environmentId, threadId };
        }
        if (segments[4] === "commit" && segments.length === 5) {
          return { kind: "thread-git-commit", environmentId, threadId };
        }
        if (segments[4] === "branches" && segments.length === 5) {
          return { kind: "thread-git-branches", environmentId, threadId };
        }
      }
      if (sub === "apps" && segments.length === 5) {
        const itemId = decode(segments[4]);
        if (itemId !== null) {
          const conversationThreadId = query.get("conversationThreadId");
          const revision = query.get("revision");
          const title = query.get("title");
          return {
            kind: "thread-mcp-app",
            environmentId,
            threadId,
            itemId,
            ...(conversationThreadId ? { conversationThreadId } : {}),
            ...(revision ? { revision } : {}),
            ...(title ? { title } : {}),
          };
        }
      }
      // Thread sub-pages without a dedicated screen still open the thread.
      return { kind: "thread", environmentId, threadId };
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
      } else if (segments[1] === "voice" && segments[2] === "advanced" && segments.length === 3) {
        return { kind: "settings", screen: { name: "VoiceAdvanced" } };
      } else if (segments[1] === "open-source-licenses" && segments.length === 3) {
        const entryKey = decode(segments[2]);
        return entryKey ? { kind: "settings", screen: { name: "LicenseDetail", entryKey } } : null;
      } else if (
        segments[1] === "scheduled-tasks" &&
        segments[2] === "new" &&
        segments.length === 3
      ) {
        const environmentId = query.get("environmentId")?.trim();
        return {
          kind: "settings",
          screen: environmentId
            ? { name: "ScheduledTaskNew", environmentId }
            : { name: "ScheduledTaskNew" },
        };
      } else if (segments[1] === "scheduled-tasks" && segments.length === 2) {
        const environmentId = query.get("environmentId")?.trim();
        const taskId = query.get("taskId")?.trim();
        if (environmentId && taskId) {
          return { kind: "settings", screen: { name: "ScheduledTask", environmentId, taskId } };
        }
      }
      const page = segments[0] === "connections" ? "environment-new" : (segments[1] ?? "");
      // An own-key check, or `settings/constructor` would open a page named after Object's.
      const screen =
        segments.length <= 2 && Object.hasOwn(SETTINGS_PAGES, page)
          ? SETTINGS_PAGES[page]
          : undefined;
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
