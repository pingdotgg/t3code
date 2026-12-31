import { useAtomValue } from "@effect/atom-react";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { dismissKeyboard } from "../../../ui/uikit.ts";
import { ChoiceRow, FieldRow } from "../../settings/controls.tsx";
import {
  checkoutThreadBranch,
  createThreadBranch,
  createThreadWorktree,
  returnToThread,
  useThreadGit,
} from "./threadGit.ts";

const PAGE_SIZE = 100;
const NO_PAGES = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>>>([]);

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

  const [cursors, setCursors] = useState<ReadonlyArray<number | undefined>>([undefined]);
  const pagesAtom = useMemo(
    () =>
      cwd === null
        ? NO_PAGES
        : Atom.make((get) =>
            cursors.map((cursor) =>
              get(
                vcsEnvironment.listRefs({
                  environmentId: threadRef.environmentId,
                  input: {
                    cwd,
                    refKind: "local",
                    limit: PAGE_SIZE,
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                }),
              ),
            ),
          ),
    [cursors, cwd, threadRef.environmentId],
  );
  const pages = useAtomValue(pagesAtom).flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null) as {
      readonly refs: ReadonlyArray<VcsRef>;
      readonly nextCursor: number | null;
    } | null;
    return page === null ? [] : [page];
  });
  const seen = new Map<string, VcsRef>();
  for (const page of pages) for (const ref of page.refs) if (!ref.isRemote) seen.set(ref.name, ref);
  const branches = [...seen.values()];
  const nextCursor = pages.at(-1)?.nextCursor ?? null;
  const loading = pages.length === 0;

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
  const newWorktreeBranch = sanitizeNewRefName(worktreeBranch);
  const worktreeSubmitDisabled = git.supportsWorktreePromotion
    ? !git.canPromoteToWorktree || busy || target === null
    : !allowed || baseBranch.length === 0 || newWorktreeBranch.length === 0;

  const worktreeDetail = git.worktreePromotionDetail(baseBranch || undefined);

  const finish = (result: unknown) => {
    if (result !== null && navigation.isFocused()) returnToThread(navigation, threadRef);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Branches & worktrees")) }} />
      <ScrollPage lazy gap={24} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <View key="branch" layout={{ gap: 12 }}>
          <GroupedSection title={m(msg("New branch"))}>
            <FieldRow
              verbatim
              placeholder="feature/mobile-polish"
              defaultValue=""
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
        <View key="worktree" layout={{ gap: 12 }}>
          <GroupedSection
            title={m(msg("New worktree"))}
            {...(worktreeDetail === null ? {} : { footer: worktreeDetail })}
          >
            <FieldRow
              key={defaultBaseBranch}
              placeholder="main"
              defaultValue={worktreeBaseBranch}
              onChange={setBaseOverride}
            />
            <FieldRow
              verbatim
              placeholder={
                git.supportsWorktreePromotion
                  ? m(msg("Optional (auto-generated)"))
                  : "feature/mobile-thread"
              }
              defaultValue=""
              onChange={setWorktreeBranch}
            />
          </GroupedSection>
          <Button
            label={
              git.supportsWorktreePromotion
                ? m(msg("Move to new worktree"))
                : m(msg("Create worktree"))
            }
            icon="square.split.2x1"
            tone="primary"
            fullWidth
            disabled={worktreeSubmitDisabled}
            onPress={() => {
              if (target === null || worktreeSubmitDisabled) return;
              dismissKeyboard();
              void createThreadWorktree(target, { baseBranch, newBranch: newWorktreeBranch }).then(
                finish,
              );
            }}
          />
        </View>
        <GroupedSection
          key="existing"
          title={m(msg("Existing branches"))}
          {...(loading
            ? { footer: m(msg("Loading branches...")) }
            : branches.length === 0
              ? { footer: m(msg("No local branches found.")) }
              : {})}
        >
          {branches.map((branch) => {
            const elsewhere =
              !branch.current && branch.worktreePath !== null && branch.worktreePath !== cwd;
            return (
              <ChoiceRow
                key={branch.name}
                title={branch.name}
                description={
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
        </GroupedSection>
        {nextCursor === null ? null : (
          <Button
            key="more"
            label={m(msg("Load more"))}
            icon="arrow.down.circle"
            fullWidth
            onPress={() => setCursors((current) => [...current, nextCursor])}
          />
        )}
      </ScrollPage>
    </View>
  );
}
