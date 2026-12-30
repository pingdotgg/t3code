import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { withoutPromptLinkParams } from "@t3tools/shared/promptLinks";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages, msg } from "gt-react";
import { useEffect } from "react";

import { getFormattingLocale } from "../../i18n/runtime";
import { isThreadRoutePathname } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { placeLinkedPrompt } from "./linkedPrompt";
import { useRawLocationSearch } from "./useRawLocationSearch";

const handledLinkKeys = new Set<string>();

export function ThreadLinkPrompt({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigate = useNavigate();
  const search = useRawLocationSearch();
  const location = useLocation({
    select: (current) => ({
      key: current.state.__TSR_key ?? current.href,
      pathname: current.pathname,
    }),
    structuralSharing: true,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- places a ?prompt link into the composer once per location and strips it from the URL via the router
  useEffect(() => {
    // A pending navigation shows the next location while the params still name this thread.
    if (!isThreadRoutePathname(location.pathname, threadRef)) return;
    if (!new URLSearchParams(search).has("prompt")) return;
    if (!handledLinkKeys.has(location.key)) {
      handledLinkKeys.add(location.key);
      const parsed = parseThreadLinkPrompt(search, m, { locale: getFormattingLocale() });
      if (!parsed.ok) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not open the linked prompt")),
            description: parsed.error,
          }),
        );
      } else if (parsed.value !== null) {
        placeLinkedPrompt(threadRef, parsed.value, undefined, m);
      }
    }
    void navigate({
      href: `${location.pathname}${withoutPromptLinkParams(search)}`,
      replace: true,
    });
  }, [m, location, navigate, search, threadRef]);

  return null;
}
