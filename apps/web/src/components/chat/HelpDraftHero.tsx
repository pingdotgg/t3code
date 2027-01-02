import {
  HELP_DRAFTS,
  HELP_SUGGESTIONS,
  helpSuggestionsFor,
} from "@t3tools/client-runtime/help-draft";
import { type HelpTopic, TRIAGE_CLI_COMMAND } from "@t3tools/client-runtime/help";
import { ArrowUpLeftIcon } from "lucide-react";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";

import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function HelpDraftHero(props: {
  readonly topic: HelpTopic;
  readonly machineLabel: string | null;
  readonly serverVersion: string | null;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const topic = HELP_DRAFTS[props.topic];
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    },
  });
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      <h1 className="w-full text-center text-balance font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
        {m(topic.title)}
      </h1>
      {topic.hint === null ? null : (
        <p className="mt-2 text-center text-balance text-muted-foreground text-sm">
          {m(topic.hint)}
        </p>
      )}
      {props.topic === "triage" ? (
        <p className="mt-2 flex h-6 w-full items-center justify-center gap-1.5 text-sm">
          <SharedTooltipTrigger
            render={<span tabIndex={0} className="min-w-0 truncate font-medium text-foreground" />}
            label={
              <>
                <T>
                  The agent reads T3 Code's logs and source here, and asks before it applies a fix
                  or posts anything.
                </T>
              </>
            }
            side="bottom"
          >
            {props.machineLabel ?? <T>This machine</T>}
            {props.serverVersion === null ? null : (
              <span className="ml-1.5 font-normal text-muted-foreground">
                {props.connected
                  ? `v${props.serverVersion}`
                  : gt`Last known host version ${{ version: props.serverVersion }}`}
              </span>
            )}
          </SharedTooltipTrigger>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <SharedTooltipTrigger
            render={
              <InlineButton
                tone="muted"
                className="pointer-events-auto"
                onClick={() => copyToClipboard(TRIAGE_CLI_COMMAND, undefined)}
              />
            }
            label={
              <>
                <T>Copy command, for a terminal</T>
              </>
            }
            side="bottom"
          >
            {isCopied ? (
              <T>Copied</T>
            ) : (
              <T>
                or run
                <code className="ml-1 font-mono text-xs">
                  <Var>{TRIAGE_CLI_COMMAND}</Var>
                </code>
              </T>
            )}
          </SharedTooltipTrigger>
        </p>
      ) : null}
    </div>
  );
}

export function HelpDraftSuggestions({
  draftId,
  composerRef,
}: {
  draftId: DraftId;
  composerRef: ComposerHandleRef;
}) {
  const m = useMessages();
  const suggestions = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(draftId);
    return helpSuggestionsFor(
      draft?.prompt ?? "",
      store.getDraftSession(draftId)?.ask,
      (draft?.images.length ?? 0) > 0,
    );
  });
  if (!suggestions) return null;

  return (
    <div className="mx-auto grid w-fit max-w-full gap-0.5 pt-3">
      {HELP_SUGGESTIONS[suggestions].map((suggestion) => {
        const text = m(suggestion);
        return (
          <Button
            key={text}
            variant="ghost-muted"
            size="multiline"
            className="justify-start text-left"
            onClick={() =>
              composerRef.current?.insertTextAtEnd(text + " ", { ensureLeadingBoundary: true })
            }
          >
            <ArrowUpLeftIcon aria-hidden />
            {text}
          </Button>
        );
      })}
    </div>
  );
}
