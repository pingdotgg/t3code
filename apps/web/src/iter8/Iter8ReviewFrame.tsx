import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopPreviewBridge,
  EnvironmentId,
  Iter8Intent,
  Iter8Note,
  Iter8Page,
  Iter8ReviewSnapshot,
  Iter8SendRefusal,
  Iter8SendRoundInput,
  Iter8Viewport,
  PreviewAnnotationSubmissionResult,
} from "@t3tools/contracts";
import { iter8PageAddress } from "@t3tools/shared/preview";
import { useGT, plural, part } from "gt-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { toastManager } from "~/components/ui/toast";
import { isEditableFocused } from "~/lib/editableFocus";
import { isMacPlatform, randomUUID } from "~/lib/utils";
import { createIter8Note, deleteIter8Note, sendIter8Round, updateIter8Note } from "~/rpc/iter8";
import { useAtomCommand } from "~/state/use-atom-command";
import { Iter8NoteComposer } from "./Iter8NoteComposer";
import { Iter8ReviewBar } from "./Iter8ReviewBar";
import { type Iter8PaneView, Iter8ReviewPane } from "./Iter8ReviewPane";
import {
  bindingView,
  createNoteInput,
  groupNotesByPath,
  type Iter8Binding,
  pageBinding,
  pageSessions,
  regionNoteInput,
  reviewPins,
  roundStatus,
  sendAvailability,
} from "./iter8Review.logic";
import { useIter8Review, useIter8RoundLabel } from "./useIter8Review";

export type Iter8ReviewPins = Parameters<DesktopPreviewBridge["setReviewPins"]>[1];

/** The visible page a written note is about, read when the reviewer saves it. */
export interface Iter8ComposeTarget {
  readonly viewport: Iter8Viewport;
  readonly theme: "light" | "dark";
}

interface Refusal {
  readonly pageId: string;
  readonly tabId: string | null;
  readonly stateKey: string;
  readonly loadKey: string | null;
  readonly reason: Iter8SendRefusal;
}

interface SeenLoad {
  readonly loadKey: string;
  readonly generation: number | undefined;
  /** Set after this dock paired the page: the next generation the snapshot shows is the one seen. */
  readonly pairedFrom?: number;
}

/** What a session refusal was about: it stops applying once any of this changes. */
function refusalStateKey(snapshot: Iter8ReviewSnapshot, page: Iter8Page, binding: Iter8Binding) {
  const owner = pageSessions(snapshot, page).find((session) => session.ownerId === page.ownerId);
  return JSON.stringify([
    page.ownerId,
    owner?.state ?? null,
    binding,
    page.rounds.map((round) => [round.id, round.stage]),
    page.notes.map((note) => [note.id, note.status, note.roundId, note.intent, note.body]),
  ]);
}

function seenKey(tabId: string | null, pageId: string): string {
  return JSON.stringify([tabId, pageId]);
}

