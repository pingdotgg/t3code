import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, gitCommandErrorDetail } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { VcsRef } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { useBranchPages } from "../../state/useBranchPages.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { branchBadge, BranchFooter, BranchRow } from "../thread/git/BranchRows.tsx";
import { useNewChatContext } from "./newChatContext.ts";

function BranchPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const context = useNewChatContext(props.draft);
  const { project, workspaceMode } = context;
  const worktree = workspaceMode === "worktree";
  const canSwitch = useEnvironmentScope(context.environmentId, AuthSourceControlWriteScope);
  const [query, setQuery] = useState("");
  const sanitizedQuery = sanitizeNewRefName(query);
  const pages = useBranchPages({
    environmentId: project?.environmentId ?? null,
    cwd: project?.workspaceRoot ?? null,
    query: sanitizedQuery,
  });
  const [switching, setSwitching] = useState<string | null>(null);
  const selected = worktree
    ? props.draft.pullRequestReference
      ? null
      : context.baseBranch
    : context.currentBranch;

  const select = async (branch: VcsRef) => {
    if (switching !== null || project === null) return;
    dismissKeyboard();
    if (worktree) {
      updateNewChat({ baseBranch: branch.name, pullRequestReference: undefined });
      navigation.goBack();
      return;
    }
    if (branch.name === selected) {
      navigation.goBack();
      return;
    }
    setSwitching(branch.name);
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.switchRef,
      {
        environmentId: project.environmentId,
        input: { cwd: project.workspaceRoot, refName: branch.name },
      },
      { reportFailure: false },
    );
    setSwitching(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    const error = squashAtomCommandFailure(result);
    alert(
      mNow(msg("Could not switch branch")),
      gitCommandErrorDetail(error) ??
        (error instanceof Error ? errorDisplayMessage(error, mNow) : null) ??
        mNow(msg("The branch could not be checked out.")),
    );
  };

  const branches = pages.branches;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: worktree ? m(msg("Base branch")) : m(msg("Branch")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={16} paddingBottom={24}>
        {worktree && context.isGitRepo ? (
          <View key="origin" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
            <GroupedSection>
              <Pressable
                onPress={() => updateNewChat({ startFromOrigin: !context.startFromOrigin })}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  height: 49,
                  paddingLeft: 14,
                  paddingRight: 14,
                }}
              >
                <Text
                  fontSize={16}
                  fontWeight="medium"
                  color={theme.foreground}
                  numberOfLines={1}
                  iosRenderer="label"
                  layout={{ flex: 1 }}
                >
                  {m(msg("Start from remote"))}
                </Text>
                <Switch
                  inRow
                  value={context.startFromOrigin}
                  accessibilityTitle={m(msg("Start from remote"))}
                  onChange={(startFromOrigin) => updateNewChat({ startFromOrigin })}
                />
              </Pressable>
            </GroupedSection>
          </View>
        ) : null}
        {!worktree && !canSwitch ? (
          <Text
            key="readonly"
            fontSize={13}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 20, paddingRight: 20, paddingBottom: 8 }}
          >
            {m(msg("This connection cannot switch branches."))}
          </Text>
        ) : null}
        {/* One List cell per branch, so a long ref list only mounts the rows on screen. */}
        {branches.map((branch, index) => {
          // The outbox starts a checkout in the project folder, so another worktree's branch waits.
          const elsewhere =
            !worktree &&
            !branch.current &&
            branch.worktreePath !== null &&
            branch.worktreePath !== project?.workspaceRoot;
          return (
            <BranchRow
              key={`${branch.remoteName ?? "local"}:${branch.name}`}
              branch={branch}
              first={index === 0}
              last={index === branches.length - 1}
              subtitle={
                switching === branch.name
                  ? m(msg("Switching…"))
                  : elsewhere
                    ? m(msg("Checked out in another worktree"))
                    : branchBadge(branch, project, m)?.toUpperCase()
              }
              selected={branch.name === selected}
              disabled={switching !== null || elsewhere || (!worktree && !canSwitch)}
              onPress={() => void select(branch)}
            />
          );
        })}
        <BranchFooter
          key={`footer:${pages.nextCursor}`}
          pages={pages}
          emptyLabel={
            sanitizedQuery.length > 0
              ? m(msg("No matching branches"))
              : m(msg("No branches available"))
          }
        />
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskBranch picker: searchable, paged, a worktree's base or the checkout's branch. */
export function NewChatBranchScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <BranchPicker draft={draft} />;
}
