import type { ServerProvider } from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";
import { getProviderVersionLabel, providerStatusTone } from "./providerStatus.ts";
import { providerVersionState } from "./providerUpdate.ts";

export interface ProviderPageStatus {
  readonly dot: ReturnType<typeof providerStatusTone>;
  readonly text: string;
  /** What is wrong, when no other row of the page says it. */
  readonly line: string | null;
  /** All the environment says about it. */
  readonly full: string | null;
}

export interface ProviderVersionRow {
  readonly label: string;
  readonly does:
    | { readonly kind: "update"; readonly targetVersion?: string }
    | { readonly kind: "copy"; readonly command: string }
    /** Nothing can be done from here; `text` explains it behind a tap. */
    | { readonly kind: "explain"; readonly text: string };
  readonly isUpdating: boolean;
  /** Why the last update did not finish. */
  readonly failure: string | null;
  readonly footer: string | null;
}

const COMPATIBILITY_REASONS = {
  graceful: msg("The installed version has limited support."),
  unsupported: msg("The installed version isn't supported."),
  broken: msg("The installed version is known to be broken."),
} as const;

/** The one row that updates or fixes a provider's version, or null when it is fine as it is. */
export function providerVersionRow(
  provider: ServerProvider,
  {
    enabled,
    locked,
    dispatching,
    error,
    environment,
  }: {
    readonly enabled: boolean;
    /** This session, or the selected project, can't change the provider. */
    readonly locked: boolean;
    readonly dispatching: boolean;
    /** Why the request itself failed. */
    readonly error: string | null;
    readonly environment: string;
  },
  resolve: M = mSource,
): ProviderVersionRow | null {
  const version = providerVersionState(provider, { enabled, dispatching }, resolve);
  const { advisory, isUpdating, isReinstall, run } = version;
  const failure = isUpdating ? null : (error ?? version.problem);
  if (isUpdating) {
    return {
      label: resolve(msg("Updating…")),
      does: { kind: "update" },
      isUpdating,
      failure,
      footer: null,
    };
  }
  // One that is off isn't used, so its version doesn't matter yet.
  if (advisory === null || !provider.enabled) return null;
  const compatibility = enabled ? provider.compatibilityAdvisory?.status : undefined;
  const reason = isReinstall
    ? msg("Its installation is missing files.")
    : compatibility === "graceful" || compatibility === "unsupported" || compatibility === "broken"
      ? COMPATIBILITY_REASONS[compatibility]
      : null;
  const footer = (...parts: ReadonlyArray<Parameters<M>[0] | null>) =>
    parts.flatMap((part) => (part === null ? [] : [resolve(part)])).join(" ") || null;
  if (run !== null && !locked) {
    const latest = getProviderVersionLabel(provider.versionAdvisory?.latestVersion);
    return {
      label:
        run.targetVersion !== undefined || isReinstall || latest === null
          ? run.label
          : resolve(msg`Update to ${{ version: latest }}`),
      does: {
        kind: "update",
        ...(run.targetVersion === undefined ? {} : { targetVersion: run.targetVersion }),
      },
      isUpdating,
      failure,
      footer: footer(reason),
    };
  }
  return run === null && advisory.updateCommand !== null
    ? {
        label: resolve(msg("Copy update command")),
        does: { kind: "copy", command: advisory.updateCommand },
        isUpdating,
        failure,
        footer: footer(reason, msg`Run it on ${{ environment }}.`),
      }
    : {
        label: advisory.title,
        does: { kind: "explain", text: advisory.detail ?? advisory.title },
        isUpdating,
        failure,
        footer: null,
      };
}
