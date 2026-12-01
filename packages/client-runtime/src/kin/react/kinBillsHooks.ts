import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  KinAttachment,
  KinBillBatchSummary,
  KinBillRead,
  KinBillRow,
  KinBillSha256,
  KinBillsListResult,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef, useState } from "react";

import {
  createKinBillBatchesList,
  kinBillCardKeep,
  kinBillReader,
  kinBillsAddingStart,
  kinBillsKeptAll,
  kinBillsOutcome,
  kinBillsSend,
  kinBillsStep,
  type KinBillBatchCardView,
  type KinBillRowView,
  type KinBillsEvent,
} from "../kinBills.ts";
import { kinFeedViewer } from "../kinChatFeed.ts";
import type { KinChatState } from "../kinInboxModel.ts";
import { kinListSend } from "../kinLists.ts";
import type { KinScreenTarget } from "../kinScreenReads.ts";
import type { AtomCommandResult } from "../../state/runtime.ts";
import { kinWorkReadState } from "../kinWorkForms.ts";
import type { KinSynced } from "../kinStreams.ts";
import { useRereadOnChange, type KinHookApp } from "./kinHookApp.ts";
import { runKinCommand } from "../kinRunCommand.ts";
import { kinSchedule, type KinWorkHooks } from "./kinWorkHooks.ts";

/** The app's own hooks bills' hooks read through. */
export interface KinBillsUses {
  readonly useKinPagedList: KinWorkHooks["useKinPagedList"];
}

const none: Atom.Atom<AsyncResult.AsyncResult<KinBillsListResult, unknown>> = Atom.make(
  AsyncResult.initial(),
);
const NO_ROWS: ReadonlyArray<KinBillRow> = [];
const ALL_BATCHES = { text: "" };
type ChatResult = AsyncResult.AsyncResult<KinSynced<KinChatState>, unknown> | null;
const noChat: Atom.Atom<ChatResult> = Atom.make<ChatResult>(null);

/** The batch a card or address names, from the batches the host listed; null before it loads. */
const kinBillBatchOf = (
  batches: ReadonlyArray<KinBillBatchSummary>,
  batchId: string,
): KinBillBatchSummary | null => batches.find((batch) => batch.batchId === batchId) ?? null;

export type KinBillTap = "keep" | "drop" | "addAnyway" | "dismiss" | "readAgain";

