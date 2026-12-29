import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { useBranchPages } from "../../../state/useBranchPages.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { dismissKeyboard } from "../../../ui/uikit.ts";
import { FieldRow } from "../../settings/controls.tsx";
import { BranchFooter, BranchRow } from "./BranchRows.tsx";
import {
  checkoutThreadBranch,
  createThreadBranch,
  createThreadWorktree,
  returnToThread,
  useThreadGit,
} from "./threadGit.ts";

/** apps/mobile's GitBranchesSheet: a new branch, a new worktree, or an existing local branch. */
export function GitBranchesScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitBranches"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { target } = git;
  const cwd = target?.cwd ?? null;
  const busy = git.operationLabel !== null;
  const allowed = git.canChangeBranch && !busy && target !== null;

  // Like apps/mobile's picker, a quick local status read so checkouts see current worktrees.
  useEffect(() => {
    if (cwd === null) return;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId: threadRef.environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [cwd, threadRef.environmentId]);

  const [query, setQuery] = useState("");
  const pages = useBranchPages({
    environmentId: threadRef.environmentId,
    cwd,
    query: sanitizeNewRefName(query.trim()),
    refKind: "local",
  });
  const { branches } = pages;
  const currentBranch = resolveCheckoutBranch(
    git.status,
    branches.find((branch) => branch.current)?.name ?? target?.branch ?? null,
  );
  const [newBranch, setNewBranch] = useState("");
  const [baseOverride, setBaseOverride] = useState<string | null>(null);
  const defaultBaseBranch = currentBranch ?? target?.branch ?? "main";
  const worktreeBaseBranch = baseOverride ?? defaultBaseBranch;
  const baseBranch = trimAsciiWhitespace(worktreeBaseBranch);
  const [worktreeBranch, setWorktreeBranch] = useState("");

  const finish = (result: unknown) => {
    if (result !== null && navigation.isFocused()) returnToThread(navigation, threadRef);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Branches & worktrees")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={16} paddingBottom={24}>
        <View key="branch" layout={{ gap: 12, paddingHorizontal: 16, paddingBottom: 24 }}>
          <GroupedSection title={m(msg("New branch"))}>
            <FieldRow
              verbatim
              placeholder="feature/mobile-polish"
              defaultValue={newBranch}
              onChange={setNewBranch}
            />
          </GroupedSection>
          <Button
            label={m(msg("Create & checkout"))}
            icon="plus"
            tone="primary"
            fullWidth
            disabled={!allowed || newBranch.trim().length === 0}
            onPress={() => {
              const branch = sanitizeNewRefName(newBranch);
              if (branch.length === 0 || target === null) return;
              dismissKeyboard();
              void createThreadBranch(target, branch).then(finish);
            }}
          />
        </View>
        <View key="worktree" layout={{ gap: 12, paddingHorizontal: 16, paddingBottom: 24 }}>
          <GroupedSection title={m(msg("New worktree"))}>
            <FieldRow
              key={defaultBaseBranch}
              placeholder="main"
              defaultValue={worktreeBaseBranch}
              onChange={setBaseOverride}
            />
            <FieldRow
              verbatim
              placeholder="feature/mobile-thread"
              defaultValue={worktreeBranch}
              onChange={setWorktreeBranch}
            />
          </GroupedSection>
          <Button
            label={m(msg("Create worktree"))}
            icon="square.split.2x1"
            tone="primary"
            fullWidth
            disabled={!allowed || baseBranch.length === 0 || worktreeBranch.trim().length === 0}
            onPress={() => {
              const newBranch = worktreeBranch.trim();
              if (target === null || baseBranch.length === 0 || newBranch.length === 0) return;
              dismissKeyboard();
              void createThreadWorktree(target, {
                baseBranch,
                newBranch,
              }).then(finish);
            }}
          />
        </View>
        <Text
          key="existing"
          fontSize={13}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingHorizontal: 24, paddingBottom: 8 }}
        >
          {m(msg("Existing branches"))}
        </Text>
        {branches.map((branch, index) => {
          const elsewhere =
            !branch.current && branch.worktreePath !== null && branch.worktreePath !== cwd;
          return (
            <BranchRow
              key={`branch:${branch.name}`}
              branch={branch}
              first={index === 0}
              last={index === branches.length - 1}
              subtitle={
                branch.worktreePath
                  ? elsewhere
                    ? m(msg("Checked out in another worktree"))
                    : m(msg("Checked out in this thread"))
                  : branch.isDefault
                    ? m(msg("Default branch"))
                    : m(msg("Local branch"))
              }
              selected={branch.current}
              disabled={!allowed || elsewhere}
              onPress={() => {
                if (target === null) return;
                void checkoutThreadBranch(target, branch.name).then(finish);
              }}
            />
          );
        })}
        <BranchFooter
          key={`footer:${pages.nextCursor}`}
          pages={pages}
          emptyLabel={
            query.trim() ? m(msg("No matching branches")) : m(msg("No local branches found."))
          }
        />
      </ScrollPage>
    </View>
  );
}
