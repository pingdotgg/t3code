import { useAtomValue } from "@effect/atom-react";
import {
  budgetNoticeText,
  createBudgetStatusAtoms,
  dismissBudgetNotice,
  shownBudgetNotice,
} from "@t3tools/client-runtime/state/cabricodeBudgetStatus";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { RELAY_URL } from "../../cloud/config.ts";
import { relayAtomRuntime } from "../../connection/runtime.ts";
import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { cabricodeAccount } from "../../state/cloud.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const { noticesAtom } = createBudgetStatusAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});

export function useBudgetNotice() {
  const dismissed = useAtomValue(preferencesAtom, (value) => value.dismissedBudgetNotices);
  return shownBudgetNotice(useAtomValue(noticesAtom), dismissed);
}

/** Says that a monthly budget is nearly or wholly used up. It never holds back work. */
export function CabriCodeBudgetBanner() {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const notice = useBudgetNotice();
  if (notice === null) return null;
  const { title, message } = budgetNoticeText(notice, locale);
  const exceeded = notice.status === "exceeded";
  const foreground = exceeded ? theme.danger : theme.warningForeground;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingLeft: 14,
          borderWidth: 1,
        }}
        style={{
          background: exceeded ? theme.dangerBackground : theme.warningBackground,
          borderColor: exceeded ? theme.dangerBorder : theme.warningBorder,
          cornerRadius: 16,
        }}
      >
        <View layout={{ paddingTop: 14 }}>
          <Icon name="exclamationmark.triangle" size={16} color={foreground} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2, paddingTop: 12, paddingBottom: 12 }}>
          <Text fontSize={14} fontWeight="medium" color={foreground} numberOfLines={0}>
            {m(title)}
          </Text>
          <Text fontSize={13} lineHeight={18} color={foreground} numberOfLines={0}>
            {m(message)}
          </Text>
        </View>
        <Pressable
          accessibilityTitle={m(msg("Dismiss budget notice"))}
          onPress={() =>
            void savePreferences({
              dismissedBudgetNotices: dismissBudgetNotice(
                readPreferences().dismissedBudgetNotices,
                notice,
              ),
            })
          }
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={13} color={foreground} />
        </Pressable>
      </View>
    </View>
  );
}
