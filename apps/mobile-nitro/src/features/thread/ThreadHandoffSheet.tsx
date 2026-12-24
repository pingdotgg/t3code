import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { useLayoutEffect, useRef } from "react";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { ThreadHandoffForm } from "./ThreadHandoffForm.tsx";

/** apps/mobile's ThreadHandoffSheet: the machines a thread can move to. */
export function ThreadHandoffSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { target, ...threadRef } = useRoute().params as DetailRoutes["ThreadHandoff"];
  const focused = useIsFocused();
  // Linking can outlast the sheet, so the move reads this once it is done.
  const open = useRef(focused);
  useLayoutEffect(() => {
    open.current = focused;
    return () => {
      open.current = false;
    };
  }, [focused]);

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg(
            "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
          ),
        )}
      </Text>
      <ThreadHandoffForm
        threadRef={threadRef}
        target={target}
        sheet={{
          isOpen: () => open.current,
          close: () => {
            impactHaptic();
            navigation.goBack();
          },
        }}
      />
    </ScrollPage>
  );
}
