import { KIN_QUOTES_LIST, kinQuoteRow } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import { useAtomValue } from "@effect/atom-react";
import { kinPersonChoices } from "@t3tools/client-runtime/kin/kinMoneyForms";
import {
  KIN_BILL_TO,
  KIN_BILL_TO_NAME,
  kinBilledName,
  kinUseClientInstead,
} from "@t3tools/client-runtime/kin/kinBillTo";
import { kinAccessMeAtom, kinOwnerLevelAtom } from "@t3tools/client-runtime/kin/kinAccess";
import { kinHasNotesHistory } from "@t3tools/client-runtime/kin/kinTemplates";
import { kinAskRecordDraft } from "@t3tools/client-runtime/kin/kinAskRecord";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { kinDatesMonth, kinShiftMonth } from "@t3tools/client-runtime/kin/kinDates";
import { kinEntryFacts } from "@t3tools/client-runtime/kin/kinAttention";
import { kinListCanBeSection } from "@t3tools/client-runtime/kin/kinShell";
import { kinRecordHeld } from "@t3tools/client-runtime/kin/kinTaskRecord";
import {
  KIN_YES_NO,
  KIN_LISTS,
  kinEntryPrivateLine,
  kinEntryWhoSees,
  KIN_LIST_LABEL_MAX,
  kinListEditDraftOf,
  kinListEditInput,
  KIN_FIELD_FILES_MAX,
  kinCategoryLabel,
  kinListCanOpenToTeam,
  kinListCanTogglePayments,
  kinListEntryView,
  kinListStateLabel,
  kinPaymentCheck,
  kinSuggestion,
  type KinListEntryView,
  type KinPaymentDraft,
} from "@t3tools/client-runtime/kin/kinLists";
import {
  KIN_INVOICE_NUMBER_FIELD,
  KIN_INVOICES,
  kinCreditNoteView,
  kinInvoiceView,
  kinIsCreditNote,
  kinIsInvoice,
  kinInvoiceFileDoc,
  kinInvoiceDraftNote,
  kinInvoiceDue,
  kinInvoiceHead,
  kinPaymentSaveLabel,
  kinPaymentStart,
  KIN_INVOICE_PAGE,
} from "@t3tools/client-runtime/kin/kinInvoices";
import {
  KIN_ENTRY_SHARE,
  kinWorkDayOf,
  kinWorkDueChoices,
  kinWorkDueLabel,
  kinWorkItemState,
  type KinWorkItemView,
} from "@t3tools/client-runtime/kin/kinWork";
import {
  ChatAttachmentId,
  EnvironmentId,
  KinListId,
  KinOrgId,
  KinRecordKey,
  kinIsBankList,
  type KinFieldValue,
  type KinFileRef,
  type KinListDefinition,
  type KinRecordDetail,
  KIN_DEFAULT_HOME_CURRENCY,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { connectionAtomRuntime } from "../../connection/runtime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { KinPageFold } from "./components/KinPageFold";
import { Notice } from "../../components/ui/Notice";
import { useNowMinuteMs } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { MessageAttachmentList } from "../threads/ThreadFeed";
import { useKinSectionNamed, useKinSectionOn, useKinShell } from "./state/useKinShell";
import {
  KinInvoiceActions,
  KinInvoiceCreditOffer,
  KinInvoiceDocuments,
  KinInvoiceFigures,
  KinInvoiceSent,
  KinInvoicePayments,
  KinMoneyActionNotice,
} from "./KinInvoice";
import { KinCreditNoteActions, KinCreditNoteDraftForm } from "./KinCreditNote";
import type { KinMakeStep } from "./kinMakeStep";
import { KinAsideNote } from "./KinAttention";
import { KinSuggestionKeep } from "./KinMoneySuggested";
import { KinQuoteActions } from "./KinMoneyAnswers";
import { KinNotesVersions } from "./KinNotesVersions";
import { KinMonthGrid } from "./components/KinMonthGrid";
import {
  KinWorkFrame,
  KinWorkLoading,
  KinWorkPrivateMark,
  KinWorkTextField,
  KinWorkToggleRow,
  useKinAskBeforeDiscard,
} from "./components/KinWorkPieces";
import { KinWorkStateSymbol } from "./components/KinWorkStateSymbol";
import { kinClient } from "./state/kinClient";
import { KinWorkShareRow } from "./KinWorkShareRow";
import {
  kinListsOf,
  useKinAskAgent,
  useKinEntryChanges,
  useKinListChanges,
  useKinListContext,
  useKinLists,
  useKinMoneyActions,
  useKinRates,
} from "./state/useKinMoney";
import { useKinAttention } from "./state/useKinAttention";
import { KinInvoiceCurrency } from "./KinMoneyEstimate";
import {
  kinWorkChoicesAtom,
  useKinWorkDirectory,
  useKinWorkItemWatch,
  type KinWorkDirectory,
  type KinWorkTarget,
} from "./state/useKinWork";
import { useKinWorkLink } from "./state/kinWorkLink";
import { useKinGate } from "./state/useKinHost";
import { KinGateView } from "./components/KinWorkPieces";
import type { KinSinceLookedView } from "@t3tools/client-runtime/kin/kinSinceLooked";
import { KinWatchLine } from "./KinWatchLine";
import { KinSinceLookedLine } from "./components/KinSinceLookedLine";

const NO_PLAYBACK = () => {};
const DAY = "day:";
const NO_DAY = "none";
const STATE = "state:";
const OTHER_DAY = "other";
const PICK = "pick:";
const OPEN = "open";
const NOTHING = "nothing";

/** A detail that is one of a few things, picked from a menu right on its row. */
function PickRow(props: {
  readonly label: string;
  readonly shown: string | null;
  readonly current: string | null;
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly disabled: boolean;
  /** Its own page, when it is a client or a project. */
  readonly onOpen?: (() => void) | undefined;
  readonly onPick: (value: string | null) => void;
}) {
  const shown = props.shown ?? KIN_LISTS.entry.none;
  return (
    <Menu
      title={props.label}
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${shown}. Change`}
      actions={[
        ...(props.onOpen === undefined || props.shown === null
          ? []
          : [{ id: OPEN, title: `Open ${props.shown}`, image: "arrow.up.right" }]),
        ...props.choices.map((choice) => ({
          id: `${PICK}${choice.value}`,
          title: choice.label,
          state: choice.value === props.current ? ("on" as const) : ("off" as const),
        })),
        ...(props.current === null ? [] : [{ id: NOTHING, title: KIN_LISTS.entry.none }]),
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        if (event === OPEN) return props.onOpen?.();
        if (props.disabled) return;
        if (event === NOTHING) return props.onPick(null);
        const value = event.startsWith(PICK) ? event.slice(PICK.length) : null;
        if (value !== null && value !== props.current) props.onPick(value);
      }}
    >
      <View pointerEvents="none">
        <ListRowLayout label={shown} detail={props.label} disabled={props.disabled} />
      </View>
    </Menu>
  );
}

/** An entry's files, opened by the app's own previews. */
function EntryFiles(props: {
  readonly environmentId: EnvironmentId;
  readonly files: ReadonlyArray<KinFileRef>;
  readonly onPreview: (source: FilePreviewSource) => void;
}) {
  return (
    <View className="w-[280px] max-w-full gap-2">
      <MessageAttachmentList
        attachments={props.files.map((file) => ({
          type: file.mimeType.startsWith("image/") ? ("image" as const) : ("file" as const),
          id: ChatAttachmentId.make(file.attachmentId),
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: 1,
        }))}
        environmentId={props.environmentId}
        onPressPreview={props.onPreview}
        onPlaybackStart={NO_PLAYBACK}
      />
    </View>
  );
}

/** A date of the entry: the days people pick most, any other day from a calendar, or none. */
function DayRow(props: {
  readonly label: string;
  readonly text: string | null;
  readonly day: string | null;
  readonly now: Date;
  readonly zone: string | null;
  readonly disabled: boolean;
  readonly onPick: (day: string | null) => void;
  /** Opens the calendar, for a day the menu doesn't offer. */
  readonly onOther: () => void;
}) {
  const shown = props.text ?? KIN_LISTS.entry.noDate;
  return (
    <Menu
      title={props.label}
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${shown}. Change`}
      actions={[
        ...kinWorkDueChoices(props.now, props.zone).map((choice) => {
          const date = kinWorkDueLabel(choice.day, props.now, props.zone);
          return {
            id: `${DAY}${choice.day}`,
            title: choice.label,
            ...(date.toLowerCase() === choice.label.toLowerCase() ? {} : { subtitle: date }),
            state: choice.day === props.day ? ("on" as const) : ("off" as const),
          };
        }),
        { id: OTHER_DAY, title: "Pick a day", image: "calendar" },
        ...(props.text === null ? [] : [{ id: NO_DAY, title: KIN_LISTS.entry.noDate }]),
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        if (props.disabled) return;
        if (event === OTHER_DAY) return props.onOther();
        if (event === NO_DAY) return props.onPick(null);
        if (event.startsWith(DAY)) props.onPick(event.slice(DAY.length));
      }}
    >
      <View pointerEvents="none">
        <ListRowLayout icon="clock" label={shown} detail={props.label} disabled={props.disabled} />
      </View>
    </Menu>
  );
}

