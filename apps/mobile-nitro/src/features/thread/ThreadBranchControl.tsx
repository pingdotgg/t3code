import { useAtomValue } from "@effect/atom-react";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { InlineControl } from "./InlineControl.tsx";
import { useThreadGit } from "./git/threadGit.ts";

/** The new-chat branch control, kept above a started thread's composer by an Appearance setting. */
export function ThreadBranchControl(props: { readonly threadRef: ScopedThreadRef }) {
  const enabled = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.persistComposerContext,
  );
  return enabled ? <BranchControl threadRef={props.threadRef} /> : null;
}

function BranchControl(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { status, target } = useThreadGit(props.threadRef);
  if (status?.isRepo !== true || target === null) return null;
  return (
    // The composer stacks this 6pt above the bar, as it does the new-chat controls.
    <View layout={{ flexDirection: "row", paddingLeft: 7, paddingRight: 7, marginBottom: -2 }}>
      <InlineControl
        icon="arrow.triangle.branch"
        label={resolveCheckoutBranch(status, target.branch) ?? m(msg("Detached HEAD"))}
        suffix={
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {target.worktreePath === null ? m(msg("Current checkout")) : m(msg("Current worktree"))}
          </Text>
        }
        onPress={() => navigation.push("GitBranches", props.threadRef)}
        chevron
      />
    </View>
  );
}
