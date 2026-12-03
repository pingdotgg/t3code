// @effect-diagnostics globalDate:off globalTimers:off - React hooks read the clock and pace list reads outside an Effect runtime.
import { useAtomValue } from "@effect/atom-react";
import type {
  KinBankSendersResult,
  KinBillSendersResult,
  KinCompanyProfile,
  KinListDefinition,
  KinListId,
  KinListTotals,
  KinListsResult,
  KinMoney,
  KinMoneySummary,
  KinRecord,
  KinRecordKey,
  KinWorkFile,
  KinWorkListInput,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";

import { kinAccessMeAtom } from "../kinAccess.ts";
import type { KinClient } from "../kinClient.ts";
import { kinRatesOf, type KinRates } from "../kinCurrency.ts";
import { kinCalendarHeld, kinCalendarState, type KinCalendarHeld } from "../kinCalendar.ts";
import { kinReadDates, type KinDatesRead, type KinDatesWindow } from "../kinDates.ts";
import { KIN_INVOICES, kinIssueNotice, kinReceiptNotice } from "../kinInvoices.ts";
import {
  KIN_LIST_DEFAULT_FILTER,
  kinAmountConfirmed,
  kinListQuery,
  kinListSameFilter,
  kinListSend,
  type KinAmountAsk,
  type KinListContext,
  type KinListFilter,
} from "../kinLists.ts";
import { kinListBeside, kinListBesideFor, type KinListBeside } from "../kinMoneyLists.ts";
import type { KinMoneyUse, KinScreenTarget } from "../kinScreenReads.ts";
import { kinWorkAgent, type KinWorkPlace } from "../kinWorkHome.ts";
import { kinWorkReadState, type KinWorkReadState } from "../kinWorkForms.ts";
import { kinFinancialYearStart, kinSubscriptionsView } from "../kinSubscriptions.ts";
import {
  createKinListEntries,
  kinPagedListInitial,
  type KinPagedListState,
} from "../kinWorkList.ts";
import type { KinHookApp, KinUseMoneyLive, KinUseOpenChat } from "./kinHookApp.ts";
import { runKinCommand } from "../kinRunCommand.ts";

const ALL_ENTRIES = { ...KIN_LIST_DEFAULT_FILTER, show: "all" as const };

/** The app's own hooks and atoms Money's hooks read through. */
export interface KinMoneyUses {
  readonly useNowMinuteMs: () => number;
  readonly useKinOpenChat: KinUseOpenChat;
  readonly useKinMoneyLive: KinUseMoneyLive;
  readonly kinWorkLiveAtom: (target: KinScreenTarget) => ReturnType<KinClient["workLive"]>;
  readonly kinWorkChoicesAtom: (target: KinScreenTarget) => ReturnType<KinClient["workChoices"]>;
}

/** What a list reads from Work's directory: the names it shows. */
export interface KinMoneyDirectory {
  readonly names: KinListContext["names"];
}

const noListsAtom: Atom.Atom<AsyncResult.AsyncResult<KinListsResult, unknown>> = Atom.make(
  AsyncResult.initial(),
);

const noMoneyAtom: Atom.Atom<AsyncResult.AsyncResult<KinMoneySummary, unknown>> = Atom.make(
  AsyncResult.initial(),
);

const noCompanyAtom: Atom.Atom<AsyncResult.AsyncResult<KinCompanyProfile, unknown>> = Atom.make(
  AsyncResult.initial(),
);

const noBankSendersAtom: Atom.Atom<AsyncResult.AsyncResult<KinBankSendersResult, unknown>> =
  Atom.make(AsyncResult.initial());

const noBillSendersAtom: Atom.Atom<AsyncResult.AsyncResult<KinBillSendersResult, unknown>> =
  Atom.make(AsyncResult.initial());

const schedule = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

export type KinDatesState =
  | { readonly _tag: "loading" }
  | Exclude<KinDatesRead, { readonly _tag: "ready" }>
  | (Extract<KinDatesRead, { readonly _tag: "ready" }> & { readonly refreshing: boolean });

export type KinWorkFilesState =
  | { readonly _tag: "loading" }
  | { readonly _tag: "failed" }
  | { readonly _tag: "ready"; readonly files: ReadonlyArray<KinWorkFile> };

export interface KinPreviewFile {
  readonly name: string;
  readonly mimeType: string;
  readonly base64: string;
}

/** Every list there is, as one app's `useKinLists` answers it. */
export interface KinListsHandle {
  readonly state: KinWorkReadState<KinListsResult>;
  readonly refresh: () => void;
}

export const kinListsOf = (handle: KinListsHandle): ReadonlyArray<KinListDefinition> =>
  handle.state._tag === "ready" ? handle.state.value.lists : [];

/** Money's lists, entries, dates, documents and the company's money settings, on one app's client. */
export function makeKinMoneyHooks<R, ER>(app: KinHookApp<R, ER>, uses: KinMoneyUses) {
  const { kinClient, kinReads, registry, runtime, useAtomCommand, kinHostConnected, newId } = app;
  const { useNowMinuteMs, useKinOpenChat, useKinMoneyLive, kinWorkLiveAtom, kinWorkChoicesAtom } =
    uses;
  /** Every list there is, as its definition. `enabled` is off for a viewer the host would refuse. */
  function useKinLists(
    target: KinScreenTarget,
    options: {
      readonly enabled: boolean;
      readonly archived?: boolean;
      /** Money's own screen: from Money's stream where the host streams it. */
      readonly money?: boolean;
    },
  ) {
    const archived = options.archived === true;
    const streamed = useKinMoneyLive(target, "lists");
    const read = kinReads.chosen(
      options.money === true && !archived ? streamed : null,
      kinReads.lists(target, archived),
      options.enabled,
    );
    const state = kinWorkReadState(useAtomValue(read.atom ?? noListsAtom));
    return { state, refresh: read.refresh };
  }

  /** The Money summary, kept current by Work's changes (`kinWorkRefreshOn`). */
  function useKinMoneySummary(
    target: KinScreenTarget,
    options: {
      readonly enabled: boolean;
      readonly use?: KinMoneyUse;
      /** A client's page: the host answers what this viewer may see owed by that client. */
      readonly party?: KinRecordKey;
    },
  ) {
    const use = options.use ?? "line";
    const streamed = useKinMoneyLive(target, "summary");
    const read = kinReads.chosen(
      use === "rows" || use === "allClients" ? null : streamed,
      kinReads.money(target, use, options.party),
      options.enabled,
    );
    const state = kinWorkReadState(useAtomValue(read.atom ?? noMoneyAtom));
    return { state, refresh: read.refresh };
  }

  const noChoicesAtom: ReturnType<typeof kinWorkChoicesAtom> = Atom.make(AsyncResult.initial());

  /** What every list row and entry needs to read its values: names, clients and projects, now. */
  function useKinListContext(
    target: KinScreenTarget,
    directory: KinMoneyDirectory,
    enabled = true,
  ): KinListContext {
    const now = new Date(useNowMinuteMs());
    const held = Option.getOrNull(
      AsyncResult.value(useAtomValue(enabled ? kinWorkChoicesAtom(target) : noChoicesAtom)),
    );
    const me = useAtomValue(kinAccessMeAtom(runtime, target.environmentId));
    return {
      names: directory.names,
      // A link field stores the record's id, which the pickers' rows carry beside the name.
      refs: new Map(
        [...(held?.clients ?? []), ...(held?.projects ?? [])].map((row) => [
          row.recordId,
          { key: row.key, title: row.name },
        ]),
      ),
      now,
      ...(me?.financialYearStartMonth === undefined
        ? {}
        : { yearStartMonth: me.financialYearStartMonth }),
    };
  }

  /** One list's entries a page at a time, with the host's exact totals for the whole filter. */
  function useKinListEntries(
    { environmentId, orgId }: KinScreenTarget,
    list: KinListId,
    initial: KinListFilter,
    seq: number | null,
    /** What Money's phone lists ask for beside each page: counts per tab, clients, bank matches. */
    extras: Pick<KinWorkListInput, "stateCounts" | "partyTotals" | "matches" | "newestFirst"> = {},
  ) {
    const [state, setState] = useState<KinPagedListState<KinListFilter, KinRecord>>(() =>
      kinPagedListInitial(initial),
    );
    const [totals, setTotals] = useState<{
      readonly filter: KinListFilter;
      readonly totals: KinListTotals;
    } | null>(null);
    const [beside, setBeside] = useState<KinListBeside | null>(null);
    const [entries] = useState(() =>
      createKinListEntries<KinListFilter>({
        initial,
        sameFilter: kinListSameFilter,
        query: (filter) => ({ ...kinListQuery(orgId, list, filter), ...extras }),
        onChange: setState,
        schedule,
        read: (input) => runKinCommand(registry, kinClient.workList, { environmentId, input }),
        // Only a page the list takes speaks for it: an older answer landing late changes nothing.
        took: (input, filter, value) => {
          if (value === null) {
            setTotals(null);
            setBeside(null);
            return;
          }
          // A first page's sums are the read's: none there means none, not the last read's.
          if (value.totals !== undefined) setTotals({ filter, totals: value.totals });
          else if (input.cursor === undefined) setTotals(null);
          setBeside((before) => kinListBeside(before, filter, input, value));
        },
        rows: () =>
          registry
            .get(kinWorkLiveAtom({ environmentId, orgId }))
            .pipe(AsyncResult.value, Option.getOrNull)?.rows ?? null,
      }),
    );
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the list's reads from the host when it shows, and abandons what is in flight when it leaves
    useEffect(() => {
      entries.start();
      return entries.dispose;
    }, [entries]);
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the list's reader the host's latest change number, so it reads again only when the rows are behind
    useEffect(() => {
      if (seq !== null) entries.changed(seq);
    }, [entries, seq]);
    return {
      state,
      entries,
      // Totals read for other words or another status can't stand in for these.
      totals:
        totals !== null && kinListSameFilter(totals.filter, state.filter) ? totals.totals : null,
      beside: kinListBesideFor(beside, state.filter),
    };
  }

  /** The subscriptions list's entries, read the way Money reads them, live, with its view. */
  function useKinSubscriptions(
    target: KinScreenTarget,
    def: KinListDefinition,
    directory: KinMoneyDirectory,
    seq: number | null,
    rates: KinRates | null,
  ) {
    const context = useKinListContext(target, directory);
    const { state, entries } = useKinListEntries(target, def.list, ALL_ENTRIES, seq);
    const view = kinSubscriptionsView(
      def,
      state.records,
      context,
      rates,
      kinFinancialYearStart(context.now, context.yearStartMonth),
    );
    return { state, entries, view };
  }
  /** Everything dated in a window, across lists, read again when the window or Work changes. */
  function useKinDates(
    { environmentId, orgId }: KinScreenTarget,
    window: KinDatesWindow | null,
    openOnly: boolean,
    seq: number | null,
  ) {
    const [held, setHeld] = useState<{
      readonly request: string;
      readonly read: KinDatesRead;
    } | null>(null);
    const [attempt, setAttempt] = useState(0);
    const request = `${environmentId}:${orgId}:${window?.from}:${window?.to}:${openOnly}:${seq}:${attempt}`;
    const from = window?.from ?? null;
    const to = window?.to ?? null;
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the window's dates from the host, again when the window, the filter or Work changes
    useEffect(() => {
      if (from === null || to === null) return;
      let current = true;
      void kinReadDates(
        (input) => runKinCommand(registry, kinClient.workDates, { environmentId, input }),
        {
          orgId,
          from,
          to,
          ...(openOnly ? { open: true } : {}),
        },
      ).then((result) => {
        if (!current) return;
        setHeld((before) =>
          result._tag === "failed" && before?.read._tag === "ready"
            ? { ...before, request }
            : { request, read: result },
        );
      });
      return () => {
        current = false;
      };
    }, [environmentId, orgId, from, to, openOnly, request]);
    const state: KinDatesState =
      held === null || (held.read._tag !== "ready" && held.request !== request)
        ? { _tag: "loading" }
        : held.read._tag !== "ready"
          ? held.read
          : { ...held.read, refreshing: held.request !== request };
    return { state, retry: () => setAttempt((count) => count + 1) };
  }

  /**
   * The viewer's calendar events in a window, apart from Dates so Work's changes never read every
   * calendar again. `on` is this device's switch, null until known; off or unknown, nothing is asked.
   */
  function useKinCalendar(
    { environmentId, orgId }: KinScreenTarget,
    window: KinDatesWindow | null,
    on: boolean | null,
  ) {
    const [held, setHeld] = useState<KinCalendarHeld | null>(null);
    const [retried, setRetried] = useState({ window: "", count: 0 });
    const scope = `${environmentId}:${orgId}`;
    const from = on === true ? (window?.from ?? null) : null;
    const to = on === true ? (window?.to ?? null) : null;
    const asked = `${scope}:${from}:${to}`;
    // Try again skips the host's short-lived copy for this window only.
    const fresh = retried.window === asked;
    const request = from === null ? null : `${asked}:${fresh ? retried.count : 0}`;
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the window's events from the host's calendars, again when the window changes or Try again is pressed
    useEffect(() => {
      if (from === null || to === null || request === null) return;
      let current = true;
      void runKinCommand(registry, kinClient.myCalendar, {
        environmentId,
        input: { orgId, from, to, ...(fresh ? { fresh: true } : {}) },
      }).then((result) => {
        if (current) setHeld(kinCalendarHeld(scope, request, result));
      });
      return () => {
        current = false;
      };
    }, [environmentId, orgId, from, to, fresh, scope, request]);
    return {
      state: kinCalendarState({ on, held, scope, request }),
      retry: () => setRetried((before) => ({ window: asked, count: before.count + 1 })),
    };
  }

  /** The owner's taps on an entry: its status, dates, repeat and payments. */
  function useKinEntryChanges({ environmentId, orgId }: KinScreenTarget, key: KinRecordKey) {
    const update = useAtomCommand(kinClient.workUpdate, { reportFailure: false });
    const pay = useAtomCommand(kinClient.workPaymentRecord, { reportFailure: false });
    const takeBack = useAtomCommand(kinClient.workPaymentVoid, { reportFailure: false });
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [asked, setAsked] = useState<KinAmountAsk | null>(null);
    const run = async <A>(
      send: () => Promise<AsyncResult.AsyncResult<A, unknown>>,
      about?: string,
    ) => {
      setBusy(true);
      setProblem(null);
      const outcome = await kinReads.sendEntryChange(
        { environmentId, orgId },
        key,
        () => kinHostConnected(environmentId),
        send as Parameters<typeof kinListSend<A>>[0]["send"],
      );
      setBusy(false);
      if (!outcome.ok && outcome.slip !== undefined && about !== undefined)
        setAsked({ line: outcome.slip, about });
      return outcome;
    };
    const shown = async <A>(
      send: () => Promise<AsyncResult.AsyncResult<A, unknown>>,
      about?: string,
    ) => {
      const outcome = await run(send, about);
      if (!outcome.ok && outcome.slip === undefined) setProblem(outcome.problem);
      return outcome.ok;
    };
    type Patch = Omit<Parameters<typeof update>[0]["input"], "orgId" | "key" | "rev">;
    /** With the amount as typed, a form that asks once about an amount far above its list. */
    const send = (rev: number, patch: Patch, about: string | undefined) =>
      update({
        environmentId,
        input: {
          orgId,
          key,
          rev,
          ...patch,
          ...(about === undefined ? {} : kinAmountConfirmed(asked, about)),
        },
      });
    return {
      busy,
      problem,
      /** The amount question standing, for the form to show while the amount is `about`. */
      ask: asked,
      dismiss: () => setProblem(null),
      update: (rev: number, patch: Patch, about?: string) =>
        shown(() => send(rev, patch, about), about),
      /** For a box that shows its own problem beside what was typed: the reason, or null once saved. */
      edit: async (rev: number, patch: Patch, about?: string) => {
        const outcome = await run(() => send(rev, patch, about), about);
        return outcome.ok ? null : outcome.problem;
      },
      pay: (input: Omit<Parameters<typeof pay>[0]["input"], "orgId" | "key">) =>
        shown(() => pay({ environmentId, input: { orgId, key, ...input } })),
      takeBack: (paymentId: string) =>
        shown(() => takeBack({ environmentId, input: { orgId, key, paymentId } })),
    };
  }

  /** The newest files in the owner's chats whose names match `text`, read as it is typed. */
  function useKinWorkFiles({ environmentId, orgId }: KinScreenTarget, text: string) {
    const [held, setHeld] = useState<{
      readonly request: string;
      readonly files: ReadonlyArray<KinWorkFile> | null;
    } | null>(null);
    const [attempt, setAttempt] = useState(0);
    const words = text.trim();
    const request = `${environmentId}:${orgId}:${words}:${attempt}`;
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the matching files from the host, a moment after typing stops
    useEffect(() => {
      let current = true;
      const cancel = schedule(
        () =>
          void runKinCommand(registry, kinClient.workFiles, {
            environmentId,
            input: { orgId, limit: 50, ...(words === "" ? {} : { text: words }) },
          }).then((result) => {
            if (current)
              setHeld({
                request,
                files: AsyncResult.isSuccess(result) ? result.value.files : null,
              });
          }),
        words === "" ? 0 : 250,
      );
      return () => {
        current = false;
        cancel();
      };
    }, [environmentId, orgId, words, request]);
    const state: KinWorkFilesState =
      held === null || held.request !== request
        ? { _tag: "loading" }
        : held.files === null
          ? { _tag: "failed" }
          : { _tag: "ready", files: held.files };
    return { state, retry: () => setAttempt((count) => count + 1) };
  }

  /** The owner's changes to a list itself: its names, its fields, and putting it away. */
  function useKinListChanges(target: KinScreenTarget) {
    const { environmentId } = target;
    const update = useAtomCommand(kinClient.workListUpdate, { reportFailure: false });
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    return {
      busy,
      problem,
      dismiss: () => setProblem(null),
      setProblem,
      send: async (input: Parameters<typeof update>[0]["input"]) => {
        setBusy(true);
        setProblem(null);
        const outcome = await kinListSend({
          online: () => kinHostConnected(environmentId),
          send: () => update({ environmentId, input }),
        });
        setBusy(false);
        kinReads.refreshLists(target);
        if (!outcome.ok) setProblem(outcome.problem);
        return outcome.ok;
      },
    };
  }

  /** Opens the chat with the agent a place hands over to, with a message ready to send. */
  function useKinAskAgent(
    { environmentId, orgId }: KinScreenTarget,
    place: KinWorkPlace | null = "money",
  ) {
    const openChat = useKinOpenChat();
    const canRestore = useAtomValue(kinClient.leadRestore.permissionAtom(environmentId));
    const result = useAtomValue(kinReads.askLeads({ environmentId, orgId }, canRestore));
    const agent = kinWorkAgent(Option.getOrNull(AsyncResult.value(result))?.leads ?? [], place);
    if (agent === null) return null;
    return {
      name: agent.name,
      ask: (message: string) => openChat(environmentId, orgId, agent.ownerChatId, message),
    };
  }

  /** The company's legal and bank details. `enabled` is off where the host would refuse. */
  function useKinCompanyProfile(target: KinScreenTarget, enabled: boolean) {
    const atom = kinClient.companyProfile({
      environmentId: target.environmentId,
      input: { orgId: target.orgId },
    });
    const state = kinWorkReadState(useAtomValue(enabled ? atom : noCompanyAtom));
    return { state, refresh: () => registry.refresh(atom) };
  }

  /** Bank alert addresses for the company. `enabled` is off where the host would refuse. */
  function useKinBankSenders(target: KinScreenTarget, enabled: boolean) {
    const atom = kinClient.bankSenders({
      environmentId: target.environmentId,
      input: { orgId: target.orgId },
    });
    const state = kinWorkReadState(useAtomValue(enabled ? atom : noBankSendersAtom));
    return { state, refresh: () => registry.refresh(atom) };
  }

  /** Billing senders for the company. `enabled` is off where the host would refuse. */
  function useKinBillSenders(target: KinScreenTarget, enabled: boolean) {
    const atom = kinClient.billSenders({
      environmentId: target.environmentId,
      input: { orgId: target.orgId },
    });
    const state = kinWorkReadState(useAtomValue(enabled ? atom : noBillSendersAtom));
    return { state, refresh: () => registry.refresh(atom) };
  }

  /** The owner's home currency and rates, for the estimates beside foreign amounts. Null for a teammate. */
  function useKinRates(target: KinScreenTarget, enabled = true) {
    // A teammate never asks: the host would refuse, and no figure reaches them anyway.
    const allowed = useAtomValue(kinClient.companyRead.permissionAtom(target.environmentId));
    const profile = useKinCompanyProfile(target, enabled && allowed);
    return profile.state._tag === "ready" ? kinRatesOf(profile.state.value) : null;
  }

  /** The company's home currency, which a form starts amounts in: every member reads it, rates or not. */
  function useKinHomeCurrency(target: KinScreenTarget) {
    return useAtomValue(kinAccessMeAtom(runtime, target.environmentId))?.homeCurrency;
  }

  /** Whether the company was made new and its country is not chosen: no money is recorded until it is. */
  function useKinCountryNeeded(target: Pick<KinScreenTarget, "environmentId">) {
    return useAtomValue(kinAccessMeAtom(runtime, target.environmentId))?.countryNeeded === true;
  }

  /** The company's country, which decides whether forms ask for India's tax fields. */
  function useKinCompanyCountry(target: KinScreenTarget) {
    return useAtomValue(kinAccessMeAtom(runtime, target.environmentId))?.country;
  }

  const noReceiptsAtom: ReturnType<typeof kinClient.receipts> = Atom.make(AsyncResult.initial());
  const noRecipesAtom: ReturnType<typeof kinClient.recipes> = Atom.make(AsyncResult.initial());

  /** Money's receipts, newest first, kept current by Work's changes. */
  function useKinReceipts(target: KinScreenTarget, options: { readonly enabled: boolean }) {
    const read = kinReads.chosen(
      useKinMoneyLive(target, "receipts"),
      kinClient.receipts({ environmentId: target.environmentId, input: { orgId: target.orgId } }),
      options.enabled,
    );
    const state = kinWorkReadState(useAtomValue(read.atom ?? noReceiptsAtom));
    return { state, refresh: read.refresh };
  }

  /** The company's document templates; `enabled` is off where the host would refuse. */
  function useKinRecipes(target: KinScreenTarget, enabled: boolean) {
    const atom = kinClient.recipes({
      environmentId: target.environmentId,
      input: { orgId: target.orgId },
    });
    const state = kinWorkReadState(useAtomValue(enabled ? atom : noRecipesAtom));
    return { state, refresh: () => registry.refresh(atom) };
  }

  /**
   * The owner's taps on invoices and receipts: issue, void and undo it, make a receipt, set an
   * advance against an invoice, and make an entry's document, previewed first. Each says what it did.
   */
  function useKinMoneyActions({ environmentId, orgId }: KinScreenTarget) {
    const issue = useAtomCommand(kinClient.workIssue, { reportFailure: false });
    const voidIt = useAtomCommand(kinClient.workVoid, { reportFailure: false });
    const unvoid = useAtomCommand(kinClient.workUnvoid, { reportFailure: false });
    const receipt = useAtomCommand(kinClient.makeReceipt, { reportFailure: false });
    const undoCredit = useAtomCommand(kinClient.undoCreditPayment, { reportFailure: false });
    const unapply = useAtomCommand(kinClient.unapplyCredit, { reportFailure: false });
    const draftNote = useAtomCommand(kinClient.draftCreditNote, { reportFailure: false });
    const render = useAtomCommand(kinClient.docRender, { reportFailure: false });
    const readNext = useAtomCommand(kinClient.workNextNumber, { reportFailure: false });
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    /** The document the last action filed, for its notice to open. */
    const [filed, setFiled] = useState<KinRecordKey | null>(null);
    const run = async <A>(
      send: () => Promise<AsyncResult.AsyncResult<A, unknown>>,
      key: KinRecordKey | undefined,
      said: (value: A) => string | null,
    ): Promise<A | null> => {
      setBusy(true);
      setProblem(null);
      setNotice(null);
      setFiled(null);
      const outcome = await kinReads.sendEntryChange(
        { environmentId, orgId },
        key,
        () => kinHostConnected(environmentId),
        send as Parameters<typeof kinListSend<A>>[0]["send"],
      );
      registry.refresh(kinClient.receipts({ environmentId, input: { orgId } }));
      setBusy(false);
      if (!outcome.ok) {
        setProblem(outcome.problem);
        return null;
      }
      setNotice(said(outcome.value));
      return outcome.value;
    };
    return {
      busy,
      problem,
      notice,
      filed,
      dismiss: () => {
        setProblem(null);
        setNotice(null);
        setFiled(null);
      },
      issue: (key: KinRecordKey) =>
        run(() => issue({ environmentId, input: { orgId, key } }), key, kinIssueNotice),
      void: (key: KinRecordKey) =>
        run(
          () => voidIt({ environmentId, input: { orgId, key } }),
          key,
          () => null,
        ),
      unvoid: (key: KinRecordKey) =>
        run(
          () => unvoid({ environmentId, input: { orgId, key } }),
          key,
          () => null,
        ),
      /** The number Issue would give now; null when it can't be read. Changes nothing. */
      nextNumber: async (key: KinRecordKey) => {
        const read = await kinListSend({
          online: () => kinHostConnected(environmentId),
          send: () => readNext({ environmentId, input: { orgId, key } }),
        });
        return read.ok ? read.value.number : null;
      },
      makeReceipt: (
        key: KinRecordKey | undefined,
        input: Omit<Parameters<typeof receipt>[0]["input"], "orgId" | "clientRequestId">,
        clientRequestId: string,
      ) =>
        run(
          () => receipt({ environmentId, input: { orgId, ...input, clientRequestId } }),
          key,
          kinReceiptNotice,
        ),
      undoCreditPayment: (invoiceKey: KinRecordKey, bankKey: KinRecordKey) =>
        run(
          () => undoCredit({ environmentId, input: { orgId, key: bankKey } }),
          invoiceKey,
          () => null,
        ),
      unapplyCredit: (invoiceKey: KinRecordKey, receiptKey: KinRecordKey) =>
        run(
          () => unapply({ environmentId, input: { orgId, key: receiptKey } }),
          invoiceKey,
          () => null,
        ),
      draftCreditNote: async (
        invoiceKey: KinRecordKey,
        input: {
          readonly amount: KinMoney;
          readonly reason: string;
          readonly originKey: string;
        },
      ) => {
        const made = await run(
          () => draftNote({ environmentId, input: { orgId, invoice: invoiceKey, ...input } }),
          invoiceKey,
          () => null,
        );
        if (made !== null) kinReads.refreshLists({ environmentId, orgId });
        return made;
      },
      /** The document as it would be made, never filed; null when it couldn't be made. */
      preview: async (
        recipe: string,
        entry: KinRecordKey | undefined,
        inputs?: Readonly<Record<string, unknown>>,
      ) => {
        const made = await run(
          () =>
            render({
              environmentId,
              input: {
                orgId,
                recipe,
                ...(entry === undefined ? {} : { entry }),
                ...(inputs === undefined ? {} : { inputs }),
                preview: true,
                clientRequestId: newId(),
              },
            }),
          undefined,
          () => null,
        );
        return made?.preview ?? null;
      },
      file: (
        recipe: string,
        entry: KinRecordKey,
        clientRequestId: string,
        inputs?: Readonly<Record<string, unknown>>,
      ) =>
        run(
          () =>
            render({
              environmentId,
              input: {
                orgId,
                recipe,
                entry,
                ...(inputs === undefined ? {} : { inputs }),
                clientRequestId,
              },
            }),
          entry,
          (made) => {
            setFiled(made.documents[0]?.key ?? null);
            return KIN_INVOICES.filed(made.documents);
          },
        ),
    };
  }

  return {
    useKinLists,
    useKinMoneySummary,
    useKinListContext,
    useKinListEntries,
    useKinSubscriptions,
    useKinDates,
    useKinCalendar,
    useKinEntryChanges,
    useKinWorkFiles,
    useKinListChanges,
    useKinAskAgent,
    useKinCompanyProfile,
    useKinBankSenders,
    useKinBillSenders,
    useKinRates,
    useKinHomeCurrency,
    useKinCountryNeeded,
    useKinCompanyCountry,
    useKinReceipts,
    useKinRecipes,
    useKinMoneyActions,
  };
}
