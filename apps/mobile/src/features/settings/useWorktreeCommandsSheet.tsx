import { WORKTREE_LAYOUT_COMMAND_LABELS } from "@t3tools/client-runtime/project-folders";
import type { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { SettingsSection } from "./components/SettingsSection";

interface WorktreeCommandsRequest {
  readonly title: string;
  /** Whose commands these are, and what running them means. */
  readonly intro: string;
  readonly commands: ReadonlyArray<Pick<WorktreeLayoutCommand, "kind" | "command">>;
  readonly canApprove: boolean;
  readonly canRevoke: boolean;
}

export type WorktreeCommandsAnswer = "approve" | "revoke" | null;

/** A sheet that shows a project's worktree commands in full. `show` resolves with the answer. */
export function useWorktreeCommandsSheet(): {
  readonly show: (request: WorktreeCommandsRequest) => Promise<WorktreeCommandsAnswer>;
  readonly sheet: ReactNode;
} {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const [request, setRequest] = useState<WorktreeCommandsRequest | null>(null);
  const [open, setOpen] = useState(false);
  const pending = useRef<((answer: WorktreeCommandsAnswer) => void) | null>(null);
  const settle = (answer: WorktreeCommandsAnswer) => {
    pending.current?.(answer);
    pending.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the page takes the sheet along, which answers no
  useEffect(
    () => () => {
      pending.current?.(null);
      pending.current = null;
    },
    [],
  );
  const answer = (value: WorktreeCommandsAnswer) => {
    settle(value);
    setOpen(false);
  };
  return {
    show: (next) => {
      settle(null);
      setRequest(next);
      setOpen(true);
      return new Promise((resolve) => {
        pending.current = resolve;
      });
    },
    sheet:
      request === null ? null : (
        <Sheet
          title={request.title}
          open={open}
          onClose={() => {
            settle(null);
            setOpen(false);
            setRequest(null);
          }}
          {...(request.canApprove
            ? { confirm: { label: gt`Approve`, onPress: () => answer("approve") } }
            : {})}
        >
          <ScreenScrollView
            nestedScrollEnabled
            contentInsetAdjustmentBehavior="automatic"
            className="flex-1"
            contentContainerClassName="gap-6 px-5 pt-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
          >
            <Text className="px-2 text-sm text-foreground-muted">{request.intro}</Text>
            {request.commands.map(({ kind, command }) => (
              <SettingsSection key={kind} title={m(WORKTREE_LAYOUT_COMMAND_LABELS[kind])}>
                <View className="p-4">
                  <Text selectable className="font-mono text-sm text-foreground">
                    {command}
                  </Text>
                </View>
              </SettingsSection>
            ))}
            {request.canRevoke ? (
              <SettingsSection>
                <ListActionRow
                  icon="xmark.circle"
                  tone="danger"
                  label={gt`Revoke approval`}
                  onPress={() => answer("revoke")}
                />
              </SettingsSection>
            ) : null}
          </ScreenScrollView>
        </Sheet>
      ),
  };
}
