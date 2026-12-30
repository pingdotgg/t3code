import { useAtom, useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  pingSummaryKey,
  pingSummaryModel,
  pingUnreadAfter,
} from "@t3tools/client-runtime/state/ping-content";
import { inboxPeople } from "@t3tools/client-runtime/state/ping-inbox";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PingSummary, PingSummaryRange } from "@t3tools/contracts/pingContent";
import {
  teamRelayConversationKey,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
  type TeamRelayReadCursor,
} from "@t3tools/contracts/teamRelayChat";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useServerConfigs } from "~/state/entities";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { displayName, type TeamRelayMessageItem } from "../teamRelayChat.logic";

/** Whether "Summarize" is offered here: its flag is on, and a provider may read the messages. */
export function usePingSummaries(
  environmentId: EnvironmentId,
  conversation: TeamRelayConversation,
): boolean {
  const config = useServerConfigs().get(environmentId);
  const allowed = useAtomValue(teamRelayEnvironment.summarizePing.permissionAtom(environmentId));
  return allowed && conversation._tag === "group" && isPingFeatureOn(config, "summaries");
}

const DAYS = [1, 3, 7, 30] as const;
type Choice = "unread" | (typeof DAYS)[number];

/** A summary of a conversation or one thread, for this person only. */
export function PingSummaryDialog({
  environmentId,
  overview,
  conversation,
  threadRootId,
  title,
  items,
  openedAt,
  onOpenMessage,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
  readonly threadRootId: string | null;
  readonly title: string;
  readonly items: ReadonlyArray<TeamRelayMessageItem>;
  /** The read cursor from when the conversation was opened. */
  readonly openedAt: TeamRelayReadCursor | undefined;
  /** Shows a message without leaving the conversation, or follows its link when it isn't loaded. */
  readonly onOpenMessage: (eventId: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useServerConfigs().get(environmentId);
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? [];
  const [summary, setSummary] = useAtom(
    teamRelayEnvironment.pingSummary(
      pingSummaryKey(environmentId, overview.me, conversation, threadRootId),
    ),
  );
  const run = useAtomCommand(teamRelayEnvironment.summarizePing, {
    label: "Ping summary",
    reportFailure: false,
  });
  // Fixed while the dialog is open, so a message arriving meanwhile doesn't move the choice.
  const [unreadAfter] = useState(() =>
    pingUnreadAfter({
      messages: items.flatMap((item) => (item.removed ? [] : [item.message])),
      cursor: openedAt,
      mine: inboxPeople(overview).mine,
      threadRootId,
    }),
  );
  const [choice, setChoice] = useState<Choice>(unreadAfter === null ? 7 : "unread");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  const chosen = config?.settings.textGenerationModelSelection;
  const nameOf = (selection: ModelSelection) =>
    pingSummaryModel(selection, providers, config?.settings.textGenerators, m);
  const model = chosen ? nameOf(chosen) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Leaving the conversation unmounts this without closing it, and has to stop the model too.
  useEffect(() => () => request.current?.abort(), []);

  const summarize = async () => {
    if (!chosen) return;
    const range: PingSummaryRange =
      choice === "unread"
        ? { _tag: "unread", after: unreadAfter ?? 0 }
        : { _tag: "days", days: choice };
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure(null);
    const result = await run(
      {
        environmentId,
        input: {
          conversation,
          range,
          modelSelection: chosen,
          ...(threadRootId === null ? {} : { threadRootId }),
        },
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    setBusy(false);
    if (result._tag === "Success") setSummary(result.value);
    else setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-xl" data-ping-summary="">
        <DialogHeader>
          <DialogTitle>
            {threadRootId === null
              ? gt`Summarize ${{ conversation: title }}`
              : gt`Summarize a thread in ${{ conversation: title }}`}
          </DialogTitle>
          <DialogDescription>
            {model
              ? gt`The messages are sent to ${{ provider: model.provider }}, where ${{ model: model.model }} writes the summary. Only you see it, and it isn't posted.`
              : gt`The messages are sent to the provider that writes text on this computer. Only you see the summary, and it isn't posted.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <form
              id="ping-summary"
              onSubmit={(event) => {
                event.preventDefault();
                void summarize();
              }}
            >
              <RadioGroup
                aria-label={gt`Messages to summarize`}
                className="flex-row flex-wrap"
                value={choice}
                disabled={busy}
                onValueChange={(value) => setChoice(value as Choice)}
              >
                {(unreadAfter === null ? DAYS : (["unread", ...DAYS] as const)).map((value) => (
                  <label key={value} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Radio value={value} />
                    {value === "unread"
                      ? gt`Unread`
                      : value === 1
                        ? gt`Last day`
                        : gt`Last ${{ count: value }} days`}
                  </label>
                ))}
              </RadioGroup>
            </form>
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : null}
            <div aria-live="polite" aria-busy={busy}>
              {busy ? (
                <p className="text-messaging-muted text-sm">{gt`Summarizing…`}</p>
              ) : summary ? (
                <SummaryView
                  summary={summary}
                  overview={overview}
                  conversationKey={teamRelayConversationKey(conversation)}
                  writtenBy={summary.modelSelection ? nameOf(summary.modelSelection) : null}
                  onOpenMessage={onOpenMessage}
                  onClose={onClose}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Close</T>
          </Button>
          <Button type="submit" form="ping-summary" disabled={busy || !chosen}>
            {summary ? <T>Summarize again</T> : <T>Summarize</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SummaryView({
  summary,
  overview,
  conversationKey,
  writtenBy,
  onOpenMessage,
  onClose,
}: {
  readonly summary: PingSummary;
  readonly overview: TeamRelayChatOverview;
  readonly conversationKey: string;
  readonly writtenBy: ReturnType<typeof pingSummaryModel> | null;
  readonly onOpenMessage: (eventId: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  if (summary.messageCount === 0)
    return (
      <p className="text-messaging-muted text-sm">
        <T>There are no messages to summarize in that time.</T>
      </p>
    );
  return (
    <div className="grid gap-3">
      {summary.points.length === 0 ? (
        <p className="text-messaging-muted text-sm">
          <T>The model found nothing worth summing up.</T>
        </p>
      ) : (
        <ul className="grid list-disc gap-2.5 ps-5 text-sm">
          {summary.points.map((point, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- A summary never changes once written.
            <li key={index}>
              <span className="whitespace-pre-wrap break-words">{point.text}</span>
              {point.messages.length > 0 ? (
                <span className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                  {point.messages.map(({ eventId, author, createdAt }) => (
                    <Link
                      key={eventId}
                      to="/ping/chat"
                      search={{ c: conversationKey, m: eventId }}
                      onClick={(event) => {
                        // Opened in another tab or window, so this one stays as it is.
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                          return;
                        event.preventDefault();
                        onClose();
                        onOpenMessage(eventId);
                      }}
                      className="rounded-sm text-info-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      {gt`${{ person: displayName(author, overview.people) }}, ${{ time: citedTime(createdAt) }}`}
                    </Link>
                  ))}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <p className="text-messaging-muted text-xs">
        {writtenBy
          ? gt`Written by ${{ model: writtenBy.model }} on ${{ provider: writtenBy.provider }} from ${{ count: summary.messageCount }} messages. It can be wrong: check the messages it links to.`
          : gt`Written from ${{ count: summary.messageCount }} messages. It can be wrong: check the messages it links to.`}
        {summary.truncated ? (
          <>
            {" "}
            <T>There were too many messages, so the oldest were left out.</T>
          </>
        ) : null}
      </p>
    </div>
  );
}

const citedTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