export function Iter8ReviewFrame({
  environmentId,
  url,
  children,
  pickNote,
  cancelPickNote,
  composeNote,
  setPins,
  pinsTargetId,
  pageLoadKey,
  threadCwd,
  navigate,
  openExternally,
  openExternallyUnavailable,
}: {
  environmentId: EnvironmentId;
  url: string;
  children: ReactNode;
  /** Null where the browser cannot pick elements: web, and server-rendered tabs. */
  pickNote: (() => Promise<PreviewAnnotationSubmissionResult | null>) | null;
  cancelPickNote: (() => void) | null;
  /** Where picking is unavailable, lets the reviewer write a note about the visible page. */
  composeNote: (() => Iter8ComposeTarget | null) | null;
  setPins: ((pins: Iter8ReviewPins) => void) | null;
  /** Names the tab: `setPins` draws on its guest, and picks and seen loads belong to it. */
  pinsTargetId: string | null;
  /** Changes on every finished load or reload of the tab's page; null before the first. */
  pageLoadKey: string | null;
  /** The thread's working directory, where an agent session it could pair with runs. */
  threadCwd: string | null;
  navigate: (url: string) => void;
  openExternally: (url: string) => void;
  /** Why the page cannot open in a normal tab, in words; null when it can. */
  openExternallyUnavailable: string | null;
}) {
  const gt = useGT();
  const review = useIter8Review(environmentId, url);
  const roundLabel = useIter8RoundLabel();
  const canCreate = useAtomValue(createIter8Note.permissionAtom(environmentId));
  const canUpdate = useAtomValue(updateIter8Note.permissionAtom(environmentId));
  const canDelete = useAtomValue(deleteIter8Note.permissionAtom(environmentId));
  const canSend = useAtomValue(sendIter8Round.permissionAtom(environmentId));
  const createNote = useAtomCommand(createIter8Note, { reportFailure: false });
  const sendRound = useAtomCommand(sendIter8Round, { reportFailure: false });
  const [view, setView] = useState<Iter8PaneView>("notes");
  const [focusedNoteId, setFocusedNoteId] = useState<string | null>(null);
  const [pick, setPick] = useState<{ readonly tabId: string | null } | null>(null);
  const [composer, setComposer] = useState<{ readonly tabId: string | null } | null>(null);
  const [sendingPageId, setSendingPageId] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [sentNoteIds, setSentNoteIds] = useState<ReadonlySet<string>>(() => new Set());
  const [seen, setSeen] = useState<Readonly<Record<string, SeenLoad>>>({});
  const [chosenOwner, setChosenOwner] = useState<{ pageId: string; ownerId: string } | null>(null);
  const pickRef = useRef<{ readonly tabId: string | null; readonly cancel: () => void } | null>(
    null,
  );
  const composeKeyRef = useRef<string>("");
  const addNoteRef = useRef<HTMLButtonElement>(null);

  const { match, snapshot, status } = review;
  const pins = match && setPins ? reviewPins(match.page, match.path, focusedNoteId) : null;
  const pinsKey = pins === null ? null : JSON.stringify(pins);
  const pinsShown = pins !== null;
  // The caller rebuilds its bridge callbacks on every render, so the effects key on the pins.
  const currentSetPins = useEffectEvent(() => setPins);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop guest draws the pins over the page, outside React
  useEffect(() => {
    const target = currentSetPins();
    if (pinsKey === null || target === null || pinsTargetId === null) return;
    const next: Iter8ReviewPins = JSON.parse(pinsKey);
    target(next);
  }, [pinsKey, pinsTargetId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the guest keeps its pins, and iter8's own overlay hidden, until told the dock is gone
  useEffect(() => {
    const target = currentSetPins();
    if (!pinsShown || target === null || pinsTargetId === null) return;
    return () => target(null);
  }, [pinsShown, pinsTargetId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pick runs in the tab's desktop guest and must end when the dock moves to another tab or unmounts
  useEffect(() => {
    const tabId = pinsTargetId;
    return () => {
      const active = pickRef.current;
      if (active === null || active.tabId !== tabId) return;
      pickRef.current = null;
      setPick(null);
      active.cancel();
    };
  }, [pinsTargetId]);

  const page = match?.page ?? null;
  const tabSeenKey = page === null ? null : seenKey(pinsTargetId, page.id);
  const seenLoad = tabSeenKey === null ? undefined : seen[tabSeenKey];
  if (page !== null && tabSeenKey !== null) {
    if (pageLoadKey !== null && seenLoad?.loadKey !== pageLoadKey) {
      setSeen({ ...seen, [tabSeenKey]: { loadKey: pageLoadKey, generation: page.generation } });
    } else if (
      seenLoad?.pairedFrom !== undefined &&
      page.generation !== undefined &&
      page.generation !== seenLoad.pairedFrom
    ) {
      setSeen({
        ...seen,
        [tabSeenKey]: { loadKey: seenLoad.loadKey, generation: page.generation },
      });
    }
  }
  const seenGeneration =
    pageLoadKey !== null && seenLoad?.loadKey === pageLoadKey && seenLoad.pairedFrom === undefined
      ? seenLoad.generation
      : undefined;

  const composeAvailable = pickNote === null && composeNote !== null;
  const picking = pick !== null && pick.tabId === pinsTargetId;
  const composerOpen = composeAvailable && composer !== null && composer.tabId === pinsTargetId;

  const paneProps = {
    environmentId,
    snapshot,
    match,
    view,
    canAddNotes: pickNote !== null || composeAvailable,
    composeMode: composeAvailable,
    canUpdate,
    canDelete,
    focusedNoteId,
    onViewChange: setView,
    onSelectNote: (note: Iter8Note) => {
      setFocusedNoteId(note.id);
      const notePath = note.path ?? "/";
      if (match !== null && notePath !== match.path) navigate(match.page.origin + notePath);
    },
    onNavigate: navigate,
    onRetry: review.retry,
  };

  // Fixed slots keep the page at the same child position, so the dock appearing or going away
  // never remounts the webview.
  if (match === null || snapshot === null || page === null) {
    const failedOnPage = status === "failed" && iter8PageAddress(url) !== null;
    return (
      <>
        {null}
        {children}
        {failedOnPage ? <Iter8ReviewPane {...paneProps} failed onKeyDown={() => {}} /> : null}
      </>
    );
  }

  const { path } = match;
  const instance = match.instance ?? null;
  const writeBlocked =
    instance !== null && !instance.canWrite
      ? gt`iter8 is not running`
      : page.served === false
        ? gt`iter8 is not serving this page`
        : null;
  const binding = pageBinding(snapshot, page, threadCwd);
  const selectedOwner = chosenOwner?.pageId === page.id ? chosenOwner.ownerId : null;
  const availability = sendAvailability(
    { ...page, notes: page.notes.filter((item) => !sentNoteIds.has(item.id)) },
    binding,
    selectedOwner,
  );
  const stateKey = refusalStateKey(snapshot, page, binding);
  const activeRefusal =
    refusal === null || refusal.pageId !== page.id
      ? null
      : refusal.reason === "stale-generation"
        ? refusal.tabId === pinsTargetId && refusal.loadKey === pageLoadKey
          ? refusal.reason
          : null
        : refusal.stateKey === stateKey
          ? refusal.reason
          : null;
  const sessionReason = (
    reason: "no-session" | "session-ended" | "choose-session" | Iter8SendRefusal,
  ) =>
    reason === "no-session" || reason === "no-pairing"
      ? { text: gt`No session owns this page`, detail: null }
      : reason === "session-ended" || reason === "session-gone"
        ? { text: gt`The session that owns this page has ended`, detail: null }
        : reason === "choose-session"
          ? { text: gt`Choose a session to pair with`, detail: null }
          : {
              text: gt`Page reopened. Reload to send.`,
              detail: gt`iter8 reopened this page since it loaded. Reload it, then send again.`,
            };
  const blockedBy =
    activeRefusal ??
    (availability.kind === "blocked" && availability.reason !== "no-drafts"
      ? availability.reason
      : null);
  const blockedReason = blockedBy === null ? null : sessionReason(blockedBy);
  const notice = blockedReason?.text ?? null;
  const noticeDetail = blockedReason?.detail ?? null;
  const ready =
    availability.kind === "ready" && activeRefusal === null && canSend && writeBlocked === null;
  const sending = sendingPageId === page.id;
  const canWriteNotes = canCreate && writeBlocked === null;
  const shortcut = isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+Enter";
  const sendTooltip =
    noticeDetail ??
    notice ??
    (availability.kind === "ready"
      ? gt`Send ${plural({ count: availability.noteIds.length }, { one: part`${{ count: availability.noteIds.length }} note`, other: part`${{ count: availability.noteIds.length }} notes` })} as one round (${{ shortcut }})`
      : gt`Add a note first`);
  const paths = [...new Set(["/", path, ...groupNotesByPath(page).map((group) => group.path)])];
  const bindingLine = bindingView(binding, selectedOwner, (ownerId) =>
    setChosenOwner({ pageId: page.id, ownerId }),
  );
  // The binding line already says why the round has no session yet, so the bar does not repeat it.
  const bindingExplainsNotice =
    (bindingLine.kind === "none" && (blockedBy === "no-session" || blockedBy === "no-pairing")) ||
    (bindingLine.kind === "choose" && blockedBy === "choose-session");

  const send = async (input: Iter8SendRoundInput, refusalContext: Omit<Refusal, "reason">) => {
    setSendingPageId(input.pageId);
    const result = await sendRound({ environmentId, input });
    setSendingPageId(null);
    if (result._tag === "Success") {
      if (result.value.outcome === "refused") {
        setRefusal({ ...refusalContext, reason: result.value.reason });
        return;
      }
      setSentNoteIds((previous) => new Set([...previous, ...(input.noteIds ?? [])]));
      if (input.attachOwnerId !== undefined && page.generation !== undefined) {
        const key = seenKey(refusalContext.tabId, input.pageId);
        const pairedFrom = page.generation;
        setSeen((previous) => {
          const current = previous[key];
          return current === undefined
            ? previous
            : { ...previous, [key]: { ...current, generation: undefined, pairedFrom } };
        });
      }
      return;
    }
    // An interrupted send dropped its connection mid-flight, so its outcome is unknown too.
    const toastId = toastManager.add({
      type: "error",
      title: gt`The round may not have been sent`,
      description: gt`Retrying is safe. It won't send the round twice.`,
      actionProps: {
        children: gt`Retry`,
        onClick: () => {
          toastManager.close(toastId);
          void send(input, refusalContext);
        },
      },
    });
  };

  const startSend = () => {
    if (!ready || sending || availability.kind !== "ready") return;
    const [first, ...rest] = availability.noteIds;
    if (first === undefined) return;
    void send(
      {
        pageId: page.id,
        idempotencyKey: randomUUID(),
        noteIds: [first, ...rest],
        ...(page.instanceId === undefined ? {} : { instanceId: page.instanceId }),
        ...(seenGeneration === undefined ? {} : { generation: seenGeneration }),
        ...(availability.attachOwnerId === null
          ? {}
          : { attachOwnerId: availability.attachOwnerId }),
      },
      { pageId: page.id, tabId: pinsTargetId, stateKey, loadKey: pageLoadKey },
    );
  };

  const addPickedNote = async () => {
    if (pickNote === null) return;
    if (picking) {
      pickRef.current?.cancel();
      return;
    }
    const started = { tabId: pinsTargetId };
    const cancel = cancelPickNote ?? (() => {});
    pickRef.current = { tabId: pinsTargetId, cancel };
    setPick(started);
    const picked = await pickNote().catch(() => "failed" as const);
    if (pickRef.current?.cancel === cancel) pickRef.current = null;
    setPick((current) => (current === started ? null : current));
    if (picked === "failed") {
      toastManager.add({ type: "error", title: gt`Couldn't start adding a note` });
      return;
    }
    if (picked === null) return;
    const body = picked.annotation.comment.trim();
    const input = createNoteInput(page, picked.annotation, randomUUID());
    if (input === null) {
      if (body !== "") {
        toastManager.add({ type: "error", title: gt`Couldn't save the note`, description: body });
      }
      return;
    }
    const result = await createNote({ environmentId, input });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Couldn't save the note`, description: body });
    }
  };

  const closeComposer = () => {
    setComposer(null);
    addNoteRef.current?.focus();
  };

  const toggleComposer = () => {
    if (composerOpen) {
      setComposer(null);
      return;
    }
    composeKeyRef.current = randomUUID();
    setComposer({ tabId: pinsTargetId });
  };

  const noteNotSaved = () => {
    toastManager.add({
      type: "error",
      title: gt`Couldn't save the note`,
      description: gt`Your text is still in the note form.`,
    });
    return false;
  };

  const submitRegionNote = async (note: { intent: Iter8Intent; body: string }) => {
    const target = composeNote?.() ?? null;
    const input =
      target === null
        ? null
        : regionNoteInput(page, {
            ...note,
            url,
            viewport: target.viewport,
            theme: target.theme,
            idempotencyKey: composeKeyRef.current,
          });
    if (input === null) return noteNotSaved();
    const result = await createNote({ environmentId, input });
    if (result._tag !== "Success") return noteNotSaved();
    composeKeyRef.current = randomUUID();
    closeComposer();
    return true;
  };

  const addNote = () => {
    if (pickNote !== null) void addPickedNote();
    else if (composeAvailable) toggleComposer();
  };

  function onDockKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      startSend();
      return;
    }
    if (isEditableFocused(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape" && (picking || composerOpen)) {
      event.preventDefault();
      if (picking) pickRef.current?.cancel();
      else setComposer(null);
    } else if (
      (event.key === "n" || event.key === "N") &&
      (pickNote !== null || composeAvailable) &&
      canWriteNotes
    ) {
      event.preventDefault();
      addNote();
    }
  }

  return (
    <>
      <Iter8ReviewBar
        path={path}
        paths={paths}
        roundLabel={roundLabel([page], roundStatus(page))}
        notice={bindingExplainsNotice ? null : notice}
        noticeDetail={noticeDetail}
        sendTooltip={sendTooltip}
        sendDisabled={!ready}
        sending={sending}
        picking={composeAvailable ? composerOpen : picking}
        addNoteDisabled={!canCreate}
        onAddNote={pickNote === null && !composeAvailable ? null : addNote}
        onOpenExternally={() => openExternally(url)}
        onSelectPath={(next) => navigate(page.origin + next)}
        onSend={startSend}
        onKeyDown={onDockKeyDown}
        addNoteMode={composeAvailable ? "compose" : "pick"}
        openExternallyUnavailable={openExternallyUnavailable}
        binding={bindingLine}
        addNoteRef={addNoteRef}
        writeBlocked={writeBlocked}
      />
      {children}
      <Iter8ReviewPane
        {...paneProps}
        failed={status === "failed"}
        onKeyDown={onDockKeyDown}
        composer={
          composerOpen ? (
            <Iter8NoteComposer
              pathLabel={path}
              disabled={!canWriteNotes}
              onSubmit={submitRegionNote}
              onCancel={closeComposer}
            />
          ) : null
        }
        writeBlocked={writeBlocked === null ? null : { text: writeBlocked, onRetry: review.retry }}
      />
    </>
  );
}