/**
 * An entry of any list: every field by its type, its files, what repeats, and for an entry that
 * takes payments, what came in and what is left. The quick taps are here; anything else is a
 * message to an agent.
 */
export function KinListEntryBody(
  props: KinWorkTarget & {
    readonly item: KinRecordDetail;
    /** The same entry as a task reads it: its notes, links, history and privacy. */
    readonly view: KinWorkItemView;
    readonly directory: KinWorkDirectory;
    readonly now: Date;
    readonly links: React.ReactNode;
    readonly history: React.ReactNode;
    readonly sinceLooked?: KinSinceLookedView | null;
    readonly onOpenSinceLooked?: () => void;
    /** Make invoice and Make its PDF turn the sheet into their form. */
    readonly onMake: (step: KinMakeStep) => void;
  },
) {
  const navigation = useNavigation();
  const openRecord = useKinWorkLink();
  const { item, view, environmentId, orgId } = props;
  const lists = useKinLists(props, { enabled: true, archived: true });
  const context = useKinListContext(props, props.directory);
  const def = kinListsOf(lists).find((one) => one.list === item.list) ?? null;
  const shell = useKinShell(environmentId);
  const entry = kinListEntryView(item, def, context);
  const said = kinEntryFacts(useKinAttention(props)).get(item.key);
  const invoice = kinIsInvoice(item)
    ? kinInvoiceView(item, def, props.now, props.directory.names)
    : null;
  const quote = item.list === KIN_QUOTES_LIST ? kinQuoteRow(item, null, props.now) : null;
  const creditNote = kinIsCreditNote(item) ? kinCreditNoteView(item) : null;
  const creditNoteLocked = creditNote !== null && creditNote.state !== "draft";
  const money = useKinMoneyActions(props);
  const rates = useKinRates(props, invoice !== null || quote !== null);
  const changes = useKinEntryChanges(props, item.key);
  const agent = useKinAskAgent(props);
  const mayUpdate = useAtomValue(kinClient.workUpdate.permissionAtom(environmentId));
  const ownerLevel = useAtomValue(kinOwnerLevelAtom(connectionAtomRuntime, environmentId));
  const whoSees = kinEntryWhoSees(item, def, shell, ownerLevel);
  const me = useAtomValue(kinAccessMeAtom(connectionAtomRuntime, environmentId));
  // A project's lead drafts its entries' words and figures; state, files and the rest are the owner's.
  const leads =
    item.project !== undefined &&
    (me?.leads ?? []).some((project) => project.key === item.project?.key);
  const canChange = mayUpdate && ownerLevel && !creditNoteLocked;
  const canDraft = mayUpdate && (ownerLevel || leads) && !creditNoteLocked;
  const canPay = useAtomValue(kinClient.workPaymentRecord.permissionAtom(environmentId));
  const canGive = useAtomValue(kinClient.workAssign.permissionAtom(environmentId));
  // A company's own list: who has an entry opens the hand-over, as a task's Held by does.
  const gives =
    def !== null &&
    kinListCanBeSection({ ...def, archivedAt: null }) &&
    kinRecordHeld({ item, view, names: props.directory.names, give: canGive }).opens;
  const giveTo = () =>
    navigation.navigate("KinWorkAssign", { environmentId, orgId, task: item.key });
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const [draftingCreditNote, setDraftingCreditNote] = useState(false);
  const { busy } = changes;
  const draftNote = kinInvoiceDraftNote(item, invoice, def);
  // A draft invoice takes no payment: it says what Issue does, under its amount. Any invoice is
  // paid only through Record payment, which covers a part and the whole.
  const finish = invoice !== null ? null : entry.finish;
  const recordsPayment = invoice !== null && draftNote === null && entry.finish?.pays != null;
  const invoiceHead = invoice === null ? null : kinInvoiceHead(invoice, kinBilledName(item));
  const due = invoice === null ? null : kinInvoiceDue(item, invoice);
  const held = Option.getOrNull(AsyncResult.value(useAtomValue(kinWorkChoicesAtom(props))));
  const clients = held?.clients ?? [];
  const projects = held?.projects ?? [];
  const clientsOn = useKinSectionOn(environmentId, "clients");
  const named = useKinSectionNamed(environmentId);
  // Clients off: an entry's client and project are names alone, with no link or picker.
  const billing = clientsOn;
  const { billTo } = entry;
  const billsByName = billTo !== null && item.party === undefined && (billTo.typed || !clientsOn);
  const canName = billTo !== null && canDraft && billTo.editable;
  const { names } = props.directory;
  const people = [
    ...[...names.people].map(([id, name]) => ({ value: `person:${id}`, label: name })),
    ...[...names.agents]
      .filter(([id]) => names.retired?.has(id) !== true)
      .map(([id, name]) => ({ value: `agent:${id}`, label: name })),
  ];
  const edit = (what: string) =>
    navigation.navigate("KinEntryEdit", { environmentId, orgId, task: item.key, what });
  const setField = (key: string, value: KinFieldValue | null) =>
    void changes.update(item.rev, { fields: { [key]: value } });
  const today = kinWorkDayOf(props.now);
  const openPlace = (fact: KinListEntryView["facts"][number]) => {
    if (fact.opens === null) return;
    if (fact.id === "project")
      return openRecord("KinProject", { environmentId, orgId, project: fact.opens });
    openRecord("KinClient", { environmentId, orgId, party: fact.opens });
  };
  const details = (
    <>
      <ListSection>
        {!canChange || quote !== null || creditNote !== null ? null : (
          <Menu
            title={KIN_LISTS.entry.status}
            accessibilityRole="button"
            accessibilityLabel={`${KIN_LISTS.entry.status}: ${entry.stateLabel}. Change`}
            actions={entry.states.map((choice) => ({
              id: `${STATE}${choice.state}`,
              title: choice.label,
              state: choice.current ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent: { event } }) => {
              const choice = entry.states.find((held) => `${STATE}${held.state}` === event);
              if (busy || choice === undefined || choice.current) return;
              void changes.update(item.rev, { state: choice.state });
            }}
          >
            <View pointerEvents="none">
              <ListRowLayout
                label={entry.stateLabel}
                detail={KIN_LISTS.entry.status}
                disabled={busy}
              />
            </View>
          </Menu>
        )}
        {entry.dateLabel === null ? null : canChange ? (
          <DayRow
            label={entry.dateLabel}
            text={entry.date}
            day={entry.dateDay}
            now={props.now}
            zone={names.zone}
            disabled={busy}
            onOther={() => edit("date")}
            onPick={(day) =>
              void changes.update(
                item.rev,
                day === null ? { dateAt: null } : { dateAt: day, dateAllDay: true },
              )
            }
          />
        ) : (
          <ListRowLayout
            icon="clock"
            label={entry.date ?? KIN_LISTS.entry.noDate}
            detail={entry.dateLabel}
          />
        )}
        {entry.dueLabel === null ? null : canChange && !entry.closed ? (
          <DayRow
            label={entry.dueLabel}
            text={entry.due}
            day={entry.dueDay}
            now={props.now}
            zone={names.zone}
            disabled={busy}
            onOther={() => edit("due")}
            onPick={(day) =>
              void changes.update(
                item.rev,
                day === null ? { dueAt: null } : { dueAt: day, dueAllDay: true },
              )
            }
          />
        ) : (
          <ListRowLayout
            icon="clock"
            label={entry.due ?? KIN_LISTS.entry.noDate}
            detail={entry.dueLabel}
          />
        )}
        {entry.facts
          .map((said) => ({ ...said, label: said.id === "party" ? named(said.label) : said.label }))
          .map((fact) =>
            fact.id === "owner" && gives ? (
              <ListRow
                key={fact.id}
                label={fact.value ?? ""}
                detail={fact.label}
                disabled={busy}
                onPress={giveTo}
              />
            ) : fact.id === "party" && billTo !== null && billsByName ? (
              <View key={fact.id}>
                {[billTo.name, ...(billTo.typed ? billTo.details : [])].map((field) => {
                  const label = field.key === KIN_BILL_TO_NAME ? KIN_BILL_TO.label : field.label;
                  return canName ? (
                    <ListRow
                      key={field.key}
                      label={field.text ?? "–"}
                      detail={label}
                      disabled={busy}
                      onPress={() => edit(`field:${field.key}`)}
                    />
                  ) : field.text === null ? null : (
                    <ListRowLayout key={field.key} label={field.text} detail={label} />
                  );
                })}
                {canChange && billTo.editable && clientsOn && billTo.typed && clients.length > 0 ? (
                  <Menu
                    title={named(KIN_BILL_TO.useClient)}
                    accessibilityRole="button"
                    accessibilityLabel={named(KIN_BILL_TO.useClient)}
                    actions={clients.map((row) => ({ id: row.key, title: row.name }))}
                    onPressAction={({ nativeEvent: { event } }) => {
                      const client = clients.find((row) => row.key === event);
                      if (!busy && client !== undefined)
                        void changes.update(item.rev, kinUseClientInstead(client.key));
                    }}
                  >
                    <View pointerEvents="none">
                      <ListRowLayout label={named(KIN_BILL_TO.useClient)} disabled={busy} />
                    </View>
                  </Menu>
                ) : null}
              </View>
            ) : (fact.id === "party" || fact.id === "project") && !billing ? (
              fact.value === null ? null : (
                <ListRowLayout key={fact.id} label={fact.value} detail={fact.label} />
              )
            ) : canChange &&
              fact.id !== "owner" &&
              !(creditNote !== null && fact.id === "party") &&
              (fact.id === "category" || billing) ? (
              <PickRow
                key={fact.id}
                label={fact.label}
                shown={fact.value}
                current={fact.current}
                disabled={busy}
                choices={
                  fact.id === "category"
                    ? fact.choices
                    : (fact.id === "project" ? projects : clients).map((row) => ({
                        value: row.key,
                        label: row.name,
                      }))
                }
                onOpen={fact.opens === null || !billing ? undefined : () => openPlace(fact)}
                onPick={(value) =>
                  void changes.update(
                    item.rev,
                    fact.id === "category"
                      ? { listCategory: value as never }
                      : fact.id === "project"
                        ? { project: value as never }
                        : { party: value as never },
                  )
                }
              />
            ) : fact.value === null ? null : fact.opens === null || !billing ? (
              <ListRowLayout key={fact.id} label={fact.value} detail={fact.label} />
            ) : (
              <ListRow
                key={fact.id}
                label={fact.value}
                detail={fact.label}
                onPress={() => openPlace(fact)}
              />
            ),
          )}
        {canName && !billsByName && item.party === undefined ? (
          <ListActionRow
            label={KIN_BILL_TO.byName}
            disabled={busy}
            onPress={() => edit(`field:${KIN_BILL_TO_NAME}`)}
          />
        ) : null}
        {entry.repeat === null ? null : (
          <>
            <ListRowLayout label={entry.repeat} detail={KIN_LISTS.entry.repeats} />
            {canChange ? (
              <ListActionRow
                label={KIN_LISTS.entry.stopRepeat}
                disabled={busy}
                onPress={() => void changes.update(item.rev, { repeat: null })}
              />
            ) : null}
          </>
        )}
      </ListSection>
      {whoSees !== null ? (
        <ListSection>
          <ListRowLayout icon="person.2" label={whoSees.line} />
        </ListSection>
      ) : ownerLevel && (def === null ? item.list !== "bank_transactions" : !kinIsBankList(def)) ? (
        <ListSection>
          <KinWorkShareRow
            environmentId={environmentId}
            orgId={orgId}
            itemKey={item.key}
            shared={view.shared}
            disabled={busy}
            copy={KIN_ENTRY_SHARE}
          />
        </ListSection>
      ) : null}
      {entry.fields.length === 0 ? null : (
        <ListSection
          {...(view.privacy.private && ownerLevel && !view.shared
            ? { footer: kinEntryPrivateLine(item.owner, props.directory.names) }
            : {})}
        >
          {entry.fields
            .filter(
              (field) =>
                (invoice === null && creditNote === null) || field.key !== KIN_INVOICE_NUMBER_FIELD,
            )
            .map((field) => {
              const { opens } = field;
              const label = (
                <View className="flex-row items-center gap-2">
                  <Text className="text-sm text-foreground-muted">{field.label}</Text>
                  {field.private ? <KinWorkPrivateMark label="" /> : null}
                  {field.retired ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {KIN_LISTS.entry.retiredField}
                    </Text>
                  ) : null}
                </View>
              );
              const editable =
                canDraft &&
                !field.retired &&
                (canChange || field.type !== "file") &&
                !(creditNote !== null && field.key === "invoice") &&
                !(item.list === "receipts" && field.key === KIN_INVOICE_NUMBER_FIELD);
              const current = typeof field.value === "string" ? field.value : null;
              const openLink =
                creditNote !== null && field.key === "invoice" && creditNote.invoiceKey !== null
                  ? () =>
                      openRecord("KinWorkItem", {
                        environmentId,
                        orgId,
                        task: creditNote.invoiceKey!,
                      })
                  : opens === null
                    ? undefined
                    : () =>
                        opens.list === "projects"
                          ? openRecord("KinProject", {
                              environmentId,
                              orgId,
                              project: opens.key,
                            })
                          : openRecord("KinClient", {
                              environmentId,
                              orgId,
                              party: opens.key,
                            });
              const fileDoc = kinInvoiceFileDoc(field, invoice ?? creditNote);
              if (
                field.files.length > 0 ||
                fileDoc !== null ||
                (editable && field.type === "file")
              ) {
                const ids = field.files.map((file) => file.attachmentId);
                return (
                  <View key={field.key}>
                    <View className="gap-2 px-4 py-3">
                      {label}
                      {field.files.length === 0 ? null : (
                        <EntryFiles
                          environmentId={environmentId}
                          files={field.files}
                          onPreview={setPreview}
                        />
                      )}
                    </View>
                    {fileDoc === null ? null : (
                      <ListRow
                        icon="doc.text"
                        label={fileDoc.title}
                        detail={fileDoc.key}
                        onPress={() =>
                          openRecord("KinDoc", { environmentId, orgId, doc: fileDoc.key })
                        }
                      />
                    )}
                    {!editable
                      ? null
                      : field.files.map((file) => (
                          <ListActionRow
                            key={file.attachmentId}
                            label={`${KIN_LISTS.entry.removeFile} ${file.name}`}
                            tone="danger"
                            disabled={busy}
                            onPress={() =>
                              setField(
                                field.key,
                                ids.length === 1
                                  ? null
                                  : ids.filter((id) => id !== file.attachmentId),
                              )
                            }
                          />
                        ))}
                    {editable && ids.length < KIN_FIELD_FILES_MAX ? (
                      <ListActionRow
                        label={KIN_LISTS.entry.addFile}
                        disabled={busy}
                        onPress={() => edit(`field:${field.key}`)}
                      />
                    ) : null}
                  </View>
                );
              }
              if (editable && field.type === "date")
                return (
                  <DayRow
                    key={field.key}
                    label={field.label}
                    text={field.text}
                    day={current}
                    now={props.now}
                    zone={names.zone}
                    disabled={busy}
                    onOther={() => edit(`field:${field.key}`)}
                    onPick={(day) => setField(field.key, day)}
                  />
                );
              if (
                editable &&
                (field.type === "choice" ||
                  field.type === "person" ||
                  field.type === "link" ||
                  field.type === "yesno")
              )
                return (
                  <PickRow
                    key={field.key}
                    label={field.label}
                    shown={field.text}
                    current={current}
                    disabled={busy}
                    choices={
                      field.type === "yesno"
                        ? KIN_YES_NO
                        : field.type === "person"
                          ? kinPersonChoices(field.key, people)
                          : field.type === "choice"
                            ? field.choices.map((choice) => ({ value: choice, label: choice }))
                            : (field.link === "projects" ? projects : clients).map((row) => ({
                                value: row.recordId,
                                label: row.name,
                              }))
                    }
                    onOpen={openLink}
                    onPick={(value) => setField(field.key, value)}
                  />
                );
              if (
                editable &&
                (field.type === "text" || field.type === "money" || field.type === "number")
              )
                return (
                  <ListRow
                    key={field.key}
                    label={field.text ?? "–"}
                    detail={field.label}
                    disabled={busy}
                    onPress={() => edit(`field:${field.key}`)}
                  />
                );
              return openLink === undefined ? (
                <View key={field.key} className="min-h-14 justify-center gap-1 px-4 py-3">
                  {label}
                  <Text
                    textRole="body"
                    selectable
                    className={field.text === null ? "text-foreground-muted" : "text-foreground"}
                  >
                    {field.text ?? "–"}
                  </Text>
                </View>
              ) : (
                <ListRow
                  key={field.key}
                  label={
                    creditNote !== null && field.key === "invoice"
                      ? (creditNote.invoiceName ?? field.text ?? "–")
                      : (field.text ?? "–")
                  }
                  detail={field.label}
                  onPress={openLink}
                />
              );
            })}
        </ListSection>
      )}
      {entry.otherFiles.length === 0 ? null : (
        <View className="gap-2 px-2">
          <Text textRole="footnote" className="text-foreground-muted">
            {KIN_LISTS.entry.files}
          </Text>
          <EntryFiles
            environmentId={environmentId}
            files={entry.otherFiles}
            onPreview={setPreview}
          />
        </View>
      )}
    </>
  );
  const takeBack = (paymentId: string) =>
    Dialog.confirm({
      title: KIN_LISTS.entry.takeBackTitle,
      message: KIN_LISTS.entry.takeBackDetail,
      confirmText: KIN_LISTS.entry.takeBack,
      destructive: true,
      onConfirm: () => void changes.takeBack(paymentId),
    });
  return (
    <>
      <View className="gap-3 px-2">
        {/* The bar names the list, so the line above the title is the entry's key alone. */}
        <Text textRole="footnote" selectable className="text-foreground-muted">
          {invoiceHead?.quiet ?? item.key}
        </Text>
        <Text
          textRole="headline"
          accessibilityRole="header"
          className="font-t3-bold text-foreground"
        >
          {invoiceHead?.title ?? creditNote?.heading ?? item.title}
        </Text>
        {due !== null ? (
          <View className="gap-0.5">
            <Text textRole="title" selectable className="font-t3-bold tabular-nums text-foreground">
              {due.figure}{" "}
              <Text textRole="body" className="font-t3-regular text-foreground-muted">
                {KIN_INVOICE_PAGE.due}
              </Text>
            </Text>
            {entry.due === null ? null : (
              <Text
                textRole="footnote"
                className={entry.late ? "text-danger-foreground" : "text-foreground-muted"}
              >
                {KIN_INVOICE_PAGE.dueLine(entry.due, entry.late)}
              </Text>
            )}
            {due.line === null ? null : (
              <Text textRole="footnote" className="tabular-nums text-foreground-muted">
                {due.line}
              </Text>
            )}
          </View>
        ) : entry.amountEdit !== null && canDraft ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${KIN_LISTS.entry.amount}: ${entry.amount ?? KIN_LISTS.entry.none}. ${KIN_LISTS.entry.edit}`}
            disabled={busy}
            onPress={() => edit("amount")}
            className="min-h-11 flex-row items-center gap-2 self-start active:opacity-60"
          >
            <Text
              textRole="title"
              className={
                entry.amount === null
                  ? "text-foreground-muted"
                  : "font-t3-bold tabular-nums text-foreground"
              }
            >
              {entry.amount ?? `Add ${KIN_LISTS.entry.amount.toLowerCase()}`}
            </Text>
            <SymbolView name="square.and.pencil" size={15} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : entry.amount === null ? null : (
          <Text textRole="title" selectable className="font-t3-bold tabular-nums text-foreground">
            {entry.amount}
          </Text>
        )}
        <View className="flex-row flex-wrap items-center gap-2">
          <KinWorkStateSymbol state={entry.state} />
          <Text textRole="body" className="text-foreground">
            {quote?.stateLabel ?? creditNote?.stateLabel ?? entry.stateLabel}
          </Text>
          {invoice?.void === true ? (
            entry.stateLabel === KIN_INVOICES.void ? null : (
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {KIN_INVOICES.void}
              </Text>
            )
          ) : entry.late && quote === null && creditNote === null && due === null ? (
            <Text textRole="footnote" className="font-t3-medium text-danger-foreground">
              {KIN_LISTS.late}
            </Text>
          ) : null}
        </View>
        {said === undefined ? null : (
          <Text textRole="footnote" className="text-danger-foreground">
            {said.join(" ")}
          </Text>
        )}
        {invoice !== null ? (
          <>
            <KinInvoiceCurrency
              environmentId={environmentId}
              orgId={orgId}
              item={item}
              rates={rates}
              settled={invoice.settled}
            />
            {due === null ? <KinInvoiceFigures invoice={invoice} /> : null}
            {draftNote === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {KIN_INVOICE_PAGE.issueLine(invoice.prefix)}
              </Text>
            )}
            <KinInvoiceSent invoice={invoice} />
          </>
        ) : entry.balance === null ? null : (
          <View className="flex-row gap-6">
            <View className="gap-0.5">
              <Text textRole="footnote" className="text-foreground-muted">
                {KIN_LISTS.entry.left}
              </Text>
              <Text textRole="body" selectable className="tabular-nums text-foreground">
                {entry.balance.settled ? KIN_LISTS.entry.paidInFull : entry.balance.leftText}
              </Text>
            </View>
            <View className="gap-0.5">
              <Text textRole="footnote" className="text-foreground-muted">
                {entry.balance.receivedLabel}
              </Text>
              <Text textRole="body" selectable className="tabular-nums text-foreground">
                {entry.balance.receivedText}
              </Text>
            </View>
          </View>
        )}
      </View>
      {invoice === null ? null : (
        <KinInvoiceCreditOffer
          {...props}
          itemKey={item.key}
          invoice={invoice}
          actions={money}
          busy={busy}
        />
      )}
      {quote !== null ? (
        <KinQuoteActions
          {...props}
          item={item}
          quote={quote}
          def={def}
          busy={busy}
          canChange={canChange}
          onState={(state) => void changes.update(item.rev, { state })}
          onMakePdf={props.onMake}
        />
      ) : creditNote !== null ? (
        <KinCreditNoteActions
          {...props}
          item={item}
          note={creditNote}
          def={def}
          actions={money}
          busy={busy}
          onMakePdf={props.onMake}
        />
      ) : !canChange ? null : (
        <View className="gap-2">
          {finish === null ? null : (
            <Button
              tone="primary"
              fullWidth
              icon="checkmark"
              label={finish.label}
              loading={busy}
              disabled={busy || (finish.pays !== null && !canPay)}
              onPress={() =>
                void (finish.pays === null
                  ? changes.update(item.rev, { state: "done" })
                  : changes.pay({ amount: finish.pays, paidOn: today, clientRequestId: uuidv4() }))
              }
            />
          )}
          {!recordsPayment || !canPay ? null : (
            <Button
              tone="primary"
              fullWidth
              label={KIN_INVOICE_PAGE.recordPayment}
              disabled={busy}
              onPress={() =>
                navigation.navigate("KinPayment", { environmentId, orgId, task: item.key })
              }
            />
          )}
          {finish?.pays == null || !canPay ? null : (
            <Button
              tone="secondary"
              fullWidth
              label={KIN_LISTS.entry.recordPayment}
              disabled={busy}
              onPress={() =>
                navigation.navigate("KinPayment", { environmentId, orgId, task: item.key })
              }
            />
          )}
        </View>
      )}
      {canChange && kinSuggestion(item) ? (
        <KinSuggestionKeep {...props} item={item} def={def} />
      ) : null}
      {invoice === null ? null : (
        <KinInvoiceActions
          {...props}
          itemKey={item.key}
          invoice={invoice}
          def={def}
          actions={money}
          busy={busy}
          party={item.party ?? null}
          currency={item.amount?.currency ?? def?.currency ?? KIN_DEFAULT_HOME_CURRENCY}
          onMake={props.onMake}
          onCreditNote={() => setDraftingCreditNote(true)}
        />
      )}
      {draftingCreditNote && invoice?.creditNoteMax != null ? (
        <KinCreditNoteDraftForm
          owed={invoice.creditNoteMax}
          busy={busy || money.busy}
          onSave={async (input) => {
            const made = await money.draftCreditNote(item.key, input);
            if (made === null) return false;
            setDraftingCreditNote(false);
            openRecord("KinWorkItem", { environmentId, orgId, task: made.key });
            return true;
          }}
          onCancel={() => setDraftingCreditNote(false)}
        />
      ) : null}
      <KinMoneyActionNotice
        actions={money}
        environmentId={props.environmentId}
        orgId={props.orgId}
      />
      {changes.problem === null ? null : (
        <Notice message={changes.problem} tone="danger" onDismiss={changes.dismiss} />
      )}
      <KinAsideNote environmentId={environmentId} orgId={orgId} record={item.key} names={names} />
      <KinWatchLine environmentId={environmentId} orgId={orgId} recordKey={item.key} />
      <KinSinceLookedLine
        view={props.sinceLooked ?? null}
        onPress={() => props.onOpenSinceLooked?.()}
        className="px-2"
      />
      {invoice === null ? details : null}
      {invoice !== null ? (
        <>
          <KinInvoicePayments
            {...props}
            itemKey={item.key}
            invoice={invoice}
            actions={money}
            canPay={canPay}
            busy={busy}
            onTakeBack={takeBack}
          />
          <KinPageFold title={KIN_INVOICE_PAGE.details} summary={KIN_INVOICE_PAGE.detailsLine}>
            {due === null ? null : (
              <ListSection>
                {entry.amountEdit !== null && canDraft ? (
                  <ListRow
                    label={entry.amount ?? KIN_LISTS.entry.none}
                    detail={KIN_INVOICES.total}
                    disabled={busy}
                    onPress={() => edit("amount")}
                  />
                ) : entry.amount === null ? null : (
                  <ListRowLayout label={entry.amount} detail={KIN_INVOICES.total} />
                )}
              </ListSection>
            )}
            {due === null ? null : <KinInvoiceFigures invoice={invoice} />}
            {details}
            <KinInvoiceDocuments {...props} invoice={invoice} />
          </KinPageFold>
        </>
      ) : entry.balance === null ? null : (
        <ListSection title={KIN_LISTS.entry.payments}>
          {entry.payments.length === 0 ? (
            <Text textRole="body" className="px-4 py-3 text-foreground-muted">
              {KIN_LISTS.entry.noPayments}
            </Text>
          ) : (
            entry.payments.map((payment) => {
              const detail = [
                payment.when,
                payment.note,
                payment.source,
                payment.voided ? KIN_LISTS.entry.takenBack : null,
              ]
                .filter((part) => part !== null)
                .join(" · ");
              return (
                <View key={payment.paymentId}>
                  <ListRowLayout
                    label={payment.amount}
                    description={detail}
                    disabled={payment.voided}
                  />
                  {payment.voided || !canPay ? null : (
                    <ListActionRow
                      label={`${KIN_LISTS.entry.takeBack} ${payment.amount}`}
                      tone="danger"
                      disabled={busy}
                      onPress={() => takeBack(payment.paymentId)}
                    />
                  )}
                </View>
              );
            })
          )}
        </ListSection>
      )}
      {view.notes === null && !kinHasNotesHistory(item) ? null : (
        <View className="gap-2 px-2">
          <Text textRole="footnote" className="text-foreground-muted">
            {KIN_LISTS.entry.notes}
          </Text>
          {view.notes === null ? null : (
            <Text textRole="body" selectable className="text-foreground">
              {view.notes}
            </Text>
          )}
          <KinNotesVersions
            item={item}
            names={names}
            now={props.now}
            busy={changes.busy}
            onRestore={canChange ? (notes) => void changes.update(item.rev, { notes }) : null}
          />
        </View>
      )}
      {props.links}
      {props.history}
      {agent === null ? null : (
        <Button
          tone="secondary"
          icon="bubble.left"
          label={KIN_LISTS.entry.askChange}
          onPress={() => {
            navigation.goBack();
            agent.ask(
              kinAskRecordDraft({
                key: item.key,
                title: item.title,
                number: item.fields?.number,
              }),
            );
          }}
        />
      )}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodeKey = Schema.decodeUnknownOption(KinRecordKey);
const decodeList = Schema.decodeUnknownOption(KinListId);

export type KinPaymentParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly task: string;
};

/** Money that came in against an entry: how much, when, and a word about how. */
export function KinPaymentScreen({ route }: StaticScreenProps<KinPaymentParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const key = Option.getOrNull(decodeKey(route.params.task));
  const close = () => navigation.goBack();
  if (environmentId === null || orgId === null || key === null) {
    return (
      <KinWorkFrame title={KIN_LISTS.entry.recordPayment} onClose={close}>
        <EmptyState variant="plain" {...KIN_LISTS.entry.gone} />
      </KinWorkFrame>
    );
  }
  return <KinPaymentForm environmentId={environmentId} orgId={orgId} itemKey={key} />;
}

function KinPaymentForm(props: KinWorkTarget & { readonly itemKey: KinRecordKey }) {
  const navigation = useNavigation();
  const { environmentId, orgId, itemKey } = props;
  const gate = useKinGate(
    kinClient.workPaymentRecord.permissionStateAtom(environmentId),
    environmentId,
  );
  const allowed = gate === null;
  const state = kinWorkItemState(
    useAtomValue(kinClient.workItem({ environmentId, input: { orgId, key: itemKey } })),
    null,
  );
  const item = state._tag === "ready" ? state.item : null;
  useKinWorkItemWatch(props, itemKey, item === null ? null : item.seq);
  const directory = useKinWorkDirectory(props, allowed);
  const lists = useKinLists(props, { enabled: allowed, archived: true });
  const context = useKinListContext(props, directory, allowed);
  const changes = useKinEntryChanges(props, itemKey);
  const now = new Date(useNowMinuteMs());
  const today = kinWorkDayOf(now);
  const [draft, setDraft] = useState<KinPaymentDraft>({
    amount: "",
    paidOn: today,
    note: "",
    tds: "",
  });
  // Until an amount is typed, it is what is still owed; a part payment is typed over it.
  const [amountTyped, setAmountTyped] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [requestId] = useState(uuidv4);
  const [month, setMonth] = useState<string | null>(null);
  const leave = useKinAskBeforeDiscard(
    [draft.amount, draft.note, draft.tds ?? ""].some((typed) => typed.trim() !== ""),
  );
  const close = () => navigation.goBack();
  const title = KIN_LISTS.entry.recordPayment;
  if (!allowed) {
    return (
      <KinWorkFrame title={title} onClose={close}>
        <KinGateView gate={gate ?? "refused"} refused={KIN_LISTS.onlyOwner} label={title} />
      </KinWorkFrame>
    );
  }
  if (item === null) {
    return (
      <KinWorkFrame title={title} onClose={close}>
        {state._tag === "loading" ? (
          <KinWorkLoading label="Loading entry" />
        ) : (
          <EmptyState variant="plain" {...KIN_LISTS.entry.gone} />
        )}
      </KinWorkFrame>
    );
  }
  const def = kinListsOf(lists).find((one) => one.list === item.list) ?? null;
  const entry = kinListEntryView(item, def, context);
  const left = entry.balance?.left ?? null;
  if (left === null || entry.balance === null) {
    return (
      <KinWorkFrame title={title} onClose={close}>
        <EmptyState
          variant="plain"
          title="Nothing to receive"
          detail="This entry doesn't take payments."
        />
      </KinWorkFrame>
    );
  }
  const days = [0, 1, 2, 3, 4, 5, 6].map((back) =>
    kinWorkDayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)),
  );
  const paying = amountTyped ? draft : { ...draft, amount: kinPaymentStart(left, today).amount };
  const save = async () => {
    const checked = kinPaymentCheck(paying, left);
    if (!checked.ok) return setProblem(checked.problem);
    setProblem(null);
    const saved = await changes.pay({
      amount: checked.amount,
      ...(checked.tds === undefined ? {} : { tds: checked.tds }),
      paidOn: draft.paidOn,
      ...(draft.note.trim() === "" ? {} : { note: draft.note.trim() }),
      clientRequestId: requestId,
    });
    if (!saved) return;
    leave();
    close();
  };
  const shown = problem ?? changes.problem;
  return (
    <KinWorkFrame
      title={title}
      form
      onClose={close}
      confirm={{
        label: kinPaymentSaveLabel(paying, left),
        onPress: () => void save(),
        loading: changes.busy,
        disabled: changes.busy || (paying.amount.trim() === "" && paying.tds?.trim() === ""),
      }}
    >
      <View className="gap-1 px-2">
        <Text textRole="body" className="text-foreground">
          {item.title}
        </Text>
        <Text textRole="footnote" className="tabular-nums text-foreground-muted">
          {`${entry.balance.leftText} ${KIN_LISTS.entry.left.toLowerCase()}`}
        </Text>
      </View>
      {shown === null ? null : <Notice message={shown} tone="danger" />}
      <ListSection footer={KIN_INVOICE_PAGE.payNoteFull}>
        <KinWorkTextField
          label={KIN_LISTS.entry.payAmount}
          value={paying.amount}
          autoFocus
          keyboard="numbers"
          disabled={changes.busy}
          onChangeText={(amount) => {
            setAmountTyped(true);
            setDraft({ ...draft, amount });
          }}
        />
        {entry.takesTds ? (
          <KinWorkTextField
            label={KIN_LISTS.entry.payTds}
            placeholder={KIN_INVOICE_PAGE.tdsNone}
            value={draft.tds ?? ""}
            keyboard="numbers"
            disabled={changes.busy}
            onChangeText={(tds) => setDraft({ ...draft, tds })}
          />
        ) : null}
      </ListSection>
      <ListSection>
        <Menu
          title={KIN_LISTS.entry.payDay}
          accessibilityRole="button"
          accessibilityLabel={`${KIN_LISTS.entry.payDay}: ${kinWorkDueLabel(draft.paidOn, now)}. Change`}
          actions={[
            ...days.map((day) => ({
              id: `${DAY}${day}`,
              title: kinWorkDueLabel(day, now),
              state: day === draft.paidOn ? ("on" as const) : ("off" as const),
            })),
            { id: OTHER_DAY, title: "Pick a day", image: "calendar" },
          ]}
          onPressAction={({ nativeEvent: { event } }) => {
            if (event === OTHER_DAY) return setMonth(draft.paidOn.slice(0, 7));
            if (event.startsWith(DAY)) {
              setMonth(null);
              setDraft({ ...draft, paidOn: event.slice(DAY.length) });
            }
          }}
        >
          <View pointerEvents="none">
            <ListRowLayout
              icon="clock"
              label={kinWorkDueLabel(draft.paidOn, now)}
              detail={KIN_LISTS.entry.payDay}
            />
          </View>
        </Menu>
      </ListSection>
      {month === null ? null : (
        <KinMonthGrid
          label={kinDatesMonth(month, [], directory.names, now).label}
          weeks={kinDatesMonth(month, [], directory.names, now).weeks}
          selected={draft.paidOn}
          disabled={changes.busy}
          onPick={(paidOn) => {
            setDraft({ ...draft, paidOn });
            setMonth(null);
          }}
          onShift={(by) => setMonth(kinShiftMonth(month, by))}
        />
      )}
      <ListSection>
        <KinWorkTextField
          label={KIN_LISTS.entry.payNote}
          value={draft.note}
          maxLength={500}
          disabled={changes.busy}
          placeholder={KIN_LISTS.entry.payNotePlaceholder}
          onChangeText={(note) => setDraft({ ...draft, note })}
        />
      </ListSection>
    </KinWorkFrame>
  );
}

export type KinListSettingsParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly list: string;
};

/** A list's own names, the details it keeps, and putting it away. */
export function KinListSettingsScreen({ route }: StaticScreenProps<KinListSettingsParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const list = Option.getOrNull(decodeList(route.params.list));
  const close = () => navigation.goBack();
  if (environmentId === null || orgId === null || list === null) {
    return (
      <KinWorkFrame title={KIN_LISTS.edit.title} onClose={close}>
        <EmptyState
          variant="plain"
          title="This link doesn't open a list"
          detail="Open Lists from Work."
        />
      </KinWorkFrame>
    );
  }
  return <KinListSettingsGate environmentId={environmentId} orgId={orgId} list={list} />;
}

function KinListSettingsGate(props: KinWorkTarget & { readonly list: KinListId }) {
  const navigation = useNavigation();
  const gate = useKinGate(
    kinClient.workListUpdate.permissionStateAtom(props.environmentId),
    props.environmentId,
  );
  const allowed = gate === null;
  const lists = useKinLists(props, { enabled: allowed, archived: true });
  const def = kinListsOf(lists).find((one) => one.list === props.list);
  const close = () => navigation.goBack();
  if (!allowed || lists.state._tag === "refused") {
    return (
      <KinWorkFrame title={KIN_LISTS.edit.title} onClose={close}>
        <KinGateView
          gate={gate ?? "refused"}
          refused={KIN_LISTS.onlyOwner}
          label={KIN_LISTS.edit.title}
        />
      </KinWorkFrame>
    );
  }
  if (def === undefined) {
    return (
      <KinWorkFrame title={KIN_LISTS.edit.title} onClose={close}>
        {lists.state._tag === "loading" ? (
          <KinWorkLoading label="Loading list" />
        ) : (
          <EmptyState variant="plain" title={KIN_LISTS.listGone} detail={KIN_LISTS.goneDetail} />
        )}
      </KinWorkFrame>
    );
  }
  // The form restarts from the list as it is after each change to its fields.
  return <KinListSettingsForm key={def.rev} {...props} def={def} />;
}

function KinListSettingsForm(props: KinWorkTarget & { readonly def: KinListDefinition }) {
  const navigation = useNavigation();
  const { def, orgId } = props;
  const changes = useKinListChanges(props);
  const [draft, setDraft] = useState(() => kinListEditDraftOf(def));
  const close = () => navigation.goBack();
  const save = async () => {
    const checked = kinListEditInput(orgId, def, draft);
    if (!checked.ok) return changes.setProblem(checked.problem);
    if (checked.input === null || (await changes.send(checked.input))) close();
  };
  const change = (patch: {
    readonly archived?: boolean;
    readonly retireFields?: ReadonlyArray<string>;
    readonly restoreFields?: ReadonlyArray<string>;
  }) => changes.send({ orgId, list: def.list, rev: def.rev, ...patch });
  return (
    <KinWorkFrame
      title={KIN_LISTS.edit.title}
      form
      onClose={close}
      confirm={{
        label: KIN_LISTS.edit.save,
        onPress: () => void save(),
        loading: changes.busy,
        disabled: changes.busy,
      }}
    >
      {changes.problem === null ? null : (
        <Notice message={changes.problem} tone="danger" onDismiss={changes.dismiss} />
      )}
      <ListSection>
        <KinWorkTextField
          label={KIN_LISTS.edit.name}
          value={draft.name}
          maxLength={KIN_LIST_LABEL_MAX}
          disabled={changes.busy}
          onChangeText={(name) => setDraft({ ...draft, name })}
        />
      </ListSection>
      <ListSection title={KIN_LISTS.edit.states}>
        {def.states.map((state) => (
          <KinWorkTextField
            key={state}
            label={kinListStateLabel(null, state)}
            value={draft.stateLabels[state] ?? ""}
            maxLength={KIN_LIST_LABEL_MAX}
            disabled={changes.busy}
            onChangeText={(text) =>
              setDraft({ ...draft, stateLabels: { ...draft.stateLabels, [state]: text } })
            }
          />
        ))}
      </ListSection>
      {def.categories.length === 0 ? null : (
        <ListSection title={KIN_LISTS.edit.categories}>
          {def.categories.map((category) => (
            <KinWorkTextField
              key={category}
              label={kinCategoryLabel(category, null)}
              value={draft.categoryLabels[category] ?? ""}
              placeholder={kinCategoryLabel(category, null)}
              maxLength={KIN_LIST_LABEL_MAX}
              disabled={changes.busy}
              onChangeText={(text) =>
                setDraft({
                  ...draft,
                  categoryLabels: { ...draft.categoryLabels, [category]: text },
                })
              }
            />
          ))}
        </ListSection>
      )}
      {!kinListCanTogglePayments(def) ? null : (
        <ListSection footer={KIN_LISTS.edit.paymentsDetail}>
          <KinWorkToggleRow
            label={KIN_LISTS.edit.payments}
            value={draft.payments}
            disabled={changes.busy}
            onValueChange={(payments) => setDraft({ ...draft, payments })}
          />
        </ListSection>
      )}
      {!kinListCanOpenToTeam(def) ? null : (
        <ListSection footer={KIN_LISTS.edit.teamDetail}>
          <KinWorkToggleRow
            label={KIN_LISTS.edit.team}
            value={draft.team}
            disabled={changes.busy}
            onValueChange={(team) => setDraft({ ...draft, team })}
          />
        </ListSection>
      )}
      {def.fields.length === 0 ? null : (
        <ListSection title={KIN_LISTS.edit.fields}>
          {def.fields.map((field) => (
            <View key={field.key}>
              <ListRowLayout
                label={field.label}
                {...(field.retired ? { description: KIN_LISTS.edit.retired } : {})}
              />
              <ListActionRow
                label={`${field.retired ? KIN_LISTS.edit.restore : KIN_LISTS.edit.retire}: ${field.label}`}
                disabled={changes.busy}
                onPress={() =>
                  void change(
                    field.retired ? { restoreFields: [field.key] } : { retireFields: [field.key] },
                  )
                }
              />
            </View>
          ))}
        </ListSection>
      )}
      <ListSection {...(def.archivedAt === null ? { footer: KIN_LISTS.edit.archiveDetail } : {})}>
        <ListActionRow
          label={def.archivedAt === null ? KIN_LISTS.edit.archive : KIN_LISTS.edit.restoreList}
          disabled={changes.busy}
          onPress={() =>
            void change({ archived: def.archivedAt === null }).then((ok) => {
              if (ok) close();
            })
          }
        />
      </ListSection>
    </KinWorkFrame>
  );
}
