import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import {
  type WrappedMachineSource,
  wrappedMachines,
  wrappedSpendSince,
} from "@t3tools/shared/wrappedMachines";
import {
  buildWrappedReport,
  WRAPPED_MIN_PROMPTS,
  type WrappedReport,
} from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type createServerEnvironmentAtoms, isUnknownRequestTag } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import {
  type UsageAccessConfig,
  type UsageAccessPrompt,
  unansweredUsageAccessRequests,
} from "./usageAccess.ts";

export interface WrappedAtomOptions {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: ReturnType<typeof createEnvironmentSessionAtoms>["sessionStateAtom"];
  readonly server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "configValueAtom" | "usageSummary" | "wrappedHistory"
  >;
}

type SessionState = Atom.Type<ReturnType<WrappedAtomOptions["sessionStateAtom"]>>;

const canReadWrapped = (session: Extract<SessionState, { readonly _tag: "Success" }>) =>
  sessionGrantsScope(session.value, AuthDiagnosticsReadScope) &&
  sessionGrantsScope(session.value, AuthOrchestrationReadScope);

/**
 * What a machine can add to Wrapped. `outdated` runs a T3 Code from before Wrapped, and `denied`
 * is connected without permission to read its history.
 */
export type WrappedMachineStatus =
  | "ready"
  | "loading"
  | "offline"
  | "outdated"
  | "denied"
  | "failed";

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: WrappedMachineStatus;
}

/** The phones' start page. It is a slide, so it has one look in light and dark mode. */
export const WRAPPED_START = {
  bg: "#D5C4FF",
  water: "#C6B1FA",
  ink: "#1C1036",
  dim: "rgba(28,16,54,0.68)",
  accent: "#3B1A9E",
} as const;

/** The view box of `T3_WORDMARK_PATH`'s glyphs. */
export const T3_WORDMARK_VIEW_BOX = "15.5309 37 94.3941 56.96";

export const T3_WORDMARK_PATH =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";

const STATUS_ORDER = ["ready", "loading", "outdated", "denied", "failed", "offline"] as const;

const byShortLabel = (a: { readonly label: string }, b: { readonly label: string }) =>
  a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label);

/** One row per machine name. A machine saved twice shows its better connection. */
export function deduplicateWrappedEnvironments<
  T extends Pick<EnvironmentWrappedStatus, "label" | "status">,
>(environments: readonly T[]): readonly T[] {
  const byLabel = new Map<string, T>();
  for (const env of environments) {
    const key = env.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || STATUS_ORDER.indexOf(env.status) < STATUS_ORDER.indexOf(existing.status)) {
      byLabel.set(key, env);
    }
  }
  return Array.from(byLabel.values()).sort(byShortLabel);
}

/** The account's T3 Connect machines this device can still add: one per name, none already reachable. */
export function connectableWrappedEnvironments<
  T extends Pick<RelayClientEnvironmentRecord, "environmentId" | "label">,
>(
  saved: readonly EnvironmentWrappedStatus[],
  discovered: Iterable<{ readonly environment: T }>,
): readonly T[] {
  const savedIds = new Set(saved.map((env) => env.environmentId));
  const labels = new Set(
    saved.flatMap((env) => (env.status === "offline" ? [] : [env.label.trim().toLowerCase()])),
  );
  const connectable: T[] = [];
  for (const { environment } of discovered) {
    const label = environment.label.trim().toLowerCase();
    if (savedIds.has(environment.environmentId) || labels.has(label)) continue;
    labels.add(label);
    connectable.push(environment);
  }
  return connectable.sort(byShortLabel);
}

/** Model names come from other machines, so no JSON may close its script or open another. */
const inlineJson = (json: string) => json.replaceAll("<", "\\u003c");

const inlineScript = (js: string) => js.replace(/<(\/script|!--)/gi, "<\\$1");

