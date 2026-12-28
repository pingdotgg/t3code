import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BrowserLinkTarget } from "@t3tools/contracts/settings";

import { resolveLinkTarget } from "~/browser/browserLinkTarget";
import { isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { sanitizeOpenUiUrl } from "./openUiUrl";

/** The markdown external-link machinery, as ChatMarkdown already has it for its own anchors. */
export interface OpenUiLinkHost {
  readonly preference: BrowserLinkTarget;
  readonly canOpenInPreview: boolean;
  readonly openExternal: (url: string) => unknown;
  readonly openInPreview: (url: string) => Promise<AtomCommandResult<unknown, unknown>>;
}

export interface OpenUiClickModifiers {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly button: number;
}

export const OPENUI_NO_MODIFIERS: OpenUiClickModifiers = {
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  button: 0,
};

/**
 * Opens a model-written link the way a markdown link opens, honoring the user's link target
 * preference. Only ever called from a click; the URL is checked again here, at the sink.
 */
export async function openOpenUiLink(
  host: OpenUiLinkHost,
  rawUrl: string,
  event: OpenUiClickModifiers,
): Promise<void> {
  const url = sanitizeOpenUiUrl(rawUrl);
  if (url === null) return;
  const target = resolveLinkTarget({
    url,
    event,
    preference: host.preference,
    canOpenInApp: host.canOpenInPreview,
  });
  if (target !== "app") {
    await host.openExternal(url);
    return;
  }
  const result = await host.openInPreview(url);
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  if (isBrowserSettingsReadError(squashAtomCommandFailure(result))) return;
  await host.openExternal(url);
}
