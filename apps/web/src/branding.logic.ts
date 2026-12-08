import type { ManagedPolicyUi } from "@t3tools/contracts";

const NIGHTLY_SERVER_VERSION_PATTERN = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/;

export function formatAppDisplayName(input: {
  readonly baseName: string;
  readonly stageLabel: string;
}): string {
  if (input.stageLabel.trim().toLowerCase() === "latest") {
    return input.baseName;
  }

  return `${input.baseName} (${input.stageLabel})`;
}

export const BUILT_IN_FAVICON_HREF = "/favicon.ico";

/** A policy's `ui.appName` and `ui.logoUrl` replace the built-in name and favicon while it applies. */
export function resolvePolicyBranding(
  ui: ManagedPolicyUi | undefined,
  builtInDisplayName: string,
): { readonly displayName: string; readonly logoUrl: string | null; readonly faviconHref: string } {
  return {
    displayName: ui?.appName ?? builtInDisplayName,
    logoUrl: ui?.logoUrl ?? null,
    faviconHref: ui?.logoUrl ?? BUILT_IN_FAVICON_HREF,
  };
}

/**
 * Picks the sidebar logo for light vs dark surfaces (dark mode or stage artwork backdrop).
 * Uses `ui.darkLogoUrl` when supplied; otherwise inverts `ui.logoUrl` on dark surfaces only when
 * `ui.monochromeLogo` is set so full-color logos stay untouched.
 */
export function resolveSidebarLogo(
  ui: ManagedPolicyUi | undefined,
  darkSurface: boolean,
): { readonly src: string; readonly invert: boolean } | null {
  if (darkSurface) {
    if (ui?.darkLogoUrl !== undefined) return { src: ui.darkLogoUrl, invert: false };
    if (ui?.logoUrl !== undefined) {
      return { src: ui.logoUrl, invert: ui.monochromeLogo === true };
    }
    return null;
  }
  const src = ui?.logoUrl ?? ui?.darkLogoUrl;
  return src === undefined ? null : { src, invert: false };
}

export function resolveHostedAppChannelLabel(channel: string | null | undefined): string | null {
  const normalized = channel?.trim().toLowerCase();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
  return normalized === "nightly" ? "Nightly" : normalized === "latest" ? "Latest" : null;
}

/** Stage label of a web build. vite.config.ts stamps it into index.html's title too. */
export function resolveWebAppStageLabel(input: {
  readonly hostedAppChannel: string | null | undefined;
  readonly development: boolean;
}): string {
  return (
    // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
    resolveHostedAppChannelLabel(input.hostedAppChannel) ?? (input.development ? "Dev" : "Beta")
  );
}

export function resolveServerBackedAppStageLabel(input: {
  readonly primaryServerVersion: string | null | undefined;
  readonly fallbackStageLabel: string;
}): string {
  return input.primaryServerVersion &&
    NIGHTLY_SERVER_VERSION_PATTERN.test(input.primaryServerVersion)
    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel name, part of the product name
      "Nightly"
    : input.fallbackStageLabel;
}

export function resolveServerBackedAppDisplayName(input: {
  readonly baseName: string;
  readonly fallbackDisplayName: string;
  readonly fallbackStageLabel: string;
  readonly primaryServerVersion: string | null | undefined;
}): string {
  const stageLabel = resolveServerBackedAppStageLabel({
    primaryServerVersion: input.primaryServerVersion,
    fallbackStageLabel: input.fallbackStageLabel,
  });

  return stageLabel === input.fallbackStageLabel
    ? input.fallbackDisplayName
    : formatAppDisplayName({ baseName: input.baseName, stageLabel });
}

/**
 * Names the open thread: `project / thread` on desktop, where the OS already
 * shows the app, with the app name appended in browser tabs.
 */
export function resolveWindowTitle(input: {
  readonly appDisplayName: string;
  readonly projectTitle: string | null;
  readonly threadTitle: string | null;
  /** The screen reader title: status, then thread, then project, since a screen reader reads from the start. */
  readonly screenReader?: { readonly threadStatus: string | null };
  readonly desktop: boolean;
}): string {
  const threadTitle = input.threadTitle?.trim() ?? "";
  const status = input.screenReader?.threadStatus;
  if (threadTitle === "") {
    return status ? `${status}: ${input.appDisplayName}` : input.appDisplayName;
  }

  const projectTitle = input.projectTitle?.trim() ?? "";
  const context =
    projectTitle === ""
      ? threadTitle
      : input.screenReader
        ? `${threadTitle} - ${projectTitle}`
        : `${projectTitle} / ${threadTitle}`;
  const title = status ? `${status}: ${context}` : context;
  return input.desktop ? title : `${title} - ${input.appDisplayName}`;
}
