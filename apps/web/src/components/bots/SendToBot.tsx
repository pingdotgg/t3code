import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import { BotIcon, SendIcon } from "lucide-react";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { readLocalApi } from "~/localApi";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentIdentities } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { operationIdFor } from "../teamRelay/teamRelayChat.logic";
import { useAtomCommand } from "~/state/use-atom-command";
import { findPaneByTargetKey, useSplitViewStore } from "../../splitViewStore";
import { openTargetBeside } from "../split/openInSplit";
import { paneTargetKey, paneTargetToHref, type PaneTarget } from "../split/paneTargets";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { usePortalContainer } from "../ui/portal-container";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { readBotComposerDraft, useBotComposerDrafts } from "./botComposerDrafts";
import { useBotsEnabledEnvironmentIds } from "./botPresentation";
import {
  buildBotTargets,
  duplicateBotNames,
  formatBotHandoff,
  handoffIneligible,
  isOwnBot,
  planHandoff,
  type BotHandoff,
  type BotHandoffSource,
  type BotTarget,
  type BotTargetIneligibleReason,
  type DraftChoice,
  type HandoffPlan,
  type LocalBotGroup,
} from "./sendToBot.logic";

export type { BotHandoff, BotHandoffSource, BotTarget } from "./sendToBot.logic";

export type HandoffDelivery =
  | { readonly ok: true; readonly sent: boolean }
  | { readonly ok: false; readonly message: string };

/** What the dialog needs from the app; tests pass fakes. */
export interface SendToBotPort {
  readonly targets: ReadonlyArray<BotTarget>;
  readonly loading: boolean;
  /** Directories that could not be read, shown so a missing bot isn't a mystery. */
  readonly loadErrors: ReadonlyArray<string>;
  /** The bot's unsent new-conversation draft; null where the app can't read one. */
  readonly readDraft: (target: BotTarget) => string | null;
  /** `operationId` stays the same when the same text is retried to the same bot. */
  readonly deliver: (
    target: BotTarget,
    plan: HandoffPlan,
    operationId: string,
  ) => Promise<HandoffDelivery>;
}

/** Every bots-enabled server's list at once; the key is their ids joined by newlines. */
const localBotListsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (key === "" ? [] : (key.split("\n") as EnvironmentId[])).map((environmentId) => ({
      environmentId,
      result: get(botsEnvironment.list({ environmentId, input: {} })),
      canMessage: get(botsEnvironment.message.permissionAtom(environmentId)),
    })),
  ).pipe(Atom.withLabel(`bots:send-to-bot:local:${key}`)),
);

function useLocalBotGroups(): {
  readonly groups: ReadonlyArray<LocalBotGroup>;
  readonly loading: boolean;
  readonly errors: ReadonlyArray<string>;
} {
  const gt = useGT();
  const environmentIds = useBotsEnabledEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const entries = useAtomValue(localBotListsAtom(environmentIds.join("\n")));
  const labelOf = (environmentId: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === environmentId)?.label ?? environmentId;
  const groups: LocalBotGroup[] = [];
  const errors: string[] = [];
  let loading = false;
  for (const entry of entries) {
    const data = AsyncResult.getOrElse(entry.result, () => null);
    if (data !== null) {
      groups.push({
        environmentId: entry.environmentId,
        label: labelOf(entry.environmentId),
        canMessage: entry.canMessage,
        bots: data.bots,
      });
    } else if (entry.result._tag === "Failure") {
      errors.push(gt`Could not list the bots on ${{ server: labelOf(entry.environmentId) }}.`);
    } else {
      loading = true;
    }
  }
  return { groups, loading, errors };
}

