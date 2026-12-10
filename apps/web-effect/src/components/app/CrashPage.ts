import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { desktopBridge } from "../../lib/desktop.ts";

const MAX_ERROR_CAUSE_DEPTH = 5;

// Read before App titles the window: the report names the app and build, never a thread.
const APP_NAME = typeof document === "undefined" ? "T3 Code" : document.title;
const APP_VERSION = (import.meta.env.APP_VERSION as string | undefined) || "0.0.0";

function errorDetails(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- error report pasted into bug reports
    return "No additional error details are available.";
  }
}

/** apps/web's errorReport: only the pathname, so query tokens stay off the clipboard. */
export function crashReport(error: unknown, appName: string): string {
  const lines = [
    appName,
    `Path: ${window.location.pathname}`,
    `Time: ${new Date().toISOString()}`,
    "",
    errorDetails(error),
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    lines.push("", "Caused by:", errorDetails(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}

/** The first error a failed app carried, for the page's description and report. */
export const crashErrorOf = (cause: Cause.Cause<unknown>): unknown => Cause.squash(cause);

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * apps/web's root error view. The app that would render it has stopped, so it is drawn with
 * plain DOM in place of the app.
 */
export function renderCrashPage(root: HTMLElement, error: unknown, retry: () => void) {
  const m = messagesFor(document.documentElement.lang || undefined);
  const report = crashReport(error, `${APP_NAME} ${APP_VERSION}`);
  const message =
    (error instanceof Error && error.message.trim()) ||
    (typeof error === "string" && error.trim()) ||
    m(msg("An unexpected error occurred."));
  const restoreBundledFrontend = desktopBridge?.isCustomFrontend?.()
    ? desktopBridge.restoreBundledFrontend
    : undefined;

  const page = element("main", "flex min-h-dvh items-center justify-center bg-background p-6");
  const card = element("div", "w-full max-w-xl text-foreground");
  card.append(
    element("h1", "text-lg font-medium", m(msg("Something went wrong."))),
    element("p", "mt-1 text-sm text-muted-foreground", message),
  );

  const actions = element("div", "mt-5 flex flex-wrap gap-2");
  const button = (label: string, onClick: (target: HTMLButtonElement) => void, primary = false) => {
    const node = element(
      "button",
      primary
        ? "inline-flex h-8 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground"
        : "inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-sm font-medium",
      label,
    );
    node.type = "button";
    node.addEventListener("click", () => onClick(node));
    return node;
  };
  actions.append(
    // apps/web's Try again re-runs the app in place; Reload app loads the page again.
    button(m(msg("Try again")), retry, true),
    button(m(msg("Reload app")), () => window.location.reload()),
    ...(restoreBundledFrontend === undefined
      ? []
      : [button(m(msg("Use bundled frontend")), () => void restoreBundledFrontend())]),
    button(m(msg("Copy error")), (target) => {
      void navigator.clipboard?.writeText(report).then(
        () => {
          target.textContent = m(msg("Copied"));
        },
        () => undefined,
      );
    }),
  );

  const details = element(
    "div",
    "mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55",
  );
  details.append(
    element("p", "px-3 py-1.5 text-xs font-medium text-muted-foreground", m(msg("Error report"))),
    element(
      "pre",
      "max-h-64 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/85",
      report,
    ),
  );

  card.append(actions, details);
  page.append(card);
  root.replaceChildren(page);
}
