import {
  resetCreditReminderText,
  threadExpiringResetCredit,
} from "@t3tools/client-runtime/state/usage";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

/**
 * Web's thread details "Reset credit" row, above the composer: a banked credit of the thread's
 * accounts is inside the reminder window. Pressing it opens Usage, where the user redeems it.
 */
export function ResetCreditReminderCard(props: {
  readonly threadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
}) {
  const theme = useTheme();
  const m = useMessages();
  const picks = useThreadPicks(props.threadRef);
  const now = useNowMinuteMs();
  const expiring = threadExpiringResetCredit(picks.config, picks.selection, now);
  if (!expiring) return null;
  const { title, body } = resetCreditReminderText(expiring, now, m);
  return (
    <Pressable
      onPress={() => openAppLink({ kind: "usage" })}
      layout={{ gap: 4, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: colorWithAlpha(theme.warningForeground, 0x40 / 255),
        cornerRadius: 12,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.warningForeground}>
        {title}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {body}
      </Text>
    </Pressable>
  );
}