function useBotTargets(): Pick<SendToBotPort, "targets" | "loading" | "loadErrors"> {
  const gt = useGT();
  const local = useLocalBotGroups();
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const status = useEnvironmentQuery(
    relayEnvironmentId
      ? teamRelayEnvironment.status({ environmentId: relayEnvironmentId, input: {} })
      : null,
  );
  const identity = status.data?.state === "connected" ? status.data.identity : null;
  const relayBots = useEnvironmentQuery(
    relayEnvironmentId && identity
      ? teamRelayEnvironment.bots({ environmentId: relayEnvironmentId, input: {} })
      : null,
  );
  const canMessageRelay = useAtomValue(
    teamRelayEnvironment.chatAction.permissionAtom(relayEnvironmentId ?? ("" as EnvironmentId)),
  );
  const relay =
    relayEnvironmentId && identity && relayBots.data
      ? {
          environmentId: relayEnvironmentId,
          canMessage: canMessageRelay,
          myPersonId: identity.personId,
          bots: relayBots.data,
          ownerName: () => null,
        }
      : null;
  const loadErrors = [
    ...local.errors,
    ...(relayBots.error
      ? [gt`Could not list your org's team bots: ${{ error: relayBots.error }}`]
      : []),
  ];
  return {
    targets: buildBotTargets(local.groups, relay),
    loading: local.loading || status.isPending || relayBots.isPending,
    loadErrors,
  };
}

/** Opens `target` in a pane beside the current one, or moves an open pane for the same bot to it. */
function useOpenBeside() {
  const navigate = useNavigate();
  return (target: PaneTarget) => {
    const store = useSplitViewStore.getState();
    const existing = findPaneByTargetKey(store.columns, paneTargetKey(target));
    if (existing !== null) {
      store.navigatePane(existing.id, target);
      store.focusPane(existing.id, { announce: true });
      return;
    }
    if (!openTargetBeside(target)) void navigate({ href: paneTargetToHref(target) });
  };
}