/** Bills added in bulk on one app's client: the batches, one batch's bills, its taps, and adding. */
export function makeKinBillsHooks<R, ER>(app: KinHookApp<R, ER>, uses: KinBillsUses) {
  const { kinClient, registry, useAtomCommand, kinHostConnected, newId } = app;
  const batchesAtom = ({ environmentId, orgId }: KinScreenTarget) =>
    kinClient.bills({ environmentId, input: { orgId } });
  const refreshBatches = (target: KinScreenTarget) => registry.refresh(batchesAtom(target));

  /** The batches, newest first; nothing is asked of a host that would refuse this viewer. */
  function useKinBillBatches(target: KinScreenTarget, enabled = true) {
    const allowed = useAtomValue(kinClient.billsRead.permissionAtom(target.environmentId));
    const state = kinWorkReadState(useAtomValue(enabled && allowed ? batchesAtom(target) : none));
    return { allowed, state, refresh: () => refreshBatches(target) };
  }

  /** Every batch, those waiting on someone first, a page at a time; the end of the list reads the next. */
  function useKinBillBatchesList(target: KinScreenTarget) {
    const { environmentId, orgId } = target;
    const allowed = useAtomValue(kinClient.billsRead.permissionAtom(environmentId));
    const changes = kinClient.billsChanges(target);
    const seq = useAtomValue(changes);
    const paged = uses.useKinPagedList<{ readonly text: string }, KinBillBatchSummary>(
      ALL_BATCHES,
      (onChange) =>
        createKinBillBatchesList({
          read: (cursor) =>
            runKinCommand(registry, kinClient.billsRead, {
              environmentId,
              input: { orgId, needsFirst: true, ...(cursor === undefined ? {} : { cursor }) },
            }),
          changes: () => registry.get(changes),
          onChange,
          schedule: kinSchedule,
        }),
      allowed ? seq : null,
      undefined,
      allowed,
    );
    return { allowed, ...paged };
  }

  /**
   * One batch's bills in the order added, with the batch itself. An add takes at most 100 files
   * and a page holds 50, so two pages hold any batch. The person who added it is in its card's
   * chat, so for them every step of the card reads the list again.
   */
  function useKinBillBatch(target: KinScreenTarget, batchId: string) {
    const { environmentId, orgId } = target;
    const batches = kinWorkReadState(useAtomValue(batchesAtom(target)));
    const batch = batches._tag === "ready" ? kinBillBatchOf(batches.value.batches, batchId) : null;
    const orgs = useAtomValue(kinClient.orgs({ environmentId, input: {} }));
    const me = kinFeedViewer(Option.getOrNull(AsyncResult.value(orgs)), orgId).personId;
    const card = batch !== null && batch.addedBy === me ? batch : null;
    const cardChat: Atom.Atom<ChatResult> =
      card === null ? noChat : kinClient.chat({ environmentId, input: { chatId: card.chatId } });
    const chat = useAtomValue(cardChat);
    const revision =
      card === null || chat === null
        ? null
        : (Option.getOrNull(AsyncResult.value(chat))?.value.widgets.find(
            (widget) => widget.widgetId === card.widgetId,
          )?.revision ?? null);

    const input = { orgId, batchId };
    const firstAtom = kinClient.bills({ environmentId, input });
    const first = kinWorkReadState(useAtomValue(firstAtom));
    const next = first._tag === "ready" ? (first.value.next ?? null) : null;
    const secondAtom =
      next === null ? none : kinClient.bills({ environmentId, input: { ...input, cursor: next } });
    const second = kinWorkReadState(useAtomValue(secondAtom));
    const rows =
      first._tag !== "ready"
        ? NO_ROWS
        : second._tag === "ready"
          ? [...first.value.bills, ...second.value.bills]
          : first.value.bills;
    const refresh = () => {
      registry.refresh(firstAtom);
      if (next !== null) registry.refresh(secondAtom);
      refreshBatches(target);
    };
    useRereadOnChange(revision, refresh);
    return { state: first, rows, batch, refresh };
  }

  /**
   * A bill's taps and Keep all. Each request keeps its id until the host answers it, so a tap
   * repeated after a dropped connection is the same request.
   */
  function useKinBillActions(target: KinScreenTarget, batchId: string, refresh: () => void) {
    const { environmentId, orgId } = target;
    const allowed = useAtomValue(kinClient.billsKeepRead.permissionAtom(environmentId));
    const confirm = useAtomCommand(kinClient.workConfirm, { reportFailure: false });
    const decline = useAtomCommand(kinClient.workDecline, { reportFailure: false });
    const addAnyway = useAtomCommand(kinClient.billsAddAnyway, { reportFailure: false });
    const dismiss = useAtomCommand(kinClient.billsDismiss, { reportFailure: false });
    const readAgain = useAtomCommand(kinClient.billsReadAgain, { reportFailure: false });
    const keepRead = useAtomCommand(kinClient.billsKeepRead, { reportFailure: false });
    const ids = useRef(new Map<string, string>());
    const idFor = (key: string) => {
      const held = ids.current.get(key) ?? newId();
      ids.current.set(key, held);
      return held;
    };
    const [busy, setBusy] = useState<string | null>(null);
    const [problem, setProblem] = useState<{ readonly key: string; readonly text: string } | null>(
      null,
    );
    const [kept, setKept] = useState<ReturnType<typeof kinBillsKeptAll> | null>(null);
    const online = () => kinHostConnected(environmentId);

    const send = (
      view: KinBillRowView,
      tap: KinBillTap,
    ): (() => Promise<AtomCommandResult<unknown, unknown>>) | null => {
      const sha256 = view.row.sha256;
      switch (tap) {
        case "keep":
        case "drop": {
          const expense = view.expense;
          if (expense === null) return null;
          const input = { orgId, key: expense.key, rev: expense.rev };
          return () => (tap === "keep" ? confirm : decline)({ environmentId, input });
        }
        case "addAnyway":
          return () =>
            addAnyway({
              environmentId,
              input: { orgId, sha256, clientRequestId: idFor(`addAnyway:${sha256}`) },
            });
        case "dismiss":
          return () => dismiss({ environmentId, input: { orgId, sha256 } });
        case "readAgain":
          return () => readAgain({ environmentId, input: { orgId, sha256 } });
      }
    };

    return {
      allowed,
      busy,
      problem,
      kept,
      act: async (view: KinBillRowView, tap: KinBillTap) => {
        const request = send(view, tap);
        if (request === null || busy !== null) return;
        setBusy(view.key);
        setProblem(null);
        const outcome = await kinListSend({ online, send: request });
        setBusy(null);
        if (outcome.ok) {
          ids.current.delete(`${tap}:${view.row.sha256}`);
          refresh();
        } else {
          setProblem({ key: view.key, text: outcome.problem });
        }
      },
      /** Every bill reading again can change, asked for together, each as its own Read again. */
      readUnreadAgain: async (views: ReadonlyArray<KinBillRowView>) => {
        if (busy !== null || views.length === 0) return;
        setBusy("again");
        setProblem(null);
        const outcomes = await Promise.all(
          views.map((view) =>
            kinListSend({
              online,
              send: () => readAgain({ environmentId, input: { orgId, sha256: view.row.sha256 } }),
            }),
          ),
        );
        setBusy(null);
        const [failed] = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.problem]));
        if (failed !== undefined) setProblem({ key: "all", text: failed });
        refresh();
      },
      keepAll: async () => {
        if (busy !== null) return;
        setBusy("all");
        setProblem(null);
        const key = `keepRead:${batchId}`;
        const outcome = await kinListSend({
          online,
          send: () =>
            keepRead({
              environmentId,
              input: { orgId, batchId, clientRequestId: idFor(key) },
            }),
        });
        setBusy(null);
        if (outcome.ok) {
          ids.current.delete(key);
          setKept(kinBillsKeptAll(outcome.value));
          refresh();
        } else {
          setProblem({ key: "all", text: outcome.problem });
        }
      },
    };
  }

  /**
   * Fix and keep: a bill not read cleanly kept with the person's own figures. Every list of bills
   * reads again after, as after an add, since the editor may be a screen of its own.
   */
  function useKinBillFix(target: KinScreenTarget) {
    const { environmentId, orgId } = target;
    const keepEntered = useAtomCommand(kinClient.billsKeepEntered, { reportFailure: false });
    const [requestId] = useState(newId);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    return {
      busy,
      problem,
      save: async (sha256: KinBillSha256, entered: KinBillRead) => {
        if (busy) return false;
        setBusy(true);
        setProblem(null);
        const outcome = await kinListSend({
          online: () => kinHostConnected(environmentId),
          send: () =>
            keepEntered({
              environmentId,
              input: { orgId, sha256, clientRequestId: requestId, entered },
            }),
        });
        setBusy(false);
        if (!outcome.ok) {
          setProblem(outcome.problem);
          return false;
        }
        registry.update(kinClient.billsAdded({ environmentId, input: { orgId } }), (n) => n + 1);
        return true;
      },
    };
  }

  /**
   * Adding bills: the chosen files, each one's upload, then one `kin.bills.add`. The app hands
   * over how a file of its own uploads; the host's refusal is said as the host said it.
   */
  function useKinBillsAdd<F>(
    target: KinScreenTarget,
    upload: (source: F, name: string) => Promise<KinAttachment>,
  ) {
    const { environmentId, orgId } = target;
    const allowed = useAtomValue(kinClient.billsAdd.permissionAtom(environmentId));
    const add = useAtomCommand(kinClient.billsAdd, { reportFailure: false });
    const [state, setState] = useState(kinBillsAddingStart<F>);
    const held = useRef(state);
    const dispatch = (event: KinBillsEvent<F>) => {
      held.current = kinBillsStep(held.current, event);
      setState(held.current);
    };
    return {
      allowed,
      state,
      choose: (
        files: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly mimeType: string;
          readonly source: F;
        }>,
      ) => dispatch({ _tag: "chose", files }),
      remove: (id: string) => dispatch({ _tag: "removed", id }),
      /** Uploads and adds; answers with what the add came to, or null when it didn't go in. */
      send: async () => {
        await kinBillsSend({
          state: () => held.current,
          dispatch,
          upload,
          newId,
          add: async (attachments, clientRequestId) => {
            const outcome = await kinListSend({
              online: () => kinHostConnected(environmentId),
              send: () => add({ environmentId, input: { orgId, attachments, clientRequestId } }),
            });
            if (!outcome.ok) return { ok: false, problem: outcome.problem };
            // A bill that came back left its old batch: every list of bills reads again.
            registry.update(
              kinClient.billsAdded({ environmentId, input: { orgId } }),
              (n) => n + 1,
            );
            return { ok: true, value: outcome.value };
          },
        });
        return kinBillsOutcome(held.current);
      },
    };
  }

  /**
   * Keep from the card in chat: exactly the set the card holds (`expect`), one request per tap.
   * A transport retry of the same snapshot reuses its id. Once the host says the set changed,
   * Keep waits for the card's next drawing; the card itself says what was kept.
   */
  function useKinBillCardKeep(environmentId: EnvironmentId, card: KinBillBatchCardView) {
    const allowed = useAtomValue(kinClient.billsKeepRead.permissionAtom(environmentId));
    const keepRead = useAtomCommand(kinClient.billsKeepRead, { reportFailure: false });
    const ids = useRef(new Map<string, string>());
    const sending = useRef(false);
    const [busy, setBusy] = useState(false);
    const [said, setSaid] = useState<{
      readonly revision: string;
      readonly stale: boolean;
      readonly text: string;
    } | null>(null);
    const expect = card.keepable;
    // A word about an earlier drawing of the card is no longer true of this one.
    const shown = said !== null && said.revision === expect?.revision ? said : null;
    return {
      allowed,
      busy,
      stale: shown?.stale === true,
      problem: shown?.text ?? null,
      keep: async () => {
        if (expect === null || sending.current || shown?.stale === true) return;
        sending.current = true;
        setBusy(true);
        setSaid(null);
        const snapshot = `${card.batchId}:${expect.count}:${expect.revision}`;
        const clientRequestId = ids.current.get(snapshot) ?? newId();
        ids.current.set(snapshot, clientRequestId);
        const outcome = await kinBillCardKeep({
          online: () => kinHostConnected(environmentId),
          send: () =>
            keepRead({
              environmentId,
              input: { orgId: card.orgId, batchId: card.batchId, clientRequestId, expect },
            }),
        });
        sending.current = false;
        setBusy(false);
        if (outcome._tag !== "failed") ids.current.delete(snapshot);
        if (outcome._tag !== "kept")
          setSaid({
            revision: expect.revision,
            stale: outcome._tag === "stale",
            text: outcome.text,
          });
      },
    };
  }

  /** The agent bills are added with, once the company's agents are read; null with none. */
  function useKinBillReader({ environmentId, orgId }: KinScreenTarget) {
    const result = useAtomValue(kinClient.leads({ environmentId, input: { orgId } }));
    if (!AsyncResult.isSuccess(result)) return undefined;
    return kinBillReader(result.value.leads);
  }

  /** Who may scan bills: anyone offered Money's Add › Scan bills, with an agent to read them. */
  function useKinCanScanBills(target: KinScreenTarget) {
    const reader = useKinBillReader(target);
    const canAdd = useAtomValue(kinClient.billsAdd.permissionAtom(target.environmentId));
    return canAdd && reader != null;
  }

  return {
    useKinBillBatches,
    useKinBillBatchesList,
    useKinBillBatch,
    useKinBillActions,
    useKinBillFix,
    useKinBillsAdd,
    useKinBillCardKeep,
    useKinBillReader,
    useKinCanScanBills,
  };
}
