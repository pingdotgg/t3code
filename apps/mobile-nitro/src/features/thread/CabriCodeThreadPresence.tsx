import { useAtomValue } from "@effect/atom-react";
import { presenceSummary } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import type { CabriCodePresenceParticipant } from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Text, View } from "nitro-ui-renderer";

import { threadParticipantsAtom } from "../../cloud/cabricodeMultiplayer.ts";
import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const NOBODY: ReadonlyArray<CabriCodePresenceParticipant> = [];

/** Which teammates have the thread open, above the composer. While mounted, they see this person. */
export function CabriCodeThreadPresence({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const participants = AsyncResult.getOrElse(
    useAtomValue(threadParticipantsAtom(threadRef)),
    () => NOBODY,
  );
  const summary = presenceSummary(participants, m);
  if (summary === null) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 4,
      }}
    >
      <Icon name="eye" size={12} color={theme.muted} />
      <Text
        fontSize={12}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1, minWidth: 0 }}
      >
        {summary}
      </Text>
    </View>
  );
}
