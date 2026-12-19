import { createContext, use } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import type { ThreadFeedRow } from "../../threads/pending-thread-feed";

export const ScrawlMaskContext = createContext(false);
export const ScrawlBlockedContext = createContext(false);

function privateFeedRow(row: ThreadFeedRow) {
  if (row.type === "guest-pending" || row.type === "pending-fold" || row.pendingMessage)
    return true;
  if (row.type === "mcp-app") return true;
  return (
    row.type === "activity-group" &&
    row.activities.some(({ projectedItem: { item } }) => item.type.endsWith("_request"))
  );
}

// Cover the existing bounds. Unmounting inputs would lose drafts, and making a floating
// panel transparent would expose the content behind it.
export function ScrawlMask({ row }: { readonly row?: ThreadFeedRow }) {
  if (!use(ScrawlMaskContext) || (row && !privateFeedRow(row))) return null;
  return (
    <View pointerEvents="none" className="absolute inset-0 z-[1000] overflow-hidden bg-black">
      <View className="flex-1 bg-screen">
        <View className="flex-1 items-center justify-center bg-foreground/[0.05]">
          <SymbolView name="eye.slash" size={18} tintColorClassName="accent-icon-muted" />
        </View>
      </View>
    </View>
  );
}
