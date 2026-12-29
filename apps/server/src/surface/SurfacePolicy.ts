import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type SurfaceAccessTier,
  SurfaceGrant,
  type SurfaceGrantScope,
  type SurfaceJournalEntry,
  type SurfaceKind,
  type SurfacePolicyDecision,
} from "@t3tools/contracts/surface";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { WINDOWS_SETTINGS_DENIED } from "../computer/WindowsStoreApps.ts";
import * as ServerConfig from "../config.ts";

export type SurfaceProvenance =
  | { readonly kind: "local-person" }
  | { readonly kind: "peer"; readonly linkOrigin: string; readonly remoteAllowed: boolean }
  | { readonly kind: "workflow" }
  /** Nobody is there: a scheduled task, workflow or linked machine is behind the turn, or unknown. */
  | { readonly kind: "unattended" }
  /** A T3 thread an outside MCP client started or steered: a person approves each use in it. */
  | { readonly kind: "client-thread" }
  | {
      readonly kind: "external-client";
      /** The client's auth session: what one approval at that client covers. */
      readonly clientSessionId?: string | undefined;
      readonly clientLabel?: string | undefined;
    };

export interface SurfacePolicyInput {
  readonly provenance: SurfaceProvenance;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly surface: SurfaceKind;
  readonly target: string;
  readonly targetLabel?: string | undefined;
  readonly windowTitle?: string | undefined;
  readonly tier: SurfaceAccessTier;
  /** Optional system-wide default tier from ServerSettings (`computerDefaultPreset`). */
  readonly defaultTier?: SurfaceAccessTier | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly grants: ReadonlyArray<SurfaceGrant>;
  readonly ownOrigins?: ReadonlySet<string> | undefined;
}

const TIER_RANK: Readonly<Record<SurfaceAccessTier, number>> = {
  view: 1,
  act: 2,
  full: 3,
};

// Browsers show the web version of a protected app under the browser's own ID.
const BROWSER_APP =
  /\b(?:browser|safari|chrome|chromium|msedge|edgemac|microsoft[\s-]edge|firefox|librewolf|waterfox|floorp|brave|vivaldi|opera|helium|arc|zen|orion|kagimacos|comet|atlas|dia|epiphany)\b/i;
// Windows reports every Store app's window as this shared host.
const WINDOWS_FRAME_HOST = /application\s*frame\s*host/i;

const PASSWORD_MANAGER_NAMES =
  /1password|onepassword|bitwarden|keepass|dashlane|lastpass|proton\s*pass|nordpass|enpass|keeper\s*(?:password|security|vault)/i;

interface HardDenyRule {
  /** Matches an app's bundle ID, or its name where the platform has no IDs (Windows, Linux). */
  readonly apps: ReadonlyArray<RegExp>;
  /**
   * Titles count only in apps that host other apps' windows. Anywhere else the words are content,
   * such as the Discord server "#prs | T3Code (dev) - Discord".
   */
  readonly hosted?: { readonly by: RegExp; readonly title: RegExp };
  readonly label: string;
}

const HARD_DENY_APPS: ReadonlyArray<HardDenyRule> = [
  {
    apps: [/com\.t3tools\.t3code|\bt3[\s-]?code\b|\bapp\.t3\.codes\b/i],
    hosted: {
      by: BROWSER_APP,
      // The web app ends its title with its name. The browser may add its own after it.
      title: /\bapp\.t3\.codes\b|\bT3 Code(?: \([^)]*\))?(?=\s*$|\s+[-—–]\s)/i,
    },
    label: "T3 Code cannot drive its own window (prevents self-approval loops).",
  },
  {
    apps: [
      PASSWORD_MANAGER_NAMES,
      /^com\.apple\.(?:passwords|keychainaccess)\b|^passwords$|keychain\s*access/i,
      /^me\.proton\.pass\b|^in\.sinew\.enpass|^com\.keepersecurity\./i,
      /gnome-keyring|kwallet|seahorse/i,
    ],
    hosted: { by: BROWSER_APP, title: PASSWORD_MANAGER_NAMES },
    label: "Password managers and system keychains are always protected.",
  },
  {
    apps: [
      /^com\.apple\.(?:securityagent|loginwindow|screensaver\.engine|localauthentication)/i,
      /securityagent|loginwindow|screensaverengine|^coreauth/i,
      /windows\s+security|sechealthui|lockapp|^logonui(?:\.exe)?$|consent\.exe|^consent$|credentialuibroker/i,
      /polkit|pkexec|gcr-prompter|gnome-screensaver/i,
    ],
    hosted: { by: WINDOWS_FRAME_HOST, title: /^windows\s+security$/i },
    label: "System security prompts and lock screens cannot be controlled by agents.",
  },
  {
    apps: [
      /\bwindows\.immersivecontrolpanel|\bms-settings:|^systemsettings\.exe$/i,
      // KDE's System Settings has the same name in lower case.
      /^SystemSettings$/,
    ],
    label: WINDOWS_SETTINGS_DENIED,
  },
];

