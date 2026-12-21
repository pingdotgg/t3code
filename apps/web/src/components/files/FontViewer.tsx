import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { getMessages, useMessages, msg, T, useGT } from "gt-react";
import { useEffectEvent, useEffect, useState } from "react";
import template from "./fontViewer.html?raw";
import css from "./fontViewer.css?inline";
import { previewHtml } from "./previewHtml";

import { useTheme } from "~/hooks/useTheme";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const MAX_FONT_BYTES = 10 * 1024 * 1024;

async function readFont(src: string, signal: AbortSignal) {
  const m = await getMessages();
  // A connection can drop before the response or partway through its body.
  const failed = (): never => {
    signal.throwIfAborted();
    throw new Error(m(msg("The font could not be loaded.")));
  };
  const response = await fetch(src, { signal }).catch(failed);
  if (!response.ok) throw new Error(m(msg("The font could not be loaded.")));
  if (Number(response.headers.get("content-length")) > MAX_FONT_BYTES)
    throw new Error(m(msg("Font previews are limited to 10 MB.")));
  const reader = response.body?.getReader();
  if (!reader) throw new Error(m(msg("The font is unavailable.")));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(failed);
      if (done) break;
      length += value.length;
      if (length > MAX_FONT_BYTES) throw new Error(m(msg("Font previews are limited to 10 MB.")));
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const blob = new Blob(chunks);
  await new FontFace("file-preview", await blob.arrayBuffer()).load();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result)), { once: true });
    reader.addEventListener(
      "error",
      () => reject(new Error(m(msg("The font could not be decoded.")))),
      { once: true },
    );
    reader.readAsDataURL(blob);
  });
}

const fontColors = (style = getComputedStyle(document.documentElement)) =>
  [style.getPropertyValue("--background"), style.getPropertyValue("--foreground")] as const;

export default function FontViewer(props: { readonly src: string; readonly name: string }) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const gt = useGT();
  const { theme, resolvedTheme, themeHalves } = useTheme();
  const [[background, foreground], setColors] = useState(fontColors);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the host DOM's applied theme tokens so the sandboxed font preview receives the current palette.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Read tokens after useTheme applies the selected palette.
    setColors(fontColors());
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Theme values invalidate the palette read from the host DOM.
  }, [theme, resolvedTheme, themeHalves]);
  const [data, setData] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the font from its URL and abort the request and timeout when the source changes or unmounts.
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      setError(readMessages()(msg("The font took too long to load.")));
      controller.abort();
    }, 30_000);
    void readFont(props.src, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            thrownErrorMessage(cause, readMessages()) ??
              readMessages()(msg("The font is damaged or unsupported.")),
          );
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [props.src]);
  if (error)
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
      >
        <p className="text-sm font-medium">
          <T>No preview for this file</T>
        </p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {gt`${{ error }} Save it to open in another app.`}
        </p>
      </div>
    );
  if (!data) return <FileSurfaceLoading />;
  const escapeHtml = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const srcDoc = previewHtml(template, {
    css,
    font: data,
    theme: resolvedTheme,
    background,
    foreground,
    heading: escapeHtml(gt`Font preview`),
    sample: escapeHtml(gt`The quick brown fox jumps over the lazy dog.`),
  });
  return (
    <iframe title={props.name} srcDoc={srcDoc} sandbox="" className="min-h-0 flex-1 border-0" />
  );
}
