import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { ComposerSurface, useComposerChrome } from "../../components/ComposerSurface";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";

/** Projects | No project, each with how many of its threads wait on the user. */
export function ThreadListTabSwitch(props: {
  readonly tab: ThreadListTab;
  readonly awaitingUser: Readonly<Record<ThreadListTab, number>>;
  readonly onTabChange: (tab: ThreadListTab) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const projects = props.awaitingUser.projects;
  const noProject = props.awaitingUser["no-project"];
  return (
    <SegmentedControl
      className={props.className}
      role="tab"
      selected={props.tab}
      onSelect={props.onTabChange}
      options={[
        {
          value: "projects",
          label:
            projects > 0
              ? gt({
                  context: "thread list tab, with how many of its threads wait on the user",
                })`Projects · ${{ count: projects }}`
              : gt({ context: "thread list tab, threads in projects" })`Projects`,
        },
        {
          value: "no-project",
          label: noProject > 0 ? gt`No project · ${{ count: noProject }}` : gt`No project`,
        },
      ]}
    />
  );
}

/** Looks like the composer and opens a No project draft with its keyboard up. */
export function NoProjectTaskBar(props: { readonly onPress: () => void }) {
  const gt = useGT();
  const { borderRadius, paddingVertical } = useComposerChrome();
  const placeholder = gt`Start a task without a project`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={placeholder}
      onPress={props.onPress}
      className="active:opacity-80"
    >
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius, borderCurve: "circular", paddingVertical }}
      >
        <View className="h-[44px] flex-row items-center gap-2.5 px-4">
          <SymbolView
            name="text.bubble"
            size={17}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <AppText
            textRole="body"
            className="min-w-0 flex-1 text-foreground-muted"
            numberOfLines={1}
          >
            {placeholder}
          </AppText>
        </View>
      </ComposerSurface>
    </Pressable>
  );
}
