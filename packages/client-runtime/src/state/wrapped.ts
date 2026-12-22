import {
  AuthDiagnosticsReadScope,
  AuthProvidersManageScope,
  sessionGrantsScope,
  type EnvironmentId,
  type WrappedSummary,
  type WrappedSummaryInput,
} from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import {
  mergeWrappedSummaries,
  type EnvironmentWrapped,
  type WrappedMergedSummary,
} from "@t3tools/shared/wrappedMerge";
import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { msg } from "gt-i18n";
import { Atom } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery } from "./runtime.ts";
import { unansweredUsageAccessRequests, type UsageAccessPrompt } from "./usageAccess.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly hasError: boolean;
  readonly summary: WrappedSummary | null;
}

const byShortLabel = (a: { readonly label: string }, b: { readonly label: string }) =>
  a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label);

/** Deduplicate environments by normalized label, preferring ready > connected > offline. */
export function deduplicateWrappedEnvironments<
  T extends Pick<EnvironmentWrappedStatus, "label" | "isConnected" | "summary">,
>(environments: readonly T[]): readonly T[] {
  const rank = (env: T) => (env.summary !== null ? 3 : env.isConnected ? 2 : 1);
  const byLabel = new Map<string, T>();
  for (const env of environments) {
    const key = env.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || rank(env) > rank(existing)) {
      byLabel.set(key, env);
    }
  }
  return Array.from(byLabel.values()).sort(byShortLabel);
}

/** The account's T3 Connect machines this device can still add: one per name, none already listed. */
export function connectableWrappedEnvironments(
  saved: readonly Pick<EnvironmentWrappedStatus, "environmentId" | "label">[],
  discovered: Iterable<{ readonly environment: RelayClientEnvironmentRecord }>,
): readonly RelayClientEnvironmentRecord[] {
  const savedIds = new Set(saved.map((env) => env.environmentId));
  const labels = new Set(saved.map((env) => env.label.trim().toLowerCase()));
  const connectable: RelayClientEnvironmentRecord[] = [];
  for (const { environment } of discovered) {
    const label = environment.label.trim().toLowerCase();
    if (savedIds.has(environment.environmentId) || labels.has(label)) continue;
    labels.add(label);
    connectable.push(environment);
  }
  return connectable.sort(byShortLabel);
}

export const wrappedUsageIntro = msg(
  "Allow usage access to see your top models, token counts and estimated costs in Wrapped. Skip to see only the stats already available.",
);

function escapeInlineScript(value: string): string {
  return value.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--");
}

