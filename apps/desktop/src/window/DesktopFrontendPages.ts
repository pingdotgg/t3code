import { getLocale, msg } from "gt-i18n";

import type { CustomFrontendSource } from "../app/DesktopCustomFrontend.ts";
import { m } from "../i18n/messages.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import styles from "./frontend.css?raw";
import pickerTemplate from "./frontendPicker.html?raw";
import unavailableTemplate from "./frontendUnavailable.html?raw";

export const PICKER_ORIGIN = "https://frontend-picker.invalid";
export const GUIDE =
  "https://github.com/prnvtripathi/navcode/blob/main/docs/user/custom-frontends.md";
export const TERMS = "https://github.com/prnvtripathi/navcode/blob/main/LICENSE";

export function pickerHtml(source: string, error?: string) {
  return renderHtml(pickerTemplate, {
    locale: escapeHtml(getLocale()),
    origin: PICKER_ORIGIN,
    styles,
    source: escapeHtml(source),
    invalid: String(!!error),
    describedby: error ? 'aria-describedby="error"' : "",
    error: error ? `<p class="error" id="error" role="alert">${escapeHtml(error)}</p>` : "",
    terms: TERMS,
    guide: GUIDE,
    title: escapeHtml(m(msg("Custom frontend"))),
    description: escapeHtml(
      m(msg("T3 Code will load this frontend at startup. Switch back anytime from View.")),
    ),
    label: escapeHtml(m(msg("Development server URL or build folder"))),
    browse: escapeHtml(m(msg("Browse…"))),
    warning: escapeHtml(m(msg("Only use code you trust."))),
    permissions: escapeHtml(
      m(
        msg(
          "This frontend and future edits can access your connected environments and run commands with your permissions.",
        ),
      ),
    ),
    liability: escapeHtml(m(msg("Use at your own risk. This software comes with no warranty."))),
    termsLabel: escapeHtml(m(msg("Terms of Service"))),
    guideLabel: escapeHtml(m(msg("Custom frontend guide"))),
    cancel: escapeHtml(m(msg("Cancel"))),
    confirm: escapeHtml(m(msg("Trust and Use"))),
  });
}

/** Shown instead of a blank window, so a stopped dev server or missing build always has a way out. */
export function unavailableHtml(source: CustomFrontendSource) {
  const location = "targetOrigin" in source ? source.targetOrigin.origin : source.assetDirectory;
  const title = escapeHtml(m(msg("Custom frontend unavailable")));
  const detail =
    "targetOrigin" in source
      ? m(msg("Check the dev server, then try again."))
      : m(msg("Build the web app into this folder. The window reloads when index.html appears."));
  return renderHtml(unavailableTemplate, {
    locale: escapeHtml(getLocale()),
    styles,
    title,
    detail: escapeHtml(detail),
    location: escapeHtml(location),
    retry: escapeHtml(m(msg("Try again"))),
    restore: escapeHtml(m(msg("Use bundled frontend"))),
  });
}
