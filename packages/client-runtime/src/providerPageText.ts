import type { ServerProvider } from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";

import {
  missingProviderProgram,
  type ProviderInstanceEnablement,
} from "./providerInstanceSettings.ts";
import {
  getProviderInstanceSummary,
  getProviderVersionLabel,
  providerStatusTone,
} from "./providerStatus.ts";
import { providerCellState } from "./providersMatrix.ts";
import { providerVersionState } from "./providerUpdate.ts";

/**
 * The short texts of a provider's page on a phone, where a row has at most one line under its
 * title. What is longer goes behind a tap.
 */

/** Enough of a long message for one line. The whole of it belongs behind a tap. */
export const firstSentence = (text: string): string =>
  text
    .trim()
    .split("\n", 1)[0]!
    .split(/(?<=[.!?])\s/u, 1)[0]!;

export interface ProviderPageStatus {
  readonly dot: ReturnType<typeof providerStatusTone>;
  readonly text: string;
  /** What is wrong, when no other row of the page says it. */
  readonly line: string | null;
  /** All the environment says about it. */
  readonly full: string | null;
}

/** How a provider is doing, in the words the list has for it. */
export function providerPageStatus(
  provider: ServerProvider | undefined,
  enablement: ProviderInstanceEnablement,
  config: unknown,
  resolve: M = mSource,
): ProviderPageStatus {
  const state = providerCellState(provider, enablement);
  const said = provider?.message?.trim() || provider?.unavailableReason?.trim() || null;
  const enabled = enablement.enabled || enablement.mixed;
  const summary = getProviderInstanceSummary(provider, enabled, resolve);
  const text = summary.account ?? summary.headline;
  const dot = providerStatusTone(provider, enabled);
  // The Account section offers the sign-in, and the install where T3 Code can do it.
  if (
    state.kind !== "failed" ||
    provider === undefined ||
    (!provider.installed && provider.setup?.canInstall === true) ||
    providerVersionState(provider, { enabled: true, dispatching: false }).advisory?.emphasis ===
      "strong"
  ) {
    return { dot, text, line: null, full: null };
  }
  const missing = missingProviderProgram(provider, config, resolve);
  return {
    dot,
    text,
    line: provider.installed && said !== null ? firstSentence(said) : null,
    full: missing === null ? said : `${missing.title}. ${missing.detail}`.replaceAll("`", ""),
  };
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
