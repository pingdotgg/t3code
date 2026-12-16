import {
  HTML_RENDER_UNFITTED,
  type HtmlRenderFit,
  htmlRenderFitReport,
  htmlRenderFitSettle,
} from "@t3tools/shared/htmlRender";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useStableCallback } from "./useStableCallback";

const MAX_REMEMBERED_FITS = 200;

// Each render's fit, so a remounted frame opens at its height and keeps a held report held.
const rememberedFits = new Map<string, HtmlRenderFit>();

function rememberFit(key: string, fit: HtmlRenderFit) {
  rememberedFits.delete(key);
  rememberedFits.set(key, fit);
  if (rememberedFits.size > MAX_REMEMBERED_FITS) {
    const oldest = rememberedFits.keys().next().value;
    if (oldest !== undefined) rememberedFits.delete(oldest);
  }
}

// A remounted page has yet to report, so a held one counts as quiet only after its next report.
function recallFit(key: string) {
  const fit = rememberedFits.get(key);
  return fit?.held?.settleAt === undefined
    ? fit
    : { ...fit, held: { ...fit.held, settleAt: Infinity } };
}

/**
 * The page height an html_render frame is fitted to, and the callback for the page's height
 * reports. `rememberAs` keeps the fit across remounts of the same render.
 */
export function useHtmlRenderFit(rememberAs?: string) {
  const [fit, setFit] = useState(
    () => (rememberAs === undefined ? undefined : recallFit(rememberAs)) ?? HTML_RENDER_UNFITTED,
  );
  // Reports can arrive faster than renders, and each one builds on the last.
  const latest = useRef(fit);
  const update = (next: HtmlRenderFit) => {
    if (next === latest.current) return;
    latest.current = next;
    if (rememberAs !== undefined) rememberFit(rememberAs, next);
    setFit(next);
  };
  const settle = useEffectEvent(() => update(htmlRenderFitSettle(latest.current, Date.now())));
  const settleAt = fit.held?.settleAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that deals with a held report once the page has been quiet
  useEffect(() => {
    if (settleAt === undefined || settleAt === Infinity) return;
    const timer = setTimeout(settle, settleAt - Date.now());
    return () => clearTimeout(timer);
  }, [settleAt]);
  const report = useStableCallback((height: number) =>
    update(htmlRenderFitReport(latest.current, height, Date.now())),
  );
  return [fit.height, report] as const;
}
