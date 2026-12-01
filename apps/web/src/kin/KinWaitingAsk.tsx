import { useAtomValue } from "@effect/atom-react";
import {
  KIN_CARD_REREAD_COPY,
  KIN_CHOICE_DISMISS_COPY,
  kinChoiceFailureNotice,
} from "@t3tools/client-runtime/kin/kinChoicePresentation";
import { KIN_RETRY, kinFailure } from "@t3tools/client-runtime/kin/kinAnswers";
import { createKinCardActions } from "@t3tools/client-runtime/kin/kinDeferralPresentation";
import {
  kinAskTapInput,
  kinAskWidgetView,
  type KinAskButtonView,
} from "@t3tools/client-runtime/kin/kinAskBlocks";
import {
  kinWaitingAskInput,
  type KinWaitingAskView,
} from "@t3tools/client-runtime/kin/kinWaitingAsk";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  KIN_CHOICE_DISMISS_ACTION,
  type EnvironmentId,
  type KinAskId,
  type KinPersonId,
  type KinWaitingItem,
  type KinWidget,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { Dialog, DialogPanel, DialogPopup } from "../components/ui/dialog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useKinAskViewer } from "./KinAskBlocks";
import { KinCard } from "./KinCards";
import { randomUUID } from "../lib/utils";
import { useAtomCommand } from "../state/use-atom-command";
import { kinClient } from "./kinClient";

interface KinWaitingAskProps {
  readonly ask: KinWaitingAskView;
  /** The row as the host last sent it; a new one is a fresh read. */
  readonly item: KinWaitingItem;
  /** Who answers: the viewer, not always the row's person (a co-owner's owner-level ask). */
  readonly viewerPersonId: KinPersonId | null;
  readonly environmentId: EnvironmentId;
  /** Reads Waiting on you again from the host. */
  readonly onReread: () => void;
}

const KIN_WAITING_ONE_ASK_COPY = { open: "Open", unread: "Couldn't load this question." } as const;

/** An open question in Waiting on you: an ask by its id, else the question as before. */
export function KinWaitingAsk(props: KinWaitingAskProps) {
  const askId = props.item.askId;
  return askId === undefined ? (
    <KinWaitingQuestion {...props} />
  ) : (
    <KinWaitingOneAsk {...props} askId={askId} />
  );
}

/** The host's status for the ask, as one line. */
function KinWaitingAskFacts(props: { readonly ask: KinWaitingAskView }) {
  return props.ask.status === null ? null : (
    <p className="text-xs text-muted-foreground">{props.ask.status}</p>
  );
}

/**
 * An ask in Waiting on you, short: its status, its main button and Open,
 * which shows the whole card. A card with fields to fill, or one this build can't draw, opens
 * first. The card is read once by id, as its in-place line reads it.
 */