const HARD_DENY_BROWSER_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "devtools://",
  "edge://",
  "brave://",
  "vivaldi://",
  "opera://",
  "about:",
  "view-source:",
  "moz-extension://",
  "safari-extension://",
  "safari-web-extension://",
];

const isLoopbackHost = (hostname: string): boolean => {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/g, "");
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) ||
    /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(lower) ||
    lower === "::1" ||
    lower === "::" ||
    lower === "0.0.0.0" ||
    lower === "::ffff:0:0"
  );
};

const extractAuthorityHost = (authority: string): string => {
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    return closeIdx > 0 ? authority.slice(0, closeIdx + 1) : authority;
  }
  return authority.split(":", 1)[0] ?? "";
};

const parseBrowserUrl = (raw: string): URL | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const hasExplicitScheme =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ||
    (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(trimmed));
  const authority = trimmed.split(/[/?#]/, 1)[0] ?? "";
  const candidate = hasExplicitScheme
    ? trimmed
    : `${isLoopbackHost(extractAuthorityHost(authority)) ? "http" : "https"}://${trimmed}`;
  try {
    return new URL(candidate);
  } catch {
    return null;
  }
};

const normalizedOriginKey = (url: URL): string => {
  const host = url.hostname.toLowerCase().replace(/\.+$/g, "");
  const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol.toLowerCase()}//${host}:${effectivePort}`;
};

const normalizeSurfaceTarget = (surface: SurfaceKind, raw: string): string => {
  const trimmed = raw.trim();
  if (surface === "browser") {
    const parsed = parseBrowserUrl(trimmed);
    if (parsed !== null) {
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin.toLowerCase();
      }
      return parsed.href.toLowerCase();
    }
  }
  return trimmed.toLowerCase();
};

const isProtectedBrowserHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase().replace(/\.+$/g, "");
  return lower === "app.t3.codes" || lower.endsWith(".app.t3.codes");
};

const extractOwnOriginKeysAndPorts = (
  ownOrigins?: ReadonlySet<string>,
): { readonly keys: ReadonlySet<string>; readonly loopbackPorts: ReadonlySet<string> } => {
  const keys = new Set<string>();
  const loopbackPorts = new Set<string>();
  if (!ownOrigins) return { keys, loopbackPorts };
  for (const origin of ownOrigins) {
    try {
      const parsed = new URL(origin);
      keys.add(normalizedOriginKey(parsed));
      const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      if (isLoopbackHost(parsed.hostname)) {
        loopbackPorts.add(effectivePort);
      }
    } catch {
      // Ignore non-URL entries.
    }
  }
  return { keys, loopbackPorts };
};

export interface HardDenyInput {
  readonly surface: SurfaceKind;
  readonly target: string;
  readonly targetLabel?: string | undefined;
  readonly ownOrigins?: ReadonlySet<string> | undefined;
  readonly windowTitle?: string | undefined;
}