/** The generated Wrapped page as one HTML document, for a mobile app's web view. */
export function wrappedWebDocument(input: {
  readonly bundle: {
    readonly js: string;
    readonly css: string;
    readonly translations: Readonly<Record<string, string>>;
  };
  readonly report: WrappedReport;
  readonly appearance: "light" | "dark";
  readonly locale: string;
  readonly background: string;
  readonly insets?: { readonly top: number; readonly bottom: number };
  /** The app can put the card in the photo library, where its web view cannot copy an image. */
  readonly savesImages?: boolean;
}): string {
  const globals = {
    __WRAPPED_REPORT__: input.report,
    __WRAPPED_INSETS__: input.insets ?? { top: 0, bottom: 0 },
    __WRAPPED_APPEARANCE__: input.appearance,
    __WRAPPED_LOCALE__: input.locale,
    __WRAPPED_SAVES__: input.savesImages === true,
  };
  const translations = input.bundle.translations[input.locale] ?? "{}";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- page markup, not copy
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
  <style>
    html,body,#root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${input.background};-webkit-user-select:none;user-select:none}
  </style>
  <style>${input.bundle.css}</style>
</head>
<body>
  <div id="root"></div>
  <script>
    Object.assign(window,${inlineJson(JSON.stringify(globals))},{__WRAPPED_TRANSLATIONS__:${inlineJson(translations)}});
  </script>
  <script>${inlineScript(input.bundle.js)}</script>
</body>
</html>`;
}

export interface WrappedView {
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
  /** A machine is still being read. The story can start without it once `isPending` ends. */
  readonly isLoading: boolean;
  /** Everything the ready machines know, as one year. Null while `isPending`. */
  readonly report: WrappedReport | null;
  /** Agents that wait for permission before their spend outside T3 Code can count. */
  readonly accessPrompts: ReadonlyArray<UsageAccessPrompt>;
}

/** How long the start page waits for every machine before it offers to start without the rest. */
const PATIENCE = "5 seconds";

/** A first scan of every agent's history can take minutes. The story starts without it after this. */
const USAGE_PATIENCE = "8 seconds";

const LAST_AT = Date.parse(WRAPPED_UNTIL) - 1;
const utcDay = (at: number) => UsageDay.make(DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at)));

/** The usage window Wrapped compares with: T3 Code's own spend starts and ends on UTC days. */
export const wrappedUsageInput = (since: number): UsageSummaryInput => ({
  sinceDay: utcDay(since),
  untilDay: utcDay(LAST_AT),
  timeZone: "UTC",
});

/**
 * When the Spend slide can compare with every tool: the time T3 Code first stored a turn's cost,
 * once the year has a story and a Spend slide. Null when there is nothing to ask permission for.
 */
export const wrappedUsageSince = (
  report: WrappedReport | null,
  histories: ReadonlyArray<WrappedMachineSource["history"]>,
): number | null =>
  report?.spend && report.prompts >= WRAPPED_MIN_PROMPTS ? wrappedSpendSince(histories) : null;

/** A machine's session once it answered: whether it may read the year, and answer for usage. */
export interface WrappedSessionGrants {
  readonly canRead: boolean;
  readonly canAnswer: boolean;
}

/** Whether a ready machine's usage is read. Servers that old read every agent's history without asking. */
export const readsWrappedUsage = (
  source: WrappedMachineSource,
  session: WrappedSessionGrants | null,
): boolean => source.history.fromThreads !== 1 && (session === null || session.canRead);

/** One ready machine with what its usage read says. */
export interface WrappedUsageRead {
  readonly source: WrappedMachineSource;
  /** Null while the session has not answered, as when the machine is offline. */
  readonly session: WrappedSessionGrants | null;
  /** The read of `wrappedUsageInput`; null when not read. A machine offline answers what was saved. */
  readonly usage: { readonly summary: UsageSummary | null; readonly reading: boolean } | null;
  readonly config: UsageAccessConfig | null;
}

/**
 * Each machine's spend in every tool: its usage once a scan is whole, the agents still to ask
 * about, and the machines still being counted.
 */
export function countWrappedUsage(reads: ReadonlyArray<WrappedUsageRead>): {
  readonly sources: ReadonlyArray<WrappedMachineSource>;
  readonly accessPrompts: ReadonlyArray<UsageAccessPrompt>;
  readonly counting: ReadonlySet<EnvironmentId>;
} {
  const accessPrompts: UsageAccessPrompt[] = [];
  const counting = new Set<EnvironmentId>();
  const usageOf = ({ source, session, usage, config }: WrappedUsageRead): UsageSummary | null => {
    const { environmentId, label } = source;
    if (!readsWrappedUsage(source, session) || usage === null) return null;
    if (session !== null && usage.reading) counting.add(environmentId);
    if (usage.summary === null) return null;
    const isScanning = usage.summary.sources.some(({ refreshing }) => refreshing);
    if (isScanning) counting.add(environmentId);
    for (const { instanceId, driver } of unansweredUsageAccessRequests({
      canAnswer: session?.canAnswer === true,
      summary: usage.summary,
      config,
    })) {
      accessPrompts.push({ environmentId, environmentLabel: label, instanceId, driver });
    }
    // Half a scan would make T3 Code's share look too large.
    return isScanning ? null : usage.summary;
  };
  const sources = reads.map((read) => {
    const { environmentId } = read.source;
    const { config } = read;
    const usage = usageOf(read);
    return {
      ...read.source,
      usage,
      hasUnreadAgents:
        accessPrompts.some((prompt) => prompt.environmentId === environmentId) ||
        config?.providers.some(
          ({ instanceId, enabled }) =>
            enabled && config.settings.providerInstances[instanceId]?.usageAccess === "denied",
        ) === true,
    };
  });
  return { sources, accessPrompts, counting };
}

export function createWrappedViewAtom(options: WrappedAtomOptions) {
  return Atom.family((timeZone: string) => {
    // Adding up a year takes over 100 ms with many machines, and this atom follows every
    // connection, setting and usage update of each one.
    let built: {
      readonly histories: ReadonlyArray<WrappedMachineSource["history"]>;
      readonly report: WrappedReport;
    } | null = null;
    const buildReport = (histories: ReadonlyArray<WrappedMachineSource["history"]>) => {
      if (
        built?.histories.length !== histories.length ||
        histories.some((history, index) => history !== built?.histories[index])
      ) {
        built = { histories, report: buildWrappedReport(histories, timeZone) };
      }
      return built.report;
    };
    const patienceAtom = Atom.make(Effect.sleep(PATIENCE));
    // An answer starts a new scan, so each number of open questions has its own wait.
    const usagePatienceAtom = Atom.family((_openQuestions: number) =>
      Atom.make(Effect.sleep(USAGE_PATIENCE)),
    );
    return Atom.make((get): WrappedView => {
      const sources: WrappedMachineSource[] = [];
      const read = (
        environmentId: EnvironmentId,
        { connection, entry, serverConfig }: EnvironmentPresentation,
      ): WrappedMachineStatus => {
        const { label } = entry.target;
        const isConnected = connection.phase === "connected";
        const session = isConnected ? get(options.sessionStateAtom(environmentId)) : null;
        if (session?._tag === "Success" && !canReadWrapped(session)) return "denied";
        // A saved year answers at once, also for a machine that is offline now.
        const result = get(options.server.wrappedHistory({ environmentId, input: {} }));
        // Reading it again can fail, and the saved year is still good then.
        const history = Option.getOrNull(AsyncResult.value(result));
        if (history !== null) {
          sources.push({
            environmentId,
            label,
            kind: resolveEnvironmentMachineKind(serverConfig),
            history,
            usage: null,
            hasUnreadAgents: false,
          });
          // The story keeps the report it starts with, so a year with only UTC days waits for the
          // read that replaces it.
          const isReplacing =
            session !== null &&
            session._tag !== "Failure" &&
            result.waiting &&
            history.spend !== undefined &&
            history.spend.byQuarterHour === undefined;
          return isReplacing ? "loading" : "ready";
        }
        if (session === null) {
          // A manual retry starts at "connecting". Background backoff can last indefinitely.
          return connection.phase === "connecting" && serverConfig?.environment.alwaysOn !== false
            ? "loading"
            : "offline";
        }
        if (session._tag === "Initial") return "loading";
        if (session._tag !== "Success") return "failed";
        if (result._tag !== "Failure" || result.waiting) return "loading";
        return isUnknownRequestTag(result.cause) ? "outdated" : "failed";
      };
      const environments = Array.from(
        get(options.presentationsAtom),
        ([environmentId, presentation]): EnvironmentWrappedStatus => ({
          environmentId,
          label: presentation.entry.target.label,
          status: read(environmentId, presentation),
        }),
      );
      const isReading =
        environments.some(({ status }) => status === "loading") &&
        (sources.length === 0 || get(patienceAtom)._tag !== "Success");
      const report =
        isReading || sources.length === 0
          ? null
          : buildReport(sources.map(({ history }) => history));
      const since = wrappedUsageSince(
        report,
        sources.map(({ history }) => history),
      );
      const sessionGrants = (environmentId: EnvironmentId): WrappedSessionGrants | null => {
        const session = get(options.sessionStateAtom(environmentId));
        return session._tag === "Success"
          ? {
              canRead: canReadWrapped(session),
              canAnswer: sessionGrantsScope(session.value, AuthProvidersManageScope),
            }
          : null;
      };
      const {
        sources: counted,
        accessPrompts,
        counting,
      } = since === null
        ? { sources, accessPrompts: [], counting: new Set<EnvironmentId>() }
        : countWrappedUsage(
            sources.map((source) => {
              const { environmentId } = source;
              const session = sessionGrants(environmentId);
              const result = readsWrappedUsage(source, session)
                ? get(
                    options.server.usageSummary({
                      environmentId,
                      input: wrappedUsageInput(since),
                    }),
                  )
                : null;
              return {
                source,
                session,
                config: get(options.server.configValueAtom(environmentId)),
                usage:
                  result === null
                    ? null
                    : {
                        summary: result._tag === "Success" ? result.value : null,
                        reading: result._tag === "Initial" || result.waiting,
                      },
              };
            }),
          );
      const isPending =
        isReading ||
        (counting.size > 0 && get(usagePatienceAtom(accessPrompts.length))._tag !== "Success");
      const machines = wrappedMachines(counted);
      const shown = environments.map((env): EnvironmentWrappedStatus =>
        counting.has(env.environmentId) ? { ...env, status: "loading" } : env,
      );
      return {
        environments: shown,
        isPending,
        isLoading: shown.some(({ status }) => status === "loading"),
        accessPrompts,
        report:
          isPending || report === null ? null : { ...report, ...(machines ? { machines } : {}) },
      };
    }).pipe(Atom.withLabel(`wrapped:${timeZone}`));
  });
}
