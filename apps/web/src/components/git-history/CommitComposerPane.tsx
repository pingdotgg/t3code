import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { GitHistoryMutationAction, GitHistoryMutationResult } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { BotIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { gitHistory } from "~/state/gitHistory";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import type { GitDialogRequest } from "./BranchActionDialogs";
import { formatUnapprovedHooksLabels } from "./CommitActionDialogs";
import type { HistoryTarget } from "./windows";

const RecentMessagesSchema = Schema.Array(Schema.String);
const fallbackAiPermAtom = Atom.make(false).pipe(Atom.keepAlive);

interface CommitComposerPaneProps {
  readonly target: HistoryTarget;
  readonly selectedFilePaths: readonly string[];
  readonly headMessage: string | null;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onCommittedPaths: (paths: readonly string[]) => void;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}

function useAiCommitGenerator(target: HistoryTarget) {
  const gt = useGT();
  const permAtom =
    gitHistory.generateCommitMessage?.permissionAtom?.(target.environmentId) ?? fallbackAiPermAtom;
  const canGenerate = useAtomValue(permAtom) && Boolean(gitHistory.generateCommitMessage);
  const runGenerate = useAtomCommand(gitHistory.generateCommitMessage ?? gitHistory.fetch, {
    reportFailure: false,
  });
  const [generating, setGenerating] = useState(false);

  const generate = async (filePaths: readonly string[]): Promise<string | null> => {
    if (!canGenerate || generating || filePaths.length === 0) return null;
    setGenerating(true);
    const invoke = runGenerate as unknown as (arg: {
      environmentId: HistoryTarget["environmentId"];
      input: { cwd: string; paths: readonly string[] };
    }) => Promise<
      | { readonly _tag: "Success"; readonly value: { subject: string; body: string } }
      | { readonly _tag: "Failure"; readonly cause: unknown }
    >;
    const res = await invoke({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, paths: filePaths },
    });
    setGenerating(false);
    if (res._tag === "Failure") {
      const err = squashAtomCommandFailure(res as never);
      toastManager.add({
        type: "error",
        title: err instanceof Error ? err.message : gt("Could not generate commit message."),
      });
      return null;
    }
    const { subject, body } = res.value;
    return body.trim() ? `${subject.trim()}\n\n${body.trim()}` : subject.trim();
  };

  return { canGenerate, generating, generate };
}

export function CommitComposerPane(props: CommitComposerPaneProps) {
  const gt = useGT();
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [recentMessages, setRecentMessages] = useLocalStorage(
    "t3code:git-commit-history:v1",
    [] as readonly string[],
    RecentMessagesSchema,
  );
  const ai = useAiCommitGenerator(props.target);

  const canSubmit =
    props.canMutate &&
    !props.mutationPending &&
    message.trim().length > 0 &&
    (props.selectedFilePaths.length > 0 || amend);

  const submitCommit = async (andPush: boolean) => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const pathsToCommit = [...props.selectedFilePaths];
    const res = await props.runMutation(
      {
        kind: "commit",
        message: trimmed,
        paths: pathsToCommit,
        ...(amend ? { amend: true } : {}),
      },
      { successMessage: gt("Committed changes.") },
    );
    if (res?.status !== "ok") return;

    setRecentMessages([trimmed, ...recentMessages.filter((item) => item !== trimmed)].slice(0, 15));
    setMessage("");
    setAmend(false);
    props.onCommittedPaths(pathsToCommit);

    if (andPush) {
      const pushRes = await props.runMutation({ kind: "push" });
      if (pushRes?.status === "push_hooks_unapproved" && pushRes.unapprovedPushHooks) {
        props.onOpenDialog({
          kind: "pushHooksConfirm",
          hooks: formatUnapprovedHooksLabels(pushRes.unapprovedPushHooks),
          digest: pushRes.unapprovedPushHooks.digest,
        });
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col border-t bg-background p-2.5 text-xs">
      <CommitComposerToolbar
        amend={amend}
        canMutate={props.canMutate}
        headMessage={props.headMessage}
        onToggleAmend={(next) => {
          setAmend(next);
          if (next && !message.trim() && props.headMessage) setMessage(props.headMessage);
        }}
        canGenerateAi={ai.canGenerate}
        aiGenerating={ai.generating}
        hasSelectedFiles={props.selectedFilePaths.length > 0}
        onGenerateAi={() => {
          void ai.generate(props.selectedFilePaths).then((generated) => {
            if (generated) setMessage(generated);
          });
        }}
        recentMessages={recentMessages}
        onSelectHistoryMessage={setMessage}
      />

      <div className="min-h-0 flex-1">
        <Textarea
          size="sm"
          rows={4}
          value={message}
          disabled={!props.canMutate}
          onChange={(event) => setMessage(event.target.value)}
          aria-label={gt("Commit Message")}
          placeholder={
            props.canMutate
              ? gt("Commit message")
              : gt("Read-only session: source control write permission required to commit")
          }
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
              event.preventDefault();
              void submitCommit(false);
            }
          }}
        />
      </div>

      {props.canMutate ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-2xs text-muted-foreground">
            {gt("{count} selected", { count: props.selectedFilePaths.length })}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              disabled={!canSubmit}
              onClick={() => void submitCommit(false)}
            >
              {amend ? gt("Amend Commit") : gt("Commit")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!canSubmit}
              onClick={() => void submitCommit(true)}
            >
              {gt("Commit and Push…")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CommitComposerToolbar(props: {
  readonly amend: boolean;
  readonly canMutate: boolean;
  readonly headMessage: string | null;
  readonly onToggleAmend: (next: boolean) => void;
  readonly canGenerateAi: boolean;
  readonly aiGenerating: boolean;
  readonly hasSelectedFiles: boolean;
  readonly onGenerateAi: () => void;
  readonly recentMessages: readonly string[];
  readonly onSelectHistoryMessage: (msg: string) => void;
}) {
  const gt = useGT();
  const historyList =
    props.recentMessages.length > 0
      ? props.recentMessages
      : props.headMessage
        ? [props.headMessage]
        : [];

  return (
    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
      <label className="flex items-center gap-1.5 font-medium">
        <Checkbox
          checked={props.amend}
          disabled={!props.canMutate || !props.headMessage}
          onCheckedChange={(checked) => props.onToggleAmend(Boolean(checked))}
        />
        <span>{gt("Amend")}</span>
      </label>

      <div className="flex items-center gap-1">
        {props.canGenerateAi ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Generate Commit Message")}
                disabled={props.aiGenerating || !props.hasSelectedFiles}
                onClick={props.onGenerateAi}
              />
            }
            label={gt("Generate Commit Message")}
          >
            <BotIcon aria-hidden />
          </SharedTooltipTrigger>
        ) : null}

        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Commit Message History")}
                disabled={historyList.length === 0}
              />
            }
          >
            <HistoryIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {historyList.map((entry) => (
              <MenuItem key={entry} onClick={() => props.onSelectHistoryMessage(entry)}>
                <MenuItemLabel>
                  <span className="line-clamp-1 max-w-72">{entry.split("\n")[0]}</span>
                </MenuItemLabel>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