export const checkHardDeny = (input: HardDenyInput): string | null => {
  const { surface, target: rawTarget, targetLabel, ownOrigins, windowTitle } = input;
  const normalized = normalizeSurfaceTarget(surface, rawTarget);
  if (surface === "browser") {
    for (const prefix of HARD_DENY_BROWSER_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        return `Browser internal pages (${prefix}) are always protected.`;
      }
    }
    const parsed = parseBrowserUrl(rawTarget);
    if (parsed !== null) {
      if (isProtectedBrowserHost(parsed.hostname)) {
        return "T3 Code web origins are always protected to prevent self-approval loops.";
      }
      const { keys: ownKeys, loopbackPorts } = extractOwnOriginKeysAndPorts(ownOrigins);
      if (ownKeys.has(normalizedOriginKey(parsed))) {
        return "This T3 Code server origin is always protected to prevent self-approval loops.";
      }
      const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      if (isLoopbackHost(parsed.hostname) && loopbackPorts.has(effectivePort)) {
        return "This T3 Code server origin is always protected to prevent self-approval loops.";
      }
    }
    return null;
  }

  const names = [rawTarget.trim(), targetLabel?.trim() ?? ""].filter((value) => value.length > 0);
  const title = windowTitle?.trim() ?? "";
  const denied =
    HARD_DENY_APPS.find((rule) => names.some((name) => rule.apps.some((app) => app.test(name)))) ??
    HARD_DENY_APPS.find(
      ({ hosted }) =>
        hosted?.title.test(title) === true && names.some((name) => hosted.by.test(name)),
    );
  return denied?.label ?? null;
};

const grantMatches = (
  grant: SurfaceGrant,
  input: Pick<SurfacePolicyInput, "surface" | "target" | "tier" | "threadId" | "projectId">,
): boolean => {
  if (grant.surface !== input.surface) return false;
  if (
    normalizeSurfaceTarget(grant.surface, grant.target) !==
    normalizeSurfaceTarget(input.surface, input.target)
  ) {
    return false;
  }
  if (TIER_RANK[grant.tier] < TIER_RANK[input.tier]) return false;
  if (grant.scope === "always") return true;
  if (grant.scope === "project") {
    return input.projectId !== undefined && grant.projectId === input.projectId;
  }
  return input.threadId !== undefined && grant.threadId === input.threadId;
};

/** Pure destination-evaluated access policy shared across Browser, Computer, and Device surfaces. */
export const evaluateSurfacePolicy = (input: SurfacePolicyInput): SurfacePolicyDecision => {
  const hardDeny = checkHardDeny({
    surface: input.surface,
    target: input.target,
    targetLabel: input.targetLabel,
    ownOrigins: input.ownOrigins,
    windowTitle: input.windowTitle,
  });
  if (hardDeny !== null) {
    return { decision: "deny", reason: hardDeny, hardDeny: true };
  }

  if (input.interactionMode === "plan" && input.tier !== "view") {
    return {
      decision: "deny",
      reason: "Plan mode is read-only and cannot perform interactive desktop or browser actions.",
    };
  }

  // Destination remote kill switch MUST run before standing grants.
  if (input.provenance.kind === "peer" && !input.provenance.remoteAllowed) {
    return {
      decision: "deny",
      reason: "Remote computer control from linked environments is disabled on this machine.",
    };
  }

  const standingGrant = input.grants.find(
    (grant) => grant.scope === "always" && grantMatches(grant, input),
  );
  if (standingGrant !== undefined) {
    return {
      decision: "allow",
      reason: `Allowed by standing ${standingGrant.tier} grant.`,
      grantId: standingGrant.id,
    };
  }

  // Unattended runs fail closed without a standing grant. An outside MCP client goes on to the
  // default profile, then "ask", which the person at that client answers.
  if (input.provenance.kind === "workflow" || input.provenance.kind === "unattended") {
    return {
      decision: "deny",
      reason:
        input.provenance.kind === "workflow"
          ? "Unattended workflow runs require an explicit standing grant for this target."
          : "No person is behind this turn: a scheduled task, workflow or linked machine started or steered it, or T3 Code could not tell. It requires an explicit standing grant for this target.",
    };
  }

  const scopedGrant = input.grants.find((grant) => grantMatches(grant, input));
  if (scopedGrant !== undefined) {
    return {
      decision: "allow",
      reason: `Allowed by ${scopedGrant.scope} ${scopedGrant.tier} grant.`,
      grantId: scopedGrant.id,
    };
  }

  if (input.defaultTier !== undefined && TIER_RANK[input.defaultTier] >= TIER_RANK[input.tier]) {
    return {
      decision: "allow",
      reason: `Allowed by system-wide ${input.defaultTier} profile.`,
    };
  }

  const isDesktopTarget =
    input.surface === "computer" && normalizeSurfaceTarget("computer", input.target) === "desktop";
  const fullAccessPermitted =
    input.maxRuntimeMode === undefined || input.maxRuntimeMode === "full-access";
  if (
    !isDesktopTarget &&
    input.provenance.kind === "local-person" &&
    input.runtimeMode === "full-access" &&
    fullAccessPermitted &&
    input.tier !== "full"
  ) {
    return {
      decision: "allow",
      reason: "Allowed automatically in full-access mode.",
    };
  }

  return {
    decision: "ask",
    reason: `Approval required for ${input.tier} access to ${input.targetLabel ?? input.target}.`,
  };
};

