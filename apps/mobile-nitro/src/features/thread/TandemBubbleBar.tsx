import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { tandemBoard } from "../../state/tandemTasks.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar.tsx";

/** Stands in for the composer on a bubble: the live session writes to it, not the user. */
export function TandemBubbleBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const canWrite = useAtomValue(tandemBoard.promote.permissionAtom(environmentId));
  return (
    <ReadOnlyComposerBar>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          fontSize={14}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {m(msg("Tandem live session"))}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {m(msg("Keep it as a thread to reply here"))}
        </Text>
      </View>
      <Button
        label={m(msg("Keep as a thread"))}
        tone="secondary"
        compact
        disabled={!canWrite}
        onPress={() =>
          void runAtomCommand(appAtomRegistry, tandemBoard.promote, {
            environmentId,
            input: { threadId },
          })
        }
      />
    </ReadOnlyComposerBar>
  );
}
