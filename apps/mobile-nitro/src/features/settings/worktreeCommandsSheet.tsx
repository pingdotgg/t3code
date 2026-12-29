import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { WORKTREE_LAYOUT_COMMAND_LABELS } from "@t3tools/client-runtime/project-folders";
import type { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

interface WorktreeCommandsRequest {
  readonly title: string;
  /** Whose commands these are, and what running them means. */
  readonly intro: string;
  readonly commands: ReadonlyArray<Pick<WorktreeLayoutCommand, "kind" | "command">>;
  readonly canApprove: boolean;
  readonly canRevoke: boolean;
}

export type WorktreeCommandsAnswer = "approve" | "revoke" | null;

interface OpenRequest extends WorktreeCommandsRequest {
  readonly answer: (value: WorktreeCommandsAnswer) => void;
}

const requestAtom = Atom.make<OpenRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:worktree-commands-sheet"),
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());

/** Shows a project's worktree commands in full, in a sheet, and resolves with the answer. */
export function showWorktreeCommands(
  request: WorktreeCommandsRequest,
): Promise<WorktreeCommandsAnswer> {
  appAtomRegistry.get(requestAtom)?.answer(null);
  return new Promise((resolve) => {
    // Later answers do nothing: the first one settled the promise.
    const open: OpenRequest = { ...request, answer: resolve };
    appAtomRegistry.set(requestAtom, open);
    if (sheet === undefined) {
      sheet = new ViewController();
      renderRoot(
        <RegistryContext.Provider value={appAtomRegistry}>
          <WorktreeCommandsSheet />
        </RegistryContext.Provider>,
        sheet,
      );
    }
    uikit().presentSheet(
      sheet,
      request.title,
      "",
      true,
      () => {},
      () => {
        resolve(null);
        if (appAtomRegistry.get(requestAtom) === open) appAtomRegistry.set(requestAtom, null);
      },
      ...(request.canApprove ? [() => resolve("approve")] : []),
    );
  });
}

function WorktreeCommandsSheet() {
  const request = useAtomValue(requestAtom);
  const theme = useTheme();
  const m = useMessages();
  if (request === null) return null;
  return (
    <ScrollPage
      gap={24}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text
        fontSize={14}
        color={theme.secondary}
        numberOfLines={0}
        layout={{ paddingLeft: 8, paddingRight: 8 }}
      >
        {request.intro}
      </Text>
      {request.commands.map(({ kind, command }) => (
        <GroupedSection key={kind} title={m(WORKTREE_LAYOUT_COMMAND_LABELS[kind])}>
          <View layout={{ padding: 16 }}>
            <Text font={monoFont} fontSize={13} color={theme.foreground} numberOfLines={0}>
              {command}
            </Text>
          </View>
        </GroupedSection>
      ))}
      {request.canRevoke ? (
        <GroupedSection>
          <GroupedRow
            icon="xmark.circle"
            title={m(msg("Revoke approval"))}
            tint={theme.danger}
            onPress={() => {
              request.answer("revoke");
              uikit().dismissSheet();
            }}
          />
        </GroupedSection>
      ) : null}
    </ScrollPage>
  );
}