const PersistedGrantsFile = Schema.Struct({
  version: Schema.Literal(1),
  grants: Schema.Array(SurfaceGrant),
});

const decodePersistedGrants = Schema.decodeUnknownSync(Schema.fromJsonString(PersistedGrantsFile));
const encodePersistedGrants = Schema.encodeSync(Schema.fromJsonString(PersistedGrantsFile));

const MAX_JOURNAL_ENTRIES = 200;

export class SurfacePolicyService extends Context.Service<
  SurfacePolicyService,
  {
    readonly evaluate: (
      input: Omit<SurfacePolicyInput, "grants" | "ownOrigins">,
    ) => Effect.Effect<SurfacePolicyDecision>;
    readonly checkHardDenyUrl: (url: string) => Effect.Effect<string | null>;
    readonly grant: (input: {
      readonly surface: SurfaceKind;
      readonly target: string;
      readonly targetLabel?: string | undefined;
      readonly tier: SurfaceAccessTier;
      readonly scope: SurfaceGrantScope;
      readonly threadId?: ThreadId | undefined;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<SurfaceGrant>;
    readonly revoke: (grantId: string) => Effect.Effect<boolean>;
    readonly listGrants: Effect.Effect<ReadonlyArray<SurfaceGrant>>;
    readonly onGrantsChange: (
      listener: (grants: ReadonlyArray<SurfaceGrant>) => void,
    ) => () => void;
    readonly recordJournal: (
      entry: Omit<SurfaceJournalEntry, "id" | "timestamp">,
    ) => Effect.Effect<SurfaceJournalEntry>;
    readonly recentJournal: (options?: {
      readonly surface?: SurfaceKind | undefined;
      readonly threadId?: ThreadId | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SurfaceJournalEntry>>;
    readonly registerOwnOrigin: (origin: string) => Effect.Effect<void>;
  }
>()("t3/surface/SurfacePolicy/SurfacePolicyService") {}

const make = Effect.fn("SurfacePolicyService.make")(function* (options: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const grantsPath = path.join(options.baseDir, "surface-grants.json");
  const persistMutex = yield* Semaphore.make(1);

  const initialGrants = yield* fs.readFileString(grantsPath).pipe(
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => decodePersistedGrants(raw).grants,
        catch: () => "invalid-grants-file" as const,
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<SurfaceGrant> => []),
  );

  const grantsRef = yield* Ref.make<ReadonlyArray<SurfaceGrant>>(initialGrants);
  const journalRef = yield* Ref.make<ReadonlyArray<SurfaceJournalEntry>>([]);
  const ownOriginsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const grantListeners = new Set<(grants: ReadonlyArray<SurfaceGrant>) => void>();

  const notifyGrants = (grants: ReadonlyArray<SurfaceGrant>) => {
    for (const listener of grantListeners) {
      try {
        listener(grants);
      } catch {
        // Best-effort grant change listeners.
      }
    }
  };

  const persistAlwaysGrants = Effect.fn("SurfacePolicyService.persistAlwaysGrants")(
    function* () {
      yield* persistMutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(grantsRef);
          const alwaysGrants = current.filter((grant) => grant.scope === "always");
          const content = encodePersistedGrants({ version: 1, grants: alwaysGrants });
          const tmpSuffix = yield* random.uuidV4();
          const tmpPath = `${grantsPath}.${tmpSuffix}.tmp`;
          yield* fs.makeDirectory(options.baseDir, { recursive: true });
          yield* fs.writeFileString(tmpPath, content);
          yield* fs.rename(tmpPath, grantsPath);
        }),
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning("Failed to persist surface grants.", { cause: String(cause) }),
    ),
  );

  return SurfacePolicyService.of({
    evaluate: Effect.fn("SurfacePolicyService.evaluate")(function* (input) {
      const grants = yield* Ref.get(grantsRef);
      const ownOrigins = yield* Ref.get(ownOriginsRef);
      return evaluateSurfacePolicy({ ...input, grants, ownOrigins });
    }),
    checkHardDenyUrl: Effect.fn("SurfacePolicyService.checkHardDenyUrl")(function* (url) {
      const ownOrigins = yield* Ref.get(ownOriginsRef);
      return checkHardDeny({ surface: "browser", target: url, ownOrigins });
    }),
    grant: Effect.fn("SurfacePolicyService.grant")(function* (input) {
      const normalized = normalizeSurfaceTarget(input.surface, input.target);
      const id = yield* random.uuidV4();
      const now = yield* DateTime.now;
      const entry: SurfaceGrant = {
        id,
        surface: input.surface,
        target: normalized,
        ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
        tier: input.tier,
        scope: input.scope,
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        createdAt: DateTime.formatIso(now),
      };
      const updated = yield* Ref.updateAndGet(grantsRef, (current) => {
        const filtered = current.filter(
          (existing) =>
            !(
              existing.surface === entry.surface &&
              existing.target === entry.target &&
              existing.scope === entry.scope &&
              existing.threadId === entry.threadId &&
              existing.projectId === entry.projectId
            ),
        );
        return [...filtered, entry];
      });
      if (entry.scope === "always") {
        yield* persistAlwaysGrants();
      }
      notifyGrants(updated);
      return entry;
    }),
    revoke: Effect.fn("SurfacePolicyService.revoke")(function* (grantId) {
      const outcome = yield* Ref.modify(
        grantsRef,
        (
          current,
        ): readonly [
          {
            readonly removed: boolean;
            readonly removedAlways: boolean;
            readonly updated: ReadonlyArray<SurfaceGrant>;
          },
          ReadonlyArray<SurfaceGrant>,
        ] => {
          const target = current.find((grant) => grant.id === grantId);
          if (target === undefined) {
            return [{ removed: false, removedAlways: false, updated: current }, current];
          }
          const updated = current.filter((grant) => grant.id !== grantId);
          return [{ removed: true, removedAlways: target.scope === "always", updated }, updated];
        },
      );
      if (outcome.removedAlways) {
        yield* persistAlwaysGrants();
      }
      if (outcome.removed) {
        notifyGrants(outcome.updated);
      }
      return outcome.removed;
    }),
    listGrants: Ref.get(grantsRef),
    onGrantsChange: (listener) => {
      grantListeners.add(listener);
      return () => {
        grantListeners.delete(listener);
      };
    },
    recordJournal: Effect.fn("SurfacePolicyService.recordJournal")(function* (entry) {
      const id = yield* random.uuidV4();
      const now = yield* DateTime.now;
      const full: SurfaceJournalEntry = {
        ...entry,
        id,
        timestamp: DateTime.formatIso(now),
      };
      yield* Ref.update(journalRef, (current) => {
        const next = [full, ...current];
        return next.length > MAX_JOURNAL_ENTRIES ? next.slice(0, MAX_JOURNAL_ENTRIES) : next;
      });
      return full;
    }),
    recentJournal: Effect.fn("SurfacePolicyService.recentJournal")(function* (options) {
      const entries = yield* Ref.get(journalRef);
      const filtered = entries.filter((entry) => {
        if (options?.surface !== undefined && entry.surface !== options.surface) return false;
        if (options?.threadId !== undefined && entry.threadId !== options.threadId) return false;
        return true;
      });
      return filtered.slice(0, options?.limit ?? 40);
    }),
    registerOwnOrigin: Effect.fn("SurfacePolicyService.registerOwnOrigin")(function* (origin) {
      const trimmed = origin.trim().toLowerCase();
      if (trimmed.length === 0) return;
      yield* Ref.update(ownOriginsRef, (current) => {
        if (current.has(trimmed)) return current;
        const next = new Set(current);
        next.add(trimmed);
        return next;
      });
    }),
  });
});

export const layer = Layer.effect(
  SurfacePolicyService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const service = yield* make({ baseDir: config.baseDir });
    const host = config.host?.trim();
    const port = config.port;
    yield* service.registerOwnOrigin(`http://localhost:${port}`);
    yield* service.registerOwnOrigin(`http://127.0.0.1:${port}`);
    if (host && host !== "0.0.0.0" && host !== "::") {
      yield* service.registerOwnOrigin(`http://${host}:${port}`);
    }
    return service;
  }),
);
