import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pingKeywordMatcher, type PingKeywordMatcher } from "@t3tools/shared/pingKeywords";
import { createContext, use, type ReactNode } from "react";

import { usePingNotifications } from "./usePingNotifications";

const PingKeywordsContext = createContext<PingKeywordMatcher | null>(null);

/** Gives the messages inside it the words this person asked to be notified about. */
export function PingKeywords({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const keywords = usePingNotifications(environmentId)?.prefs.keywords;
  return (
    <PingKeywordsContext value={keywords ? pingKeywordMatcher(keywords) : null}>
      {children}
    </PingKeywordsContext>
  );
}

export const usePingKeywords = () => use(PingKeywordsContext);