function KinWaitingOneAsk(props: KinWaitingAskProps & { readonly askId: KinAskId }) {
  const { environmentId, item } = props;
  const read = kinClient.askCard({ environmentId, input: { askId: props.askId } });
  const result = useAtomValue(read);
  const card = Option.getOrNull(AsyncResult.value(result));
  const viewer = useKinAskViewer(environmentId, props.viewerPersonId);
  const canAct = useAtomValue(kinClient.widgetAction.permissionAtom(environmentId));
  const post = useAtomCommand(kinClient.widgetAction, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [behind, setBehind] = useState<KinWaitingItem | null>(null);
  const rereading = behind === item;
  if (card === null && AsyncResult.isFailure(result)) return <KinWaitingQuestion {...props} />;
  if (card?.kind === "line") return null;
  const widget = card?.ask.widget ?? null;
  const view = widget === null ? null : kinAskWidgetView(widget, viewer);
  if (view !== null && view.kind !== "blocks") return <KinWaitingQuestion {...props} />;
  const main =
    view === null || view.ask.length > 0 ? null : (view.buttons.find((one) => one.main) ?? null);
  const tap = async (button: KinAskButtonView) => {
    if (widget === null || view === null || pending !== null) return;
    const outcome = await createKinCardActions<KinWidget, string>({
      newId: randomUUID,
      toInput: (target, _buttonId, id) => kinAskTapInput(target, view, button, {}, id),
      failureNotice: kinChoiceFailureNotice,
      post: async (input) => {
        const posted = await post({ environmentId, input });
        return AsyncResult.isFailure(posted)
          ? { ok: false, cause: squashAtomCommandFailure(posted) }
          : { ok: true };
      },
    })(widget, button.id, () => {
      setPending(button.id);
      setProblem(null);
    });
    if (outcome.status === "ignored") return;
    setPending(null);
    appAtomRegistry.refresh(read);
    if (outcome.status !== "failed") return;
    if (outcome.behind === true) {
      setBehind(item);
      props.onReread();
    } else setProblem(outcome.notice.text);
  };
  return (
    <div className="flex flex-col gap-1.5 px-2 pb-2">
      <KinWaitingAskFacts ask={props.ask} />
      {rereading ? (
        <p role="alert" className="text-xs font-medium text-warning-foreground">
          {KIN_CARD_REREAD_COPY.checking}
        </p>
      ) : widget === null ? null : (
        <div className="flex flex-col gap-1.5">
          {main?.line == null ? null : <p className="text-xs text-muted-foreground">{main.line}</p>}
          <div className="flex flex-wrap gap-1.5">
            {main === null || !canAct ? null : (
              <Button
                size="compact"
                disabled={pending !== null || !main.mayTap}
                aria-busy={pending === main.id}
                onClick={() => void tap(main)}
              >
                {main.label}
              </Button>
            )}
            <Button
              size="compact"
              variant={main === null || !canAct ? "default" : "ghost"}
              aria-haspopup="dialog"
              onClick={() => setOpen(true)}
            >
              {KIN_WAITING_ONE_ASK_COPY.open}
            </Button>
          </div>
        </div>
      )}
      {problem === null || rereading ? null : (
        <p role="alert" className="text-xs font-medium text-destructive-foreground">
          {problem}
        </p>
      )}
      {widget === null ? null : (
        <KinAskDialog
          askId={props.askId}
          environmentId={environmentId}
          orgId={item.orgId}
          viewerPersonId={props.viewerPersonId}
          label={item.question ?? KIN_WAITING_ONE_ASK_COPY.open}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </div>
  );
}

/**
 * One ask's whole card in a dialog, read by id: Waiting on you's Open, and a Needs-you row whose
 * card is in a chat the viewer isn't in.
 */
export function KinAskDialog(props: {
  readonly askId: KinAskId;
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly viewerPersonId: KinPersonId | null;
  readonly label: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const read = kinClient.askCard({
    environmentId: props.environmentId,
    input: { askId: props.askId },
  });
  const result = useAtomValue(read);
  const card = Option.getOrNull(AsyncResult.value(result));
  const failure = AsyncResult.isFailure(result)
    ? kinFailure(result.cause, KIN_WAITING_ONE_ASK_COPY.unread)
    : null;
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup aria-label={props.label}>
        <DialogPanel>
          {card?.kind === "card" ? (
            <KinCard
              widget={card.ask.widget}
              environmentId={props.environmentId}
              orgId={props.orgId}
              viewerPersonId={props.viewerPersonId}
              heldFor={null}
              onTapped={() => appAtomRegistry.refresh(read)}
            />
          ) : card?.kind === "line" ? (
            <p className="text-sm text-muted-foreground">{KIN_CARD_REREAD_COPY.settled}</p>
          ) : failure !== null ? (
            <div className="flex flex-col items-start gap-2">
              <p role="alert" className="text-sm text-destructive-foreground">
                {failure.text}
              </p>
              {failure.retry ? (
                <Button
                  size="compact"
                  variant="outline"
                  onClick={() => appAtomRegistry.refresh(read)}
                >
                  {KIN_RETRY}
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{KIN_CARD_REREAD_COPY.checking}</p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * An agent's open question in Waiting on you: what it will do and when, its answers to tap here,
 * and Dismiss. A tap answers it as the card's own would; the row leaves once the host settles it.
 * A tap the host refuses as settled or changed hides the answers and reads the list again.
 */
function KinWaitingQuestion(props: KinWaitingAskProps) {
  const { ask, environmentId } = props;
  const canAct = useAtomValue(kinClient.widgetAction.permissionAtom(environmentId));
  const post = useAtomCommand(kinClient.widgetAction, { reportFailure: false });
  const actions = useRef<ReturnType<
    typeof createKinCardActions<KinWaitingAskView["target"], string>
  > | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Held for the row the refused tap saw: the host's next read of it clears this.
  const [behind, setBehind] = useState<KinWaitingItem | null>(null);
  const rereading = behind === props.item;
  const press = async (optionId: string) => {
    if (actions.current === null)
      actions.current = createKinCardActions<KinWaitingAskView["target"], string>({
        newId: randomUUID,
        toInput: kinWaitingAskInput,
        failureNotice: kinChoiceFailureNotice,
        post: async (input) => {
          const result = await post({ environmentId, input });
          return AsyncResult.isFailure(result)
            ? { ok: false, cause: squashAtomCommandFailure(result) }
            : { ok: true };
        },
      });
    const outcome = await actions.current(ask.target, optionId, () => {
      setPending(optionId);
      setProblem(null);
    });
    if (outcome.status === "ignored") return;
    if (outcome.status === "failed") {
      setPending(null);
      if (outcome.behind === true) {
        setBehind(props.item);
        props.onReread();
      } else setProblem(outcome.notice.text);
    }
  };
  return (
    <div className="flex flex-col gap-1.5 px-2 pb-2">
      <p className="text-xs text-muted-foreground">{ask.line}</p>
      <KinWaitingAskFacts ask={ask} />
      {rereading ? (
        <p role="alert" className="text-xs font-medium text-warning-foreground">
          {KIN_CARD_REREAD_COPY.checking}
        </p>
      ) : canAct ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Answer">
          {ask.options.map((option) => (
            <Button
              key={option.optionId}
              size="compact"
              variant="outline"
              disabled={pending !== null}
              aria-label={option.isDefault ? `${option.label}, the default` : option.label}
              onClick={() => void press(option.optionId)}
            >
              {option.label}
            </Button>
          ))}
          <Button
            size="compact"
            variant="ghost"
            disabled={pending !== null}
            aria-label={KIN_CHOICE_DISMISS_COPY.dismissName}
            onClick={() => void press(KIN_CHOICE_DISMISS_ACTION)}
          >
            {KIN_CHOICE_DISMISS_COPY.dismiss}
          </Button>
        </div>
      ) : null}
      {problem === null || rereading ? null : (
        <p role="alert" className="text-xs font-medium text-destructive-foreground">
          {problem}
        </p>
      )}
    </div>
  );
}
