import { useMessages } from "gt-react";
import { useInsertionEffect } from "react";

import { setCurrentMessages } from "./messages";

/** Hands the resolver of the language on screen to `m()`. Rendered under GT's provider. */
export function CurrentMessages() {
  const resolve = useMessages();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- m() resolves outside React; an insertion effect, so the effects of the commit that shows a language already resolve in it
  useInsertionEffect(() => {
    setCurrentMessages(resolve);
    return () => setCurrentMessages(undefined);
  }, [resolve]);
  return null;
}