function useSendToBotPort(): SendToBotPort {
  const gt = useGT();
  const { targets, loading, loadErrors } = useBotTargets();
  const openBeside = useOpenBeside();
  const setDraft = useBotComposerDrafts((state) => state.setDraft);
  const message = useAtomCommand(botsEnvironment.message, {
    label: "send a handoff to a bot",
    reportFailure: false,
  });
  const deliverLocal = async (
    target: Extract<BotTarget, { kind: "local" }>,
    plan: HandoffPlan,
  ): Promise<HandoffDelivery> => {
    const hub = {
      kind: "bot-hub",
      scope: "local",
      environmentId: target.environmentId,
      botId: target.botId,
    } as const;
    if (plan.send === null) {
      setDraft(target.environmentId, target.botId, plan.draft);
      openBeside({ ...hub, chat: "new" });
      return { ok: true, sent: false };
    }
    const result = await message({
      environmentId: target.environmentId,
      input: { botId: target.botId, text: plan.send },
    });
    if (result._tag !== "Success") {
      const reason = botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`;
      return {
        ok: false,
        message: gt`${{ name: target.name }} did not get the message: ${{ reason }}`,
      };
    }
    openBeside({ ...hub, chat: result.value.threadId });
    return { ok: true, sent: true };
  };

  return {
    targets,
    loading,
    loadErrors,
    readDraft: (target) =>
      target.kind === "local" ? readBotComposerDraft(target.environmentId, target.botId) : null,
    // Messaging bots are never offered (`relay-new-conversation`): a post there would continue
    // the old conversation, and a handoff always starts a new one.
    deliver: async (target, plan) =>
      target.kind === "local"
        ? deliverLocal(target, plan)
        : { ok: false, message: gt`A handoff can't start a new conversation over Messaging.` },
  };
}

function useIneligibleLabel() {
  const gt = useGT();
  return (reason: BotTargetIneligibleReason): string => {
    switch (reason) {
      case "bot-disabled":
        return gt`Turned off. Turn it on in its settings to send to it.`;
      case "no-permission":
        return gt`You don't have permission to message bots on this server.`;
      case "relay-bot-disabled":
        return gt`Disabled by an org admin.`;
      case "relay-bot-pending":
        return gt`Waiting for an admin's approval.`;
      case "relay-personal-not-yours":
        return gt`Someone else's personal bot. It only works for its owner.`;
      case "relay-personal-elsewhere":
        return gt`Your personal bot on another computer. Send from there.`;
      case "relay-no-permission":
        return gt`You can't start Messaging conversations.`;
      case "relay-new-conversation":
        return gt`Over Messaging this would continue your old conversation. A handoff always starts a new one; message it from Messaging instead.`;
      case "internal-not-own-bot":
        return gt`Has internal-note text. Only your own bots can get it.`;
    }
  };
}

/** The picker and confirmation. Nothing is sent until the person presses Send. */
export function SendToBotDialogView({
  open,
  onOpenChange,
  handoff,
  port,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly handoff: BotHandoff;
  readonly port: SendToBotPort;
}) {
  const gt = useGT();
  const ineligibleLabel = useIneligibleLabel();
  const describeTarget = (entry: BotTarget) =>
    "server" in entry.detail
      ? gt`On ${{ server: entry.detail.server }}`
      : entry.detail.mine
        ? gt`Yours · host ${{ host: entry.detail.host }}`
        : entry.detail.owner !== null
          ? gt`Owner: ${{ owner: entry.detail.owner }} · host ${{ host: entry.detail.host }}`
          : gt`Org bot · host ${{ host: entry.detail.host }}`;
  const [targetId, setTargetId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [choice, setChoice] = useState<DraftChoice>("keep-separate");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState<{ readonly name: string; readonly sent: boolean } | null>(null);
  const [operation, setOperation] = useState<{ readonly key: string; readonly id: string } | null>(
    null,
  );

  const duplicates = duplicateBotNames(port.targets);
  const target = port.targets.find((entry) => entry.id === targetId) ?? null;
  const draft = target !== null ? port.readDraft(target) : null;
  const hasDraft = draft !== null && draft.trim() !== "";
  const ineligibleOf = (entry: BotTarget) => handoffIneligible(entry, handoff);
  const hasInternalText = (handoff.internalText?.trim() ?? "") !== "";
  // Internal notes go only to the person's own bots, and the dialog says so before sending.
  const includeInternal = target !== null && isOwnBot(target) && hasInternalText;
  const sendsInternal =
    target !== null && isOwnBot(target) && (handoff.internal === true || includeInternal);
  const formatted = formatBotHandoff(handoff, note, { includeInternal });
  const effectiveChoice: DraftChoice = hasDraft ? choice : "keep-separate";

  const send = async () => {
    if (target === null || ineligibleOf(target) !== null || !formatted.ok) return;
    const plan = planHandoff(draft ?? "", formatted.text, effectiveChoice);
    const op = operationIdFor(operation, `${target.id}\u0000${plan.send ?? ""}`);
    setOperation(op);
    setBusy(true);
    setFailure(null);
    const result = await port.deliver(target, plan, op.id);
    setBusy(false);
    if (!result.ok) {
      setFailure(result.message);
      return;
    }
    setDone({ name: target.name, sent: result.sent });
  };

  const selectionPreview = handoff.selectedText ?? handoff.itemText ?? "";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogPopup showCloseButton={!busy} className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {handoff.selectedText !== null ? <T>Send selection to a bot</T> : <T>Send to a bot</T>}
          </DialogTitle>
          <DialogDescription>
            {gt`${{ module: handoff.source.module }} ${{ item: handoff.source.itemRef }} · ${{ section: handoff.source.section }}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {done !== null ? (
              <p role="status" className="text-sm">
                {done.sent
                  ? gt`Sent to ${{ name: done.name }}. It's open beside Work and starts on it now.`
                  : gt`Added to your draft for ${{ name: done.name }}. Nothing was sent; review it beside Work and send when ready.`}
              </p>
            ) : (
              <>
                <blockquote
                  aria-label={gt`Text to send`}
                  className="max-h-32 overflow-y-auto rounded-md border border-border bg-muted/30 px-3 py-2 text-xs whitespace-pre-wrap"
                >
                  {selectionPreview}
                </blockquote>
                {formatted.ok ? (
                  formatted.truncated !== null ? (
                    <p className="text-xs text-muted-foreground">
                      {gt`Too long for one message: the bot gets the first ${{ shown: formatted.truncated.shown }} of ${{ total: formatted.truncated.total }} characters, with a note saying the rest was cut.`}
                    </p>
                  ) : null
                ) : (
                  <p role="alert" className="text-sm text-destructive">
                    {formatted.reason === "empty"
                      ? gt`There is no text to send.`
                      : gt`Your note is too long to send with the text (${{ length: formatted.length }} characters). Shorten it.`}
                  </p>
                )}
                <fieldset className="space-y-2">
                  <legend className="mb-1 text-sm font-medium">
                    <T>Bot</T>
                  </legend>
                  {port.loading && port.targets.length === 0 ? (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Spinner className="size-4" />
                      <T>Loading bots…</T>
                    </p>
                  ) : port.targets.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      <T>
                        No bots to send to. Turn on Bots in Settings → Labs, or connect Messaging to
                        reach your org's team bots.
                      </T>
                    </p>
                  ) : (
                    <RadioGroup
                      aria-label={gt`Bot`}
                      value={targetId ?? ""}
                      onValueChange={(value) => {
                        setTargetId(typeof value === "string" ? value : null);
                        setFailure(null);
                      }}
                      className="max-h-56 overflow-y-auto"
                    >
                      {port.targets.map((entry) => {
                        const ineligible = ineligibleOf(entry);
                        return (
                          <label
                            key={entry.id}
                            data-bot-target={entry.id}
                            className="flex cursor-pointer items-start gap-3 rounded-md px-2 py-1.5 hover:bg-accent/40 has-data-disabled:cursor-not-allowed"
                          >
                            <Radio
                              value={entry.id}
                              disabled={ineligible !== null}
                              className="mt-0.5"
                            />
                            <span className="min-w-0 text-sm">
                              <span className="flex items-center gap-1.5 font-medium">
                                <BotIcon aria-hidden className="size-3.5" />
                                {entry.name}
                                <Badge variant="outline">
                                  {entry.botKind === "team" ? gt`Team` : gt`Personal`}
                                </Badge>
                                {entry.kind === "relay" ? (
                                  <Badge variant="outline">{gt`via Messaging`}</Badge>
                                ) : null}
                              </span>
                              <span
                                className={
                                  duplicates.has(entry.name.trim().toLowerCase())
                                    ? "block text-xs text-foreground"
                                    : "block text-xs text-muted-foreground"
                                }
                              >
                                {describeTarget(entry)}
                              </span>
                              {ineligible !== null ? (
                                <span className="block text-xs text-muted-foreground">
                                  {ineligibleLabel(ineligible)}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        );
                      })}
                    </RadioGroup>
                  )}
                  {port.loadErrors.map((error) => (
                    <p key={error} role="alert" className="text-xs text-destructive">
                      {error}
                    </p>
                  ))}
                </fieldset>
                <label className="block space-y-1 text-sm">
                  <span className="font-medium">
                    <T>What should it do? (optional)</T>
                  </span>
                  <Textarea
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    rows={2}
                    disabled={busy}
                  />
                </label>
                {target?.kind === "local" && hasDraft ? (
                  <fieldset className="space-y-2">
                    <legend className="mb-1 text-sm font-medium">
                      {gt`${{ name: target.name }} already has an unsent draft`}
                    </legend>
                    <RadioGroup
                      aria-label={gt`Your draft`}
                      value={choice}
                      onValueChange={(value) => {
                        if (
                          value === "keep-separate" ||
                          value === "send-draft-first" ||
                          value === "add-to-draft"
                        )
                          setChoice(value);
                      }}
                    >
                      <label className="flex items-start gap-3 text-sm">
                        <Radio value="keep-separate" className="mt-0.5" />
                        <span>
                          <T>Send this alone; keep my draft as it is</T>
                        </span>
                      </label>
                      <label className="flex items-start gap-3 text-sm">
                        <Radio value="send-draft-first" className="mt-0.5" />
                        <span>
                          <T>Send my draft followed by this; my draft stays in the composer</T>
                        </span>
                      </label>
                      <label className="flex items-start gap-3 text-sm">
                        <Radio value="add-to-draft" className="mt-0.5" />
                        <span>
                          <T>Don't send yet: add this to the end of my draft</T>
                        </span>
                      </label>
                    </RadioGroup>
                  </fieldset>
                ) : null}
                {sendsInternal && target !== null ? (
                  <p
                    role="note"
                    className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
                  >
                    {gt`This includes internal notes. They'll stay in ${{ name: target.name }}'s conversation history.`}
                  </p>
                ) : hasInternalText && target !== null ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Internal notes are left out: only your own bots can get them.</T>
                  </p>
                ) : null}
                {target?.kind === "local" ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Starts a new conversation. The bot works with its own tools and access; this
                      doesn't give it any more.
                    </T>
                  </p>
                ) : null}
                {failure ? (
                  <p role="alert" className="text-sm text-destructive">
                    {failure}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          {done !== null ? (
            <DialogClose render={<Button />}>
              <T>Done</T>
            </DialogClose>
          ) : (
            <>
              <DialogClose render={<Button variant="outline" disabled={busy} />}>
                <T>Cancel</T>
              </DialogClose>
              <Button
                disabled={busy || target === null || ineligibleOf(target) !== null || !formatted.ok}
                onClick={() => void send()}
              >
                {busy ? (
                  <Spinner className="size-4" />
                ) : (
                  <SendIcon aria-hidden className="size-4" />
                )}
                {target === null
                  ? gt`Send`
                  : effectiveChoice === "add-to-draft"
                    ? gt`Add to ${{ name: target.name }}'s draft`
                    : gt`Send to ${{ name: target.name }}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const SendToBotPortContext = createContext<SendToBotPort | null>(null);

/** Replaces the app's bot directory and delivery below it; tests use it to send nowhere. */
export function SendToBotPortProvider({
  port,
  children,
}: {
  readonly port: SendToBotPort;
  readonly children: ReactNode;
}) {
  return <SendToBotPortContext value={port}>{children}</SendToBotPortContext>;
}

/** The app-wired dialog. Mounts its directory queries only while open. */
function SendToBotDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly handoff: BotHandoff;
}) {
  const override = use(SendToBotPortContext);
  if (!props.open) return null;
  if (override !== null) return <SendToBotDialogView {...props} port={override} />;
  return <SendToBotDialogBody {...props} />;
}

function SendToBotDialogBody(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly handoff: BotHandoff;
}) {
  const port = useSendToBotPort();
  return <SendToBotDialogView {...props} port={port} />;
}

/** A button that hands a whole item to a bot. `getHandoff` runs on click, so it reads fresh data. */
export function SendToBotButton({
  getHandoff,
  size = "xs",
  children,
}: {
  readonly getHandoff: () => BotHandoff;
  readonly size?: "xs" | "sm";
  readonly children?: ReactNode;
}) {
  const [handoff, setHandoff] = useState<BotHandoff | null>(null);
  return (
    <>
      <Button size={size} variant="outline" onClick={() => setHandoff(getHandoff())}>
        <BotIcon aria-hidden />
        {children ?? <T>Send to a bot</T>}
      </Button>
      {handoff !== null ? (
        <SendToBotDialog
          open
          handoff={handoff}
          onOpenChange={(next) => {
            if (!next) setHandoff(null);
          }}
        />
      ) : null}
    </>
  );
}

const SECTION_ATTRIBUTE = "data-bot-handoff-section";
const INTERNAL_ATTRIBUTE = "data-bot-handoff-internal";

interface CapturedSelection {
  readonly text: string;
  /** The selection touches an element marked `data-bot-handoff-internal`. */
  readonly internal: boolean;
  /** Null when the selection is outside every marked section. */
  readonly section: string | null;
  readonly rect: DOMRect;
}

/** The current selection when it lies inside `container`, as the person sees it. */
function captureSelection(view: Window, container: HTMLElement): CapturedSelection | null {
  const native = view.getSelection();
  if (!native || native.isCollapsed || native.rangeCount === 0) return null;
  const range = native.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const text = native.toString();
  if (text.trim() === "") return null;
  return {
    text,
    internal: [...container.querySelectorAll(`[${INTERNAL_ATTRIBUTE}]`)].some((element) =>
      range.intersectsNode(element),
    ),
    section: selectionSections(range, container),
    rect: range.getBoundingClientRect(),
  };
}

/** The sections a range touches, in order, from `data-bot-handoff-section` ancestors. */
function selectionSections(range: Range, container: HTMLElement): string | null {
  const sectionOf = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    const section = element?.closest(`[${SECTION_ATTRIBUTE}]`);
    return section && container.contains(section) ? section.getAttribute(SECTION_ATTRIBUTE) : null;
  };
  const names = [sectionOf(range.startContainer), sectionOf(range.endContainer)].filter(
    (name): name is string => name !== null && name !== "",
  );
  const unique = [...new Set(names)];
  return unique.length === 0 ? null : unique.join(" → ");
}

/**
 * Wraps rendered text so selecting part of it offers "Send to a bot", next to the selection and in
 * the right-click menu. The selected text is sent exactly as selected. Mark parts with
 * `data-bot-handoff-section="…"` to name where a passage came from, and internal notes with
 * `data-bot-handoff-internal`: a selection touching one goes only to the person's own bots.
 */
export function SendToBotSelectionArea({
  source,
  defaultSection,
  className,
  children,
}: {
  readonly source: Omit<BotHandoffSource, "section">;
  readonly defaultSection: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{
    readonly captured: CapturedSelection;
    readonly rect: DOMRect;
  } | null>(null);
  const [handoff, setHandoff] = useState<BotHandoff | null>(null);
  const toHandoff = (captured: CapturedSelection): BotHandoff => ({
    source: { ...source, section: captured.section ?? defaultSection },
    selectedText: captured.text,
    ...(captured.internal ? { internal: true } : {}),
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the document's text selection inside this area
  useEffect(() => {
    if (container === null) return;
    const clear = () => setSelection(null);
    const update = () => {
      const captured = captureSelection(view, container);
      if (
        captured === null ||
        !isSelectionRectVisible(captured.rect, [container.getBoundingClientRect()])
      ) {
        clear();
        return;
      }
      setSelection({ captured, rect: captured.rect });
    };
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
    };
  }, [container, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- places the floating action beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection || container === null) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    const bounds = container.getBoundingClientRect();
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      bounds,
      selection: selection.rect,
      anchorLeft: selection.rect.left,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  const open = (captured: CapturedSelection) => {
    setSelection(null);
    setHandoff(toHandoff(captured));
  };

  return (
    <div
      ref={setContainer}
      className={className}
      onContextMenu={(event) => {
        const captured = container === null ? null : captureSelection(view, container);
        const api = readLocalApi();
        if (captured === null || !api) return;
        event.preventDefault();
        const position = { x: event.clientX, y: event.clientY };
        void api.contextMenu
          .show(
            [
              { id: "send-to-bot", label: gt`Send selection to a bot…` },
              { id: "copy", label: gt`Copy` },
            ],
            position,
          )
          .then((chosen) => {
            if (chosen === "send-to-bot") open(captured);
            if (chosen === "copy") void navigator.clipboard?.writeText(captured.text);
          });
      }}
    >
      {children}
      {selection !== null
        ? createPortal(
            <div
              ref={toolbarRef}
              role="toolbar"
              aria-label={gt`Selection actions`}
              className="fixed z-50 flex rounded-lg border border-border bg-popover p-0.5 shadow-md"
            >
              <Button size="xs" variant="ghost" onClick={() => open(selection.captured)}>
                <BotIcon aria-hidden />
                <T>Send to a bot</T>
              </Button>
            </div>,
            portalContainer ?? view.document.body,
          )
        : null}
      {handoff !== null ? (
        <SendToBotDialog
          open
          handoff={handoff}
          onOpenChange={(next) => {
            if (!next) setHandoff(null);
          }}
        />
      ) : null}
    </div>
  );
}
