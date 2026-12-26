import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { Button, LinkButton } from "../../ui/index.ts";

// apps/web's previewConstants.ts: Chromium's net error names, in words.
const PREVIEW_ERROR_CODE_MESSAGES: Readonly<Record<string, string>> = {
  ERR_NAME_NOT_RESOLVED: msg("DNS address could not be found"),
  ERR_NAME_RESOLUTION_FAILED: msg("DNS address could not be found"),
  ERR_CONNECTION_REFUSED: msg("Connection refused"),
  // Another environment's localhost tab, when its tunnel or the port on that machine is unreachable.
  ERR_SOCKS_CONNECTION_FAILED: msg("Could not reach this port on the environment"),
  ERR_CONNECTION_RESET: msg("Connection was reset"),
  ERR_CONNECTION_CLOSED: msg("Connection was closed"),
  ERR_CONNECTION_TIMED_OUT: msg("Connection timed out"),
  ERR_INTERNET_DISCONNECTED: msg("No internet connection"),
  ERR_TIMED_OUT: msg("Connection timed out"),
  ERR_CERT_AUTHORITY_INVALID: msg("Certificate authority is not trusted"),
  ERR_CERT_COMMON_NAME_INVALID: msg("Certificate hostname mismatch"),
  ERR_CERT_DATE_INVALID: msg("Certificate is expired or not yet valid"),
  ERR_TOO_MANY_REDIRECTS: msg("Too many redirects"),
};

/** apps/web's describePreviewError: the friendly name of a net error, else its own text. */
export function describePreviewError(description: string, m: M): string {
  const friendly = PREVIEW_ERROR_CODE_MESSAGES[description];
  if (friendly !== undefined) return m(friendly);
  if (description.length > 0) return description;
  return m(msg("Network error"));
}

const safeHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

// apps/web's ErrorIcon: a page struck through, drawn as a mask so it takes the text colour.
const ERROR_ICON_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' fill='none' stroke='black' stroke-width='2.5'><path d='M16 12 L48 12 L48 52 L16 52 Z'/><path d='M22 22 L42 22 M22 30 L36 30 M22 38 L40 38' stroke-linecap='round'/><path d='M52 8 L12 56' stroke-linecap='round'/></svg>",
)}")`;

const errorIcon = <Msg>(h: Html.H<Msg>) =>
  h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      `background-color:currentColor;mask-image:${ERROR_ICON_MASK};-webkit-mask-image:${ERROR_ICON_MASK};mask-size:contain;-webkit-mask-size:contain;mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat`,
    )
    .class("mb-6 block size-12 text-muted-foreground/70");

const page = <Msg>(h: Html.H<Msg>, children: ReadonlyArray<View.Content<Msg> | null>) =>
  h.div
    .class(
      "scrollbar-gutter-both relative flex h-full min-h-0 w-full overflow-y-auto bg-background",
    )
    .children(
      h.div
        .class("mx-auto flex w-full max-w-xl flex-1 flex-col px-8 py-12 sm:py-16")
        .children(errorIcon(h), ...children),
    );

/** apps/web's PreviewUnreachable: a page that failed to load, with Chromium's error. */
export const PreviewUnreachable = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly url: string;
    readonly code: number;
    readonly description: string;
    readonly showDetails: boolean;
    readonly onToggleDetails: Msg;
    readonly onReload: Msg;
    readonly m: M;
  },
) => {
  const { m } = options;
  const host = safeHost(options.url) ?? options.url;
  const errorLabel =
    options.description.length > 0
      ? options.description
      : `ERR_${Math.abs(options.code) || "FAILED"}`;
  return page(h, [
    h.h1
      .class("mb-3 text-2xl font-semibold leading-tight text-foreground")
      .children(m(msg("This site can’t be reached"))),
    h.p
      .class("text-sm leading-relaxed text-muted-foreground")
      .children(
        h.span.class("font-semibold text-foreground").children(host),
        `: ${describePreviewError(options.description, m)}.`,
      ),
    options.showDetails
      ? h.div
          .class("mt-6 rounded-lg border border-border bg-muted/40 p-4 text-sm")
          .children(
            h.p.class("mb-2 font-medium text-foreground").children(m(msg("Try:"))),
            h.ul
              .class("list-disc space-y-1 pl-5 text-muted-foreground")
              .children(
                h.li.children(m(msg("Checking your connection"))),
                h.li.children(m(msg("Confirming the dev server is running"))),
                h.li.children(m(msg("Checking the proxy and the firewall"))),
              ),
          )
      : null,
    h.div
      .class("mt-8 text-xs uppercase tracking-wide text-muted-foreground/70")
      .children(errorLabel),
    h.div
      .class("mt-auto flex items-center gap-2 pt-8")
      .children(
        Button(h, { variant: "outline", size: "sm", onPress: options.onToggleDetails }).children(
          options.showDetails ? m(msg("Hide details")) : m(msg("Details")),
        ),
        h.div.class("flex-1"),
        Button(h, { size: "sm", onPress: options.onReload }).children(m(msg("Reload"))),
      ),
  ]);
};

/** apps/web's PreviewFileNotShown: a navigation that downloaded a file instead of a page. */
export const PreviewFileNotShown = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly url: string;
    readonly fileName: string;
    /** Null while the download's address isn't known, as apps/web hides the button then. */
    readonly onDownload: Msg | null;
    readonly m: M;
  },
) => {
  const { m } = options;
  const host = safeHost(options.url) ?? options.url;
  return page(h, [
    h.h1
      .class("mb-3 text-2xl font-semibold leading-tight text-foreground")
      .children(m(msg("This file can’t be shown here"))),
    h.p
      .class("text-sm leading-relaxed text-muted-foreground")
      .children(m(msg`${{ fileName: options.fileName }} from ${{ host }} was downloaded instead.`)),
    h.div
      .class("mt-auto flex items-center gap-2 pt-8")
      .children(
        h.div.class("flex-1"),
        LinkButton(h, { variant: "outline", size: "sm", href: options.url }).children(
          m(msg("Open in browser")),
        ),
        options.onDownload === null
          ? null
          : Button(h, { size: "sm", onPress: options.onDownload }).children(
              m(msg({ context: "verb" })`Download`),
            ),
      ),
  ]);
};
