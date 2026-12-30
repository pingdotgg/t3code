import { useAtomValue } from "@effect/atom-react";
import { presenceSummary } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import type { CabriCodePresenceParticipant } from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { threadParticipantsAtom } from "../cloud/cabricodeMultiplayer";

const NOBODY: ReadonlyArray<CabriCodePresenceParticipant> = [];

/** Which teammates have the thread open, above the composer. While mounted, they see this person. */
export function CabriCodeThreadPresence(props: { readonly threadRef: ScopedThreadRef | null }) {
  return props.threadRef === null ? null : <Participants threadRef={props.threadRef} />;
}

function Participants({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const participants = AsyncResult.getOrElse(
    useAtomValue(threadParticipantsAtom(threadRef)),
    () => NOBODY,
  );
  const summary = presenceSummary(participants, m);
  if (summary === null) return null;
  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="eye" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {summary}
      </Text>
    </View>
  );
}
