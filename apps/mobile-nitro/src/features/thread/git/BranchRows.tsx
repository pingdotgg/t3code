import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { VcsRef } from "@t3tools/contracts/git";
import { msg } from "gt-i18n";
import { useEffect } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../../i18n/messages.ts";
import type { useBranchPages } from "../../../state/useBranchPages.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { TextButton } from "../../forge/ForgeUI.tsx";

/** apps/mobile's branchBadgeLabel, as a row subtitle. */
export function branchBadge(
  branch: VcsRef,
  project: EnvironmentProject | null,
  m: MessageResolver,
): string | undefined {
  if (branch.current) {
    return m(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (branch.worktreePath && branch.worktreePath !== project?.workspaceRoot) {
    return m(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (branch.isRemote) {
    return m(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (branch.isDefault) {
    return m(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return undefined;
}

/** Loads the next page as it scrolls into view, as apps/mobile's onEndReached does. */
function MoreRow(props: { readonly onLoad: () => void }) {
  const m = useMessages();
  // The native List mounts this cell as it nears the viewport; each page gives it a new key.
  useEffect(() => {
    props.onLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  return <TextButton label={m(msg("Load more"))} onPress={props.onLoad} />;
}

export function BranchRow(props: {
  readonly branch: VcsRef;
  readonly subtitle: string | undefined;
  readonly selected: boolean;
  readonly disabled: boolean;
  /** The rows share one card: the first and last round its corners. */
  readonly first: boolean;
  readonly last: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingLeft: 15,
        paddingRight: 16,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon name="arrow.triangle.branch" size={17} color={theme.iconMuted} />
      <View layout={{ flex: 1 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={props.disabled ? theme.tertiary : theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
          layout={{ height: 24 }}
        >
          {props.branch.name}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ height: 16 }}
          >
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
    </View>
  );
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: props.last ? 12 : 0 }}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: props.first || props.last ? 24 : 0,
          maskedCorners: [
            ...(props.first ? (["topLeft", "topRight"] as const) : []),
            ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
          ],
        }}
      >
        {props.first ? null : (
          <View layout={{ height: 1, marginLeft: 44 }} style={{ background: theme.separator }} />
        )}
        {props.disabled ? row : <Pressable onPress={props.onPress}>{row}</Pressable>}
      </View>
    </View>
  );
}

export function BranchFooter(props: {
  readonly pages: ReturnType<typeof useBranchPages>;
  readonly emptyLabel: string;
}) {
  const { pages, emptyLabel } = props;
  const m = useMessages();
  const theme = useTheme();
  if (pages.nextCursor !== null) {
    return <MoreRow key={pages.nextCursor} onLoad={pages.loadMore} />;
  }
  const label =
    pages.error ??
    (pages.loading ? m(msg("Loading branches…")) : pages.branches.length === 0 ? emptyLabel : null);
  if (label === null) return null;
  return (
    <View layout={{ alignItems: "center", paddingHorizontal: 20, paddingVertical: 12 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0} textAlign="center">
        {label}
      </Text>
      {pages.error === null ? null : <TextButton label={m(msg("Retry"))} onPress={pages.retry} />}
    </View>
  );
}