/** The generated Wrapped page as one HTML document, for a mobile app's web view. */
export function wrappedWebDocument(input: {
  readonly bundle: {
    readonly js: string;
    readonly css: string;
    readonly translations: Readonly<Record<string, string>>;
  };
  readonly model: WrappedStoryModel;
  /** The whole story, or the share card alone. */
  readonly view: "story" | "card";
  readonly appearance: "light" | "dark";
  readonly locale: string;
  readonly background: string;
  readonly insets?: { readonly top: number; readonly bottom: number };
}): string {
  const globals = {
    __WRAPPED_VIEW__: input.view,
    __WRAPPED_MODEL__: input.model,
    __WRAPPED_INSETS__: input.insets ?? { top: 0, bottom: 0 },
    __WRAPPED_APPEARANCE__: input.appearance,
    __WRAPPED_LOCALE__: input.locale,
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
    window.onerror=function(m,s,l,c,e){document.body.style.cssText='color:#fff;padding:48px 16px;font:12px monospace;white-space:pre-wrap';document.body.textContent='ERR: '+m+'\\n'+(e&&e.stack||'');};
    Object.assign(window,${escapeInlineScript(JSON.stringify(globals))},{__WRAPPED_TRANSLATIONS__:${escapeInlineScript(translations)}});
  </script>
  <script>${escapeInlineScript(input.bundle.js)}</script>
</body>
</html>`;
}

export interface WrappedPlayback {
  readonly summary: WrappedMergedSummary;
  readonly prompts: readonly UsageAccessPrompt[];
  readonly continueWith: (grants: ReadonlySet<EnvironmentId>) => Promise<WrappedPlayback>;
}

function settled(summary: WrappedSummary) {
  return (
    summary.usage.status !== "provisional" &&
    !summary.usage.sources.some((source) => source.refreshing === true)
  );
}

export interface WrappedView {
  readonly playback: WrappedPlayback | null;
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
}

export function createWrappedViewAtom(options: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: ReturnType<typeof createEnvironmentSessionAtoms>["sessionStateAtom"];
  readonly server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "wrappedSummary" | "configValueAtom"
  >;
}) {
  const byKey = Atom.family((key: string) => {
    const input = JSON.parse(key) as WrappedSummaryInput;
    return Atom.make((get): WrappedView => {
      const registry = get.registry;
      const prompts: UsageAccessPrompt[] = [];
      const environments: EnvironmentWrappedStatus[] = [];
      const ready: EnvironmentWrapped[] = [];
      for (const [environmentId, presentation] of get(options.presentationsAtom)) {
        const label = presentation.entry.target.label;
        const isConnected = presentation.connection.phase === "connected";
        const session = isConnected ? get(options.sessionStateAtom(environmentId)) : null;
        const canReadDiagnostics =
          session?._tag === "Success" &&
          sessionGrantsScope(session.value, AuthDiagnosticsReadScope);
        const result = canReadDiagnostics
          ? get(options.server.wrappedSummary({ environmentId, input }))
          : null;
        // A manual retry starts at "connecting". Background backoff can last indefinitely.
        const isPending =
          (presentation.connection.phase === "connecting" &&
            presentation.serverConfig?.environment.alwaysOn !== false) ||
          session?._tag === "Initial" ||
          session?.waiting === true ||
          result?._tag === "Initial" ||
          result?.waiting === true;
        const summary =
          !isPending && result?._tag === "Success" && settled(result.value) ? result.value : null;
        if (summary !== null) {
          ready.push({ environmentId, label, summary });
          if (summary.usage.accessRequests.length > 0) {
            const requests = unansweredUsageAccessRequests({
              canAnswer:
                session?._tag === "Success" &&
                sessionGrantsScope(session.value, AuthProvidersManageScope),
              summary: summary.usage,
              config: get(options.server.configValueAtom(environmentId)),
            });
            for (const { instanceId, driver } of requests) {
              prompts.push({ environmentId, environmentLabel: label, instanceId, driver });
            }
          }
        }
        environments.push({
          environmentId,
          label,
          isPending,
          isConnected,
          canReadDiagnostics,
          hasError: isConnected && !isPending && summary === null,
          summary,
        });
      }

      const isPending = environments.some((env) => env.isPending);
      if (isPending || ready.length === 0) return { environments, isPending, playback: null };
      const summary = mergeWrappedSummaries(ready, input.year, input.timeZone);
      const playback: WrappedPlayback = {
        summary,
        prompts,
        async continueWith(grants) {
          if (grants.size === 0) return { ...playback, prompts: [] };
          const refreshed = await Promise.all(
            ready.map(async (entry) => {
              if (!grants.has(entry.environmentId)) return entry;
              const query = options.server.wrappedSummary({
                environmentId: entry.environmentId,
                input,
              });
              const result = await executeAtomQuery(registry, query, {
                refresh: true,
                reportFailure: false,
              });
              if (
                result._tag !== "Success" ||
                !settled(result.value) ||
                result.value.usage.status === "unavailable"
              )
                return entry;
              return { ...entry, summary: result.value };
            }),
          );
          return {
            ...playback,
            prompts: [],
            summary: mergeWrappedSummaries(refreshed, input.year, input.timeZone),
          };
        },
      };
      return { environments, isPending, playback };
    }).pipe(Atom.withLabel(`wrapped:${key}`));
  });
  return (year: number, timeZone: string) =>
    byKey(JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput));
}
