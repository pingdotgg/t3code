import { kinEntryFacts } from "@t3tools/client-runtime/kin/kinAttention";
import { weekStartsOn } from "../timestampFormat";
import { KinAsideNote } from "./KinAttention";
import { useKinAttention } from "./useKinAttention";
import { KinWatchLine } from "./KinWatchLine";
import { KinSinceLookedLine, scrollIntoViewRespectingMotion } from "./KinSinceLookedLine";
import type { KinSinceLookedView } from "@t3tools/client-runtime/kin/kinSinceLooked";
import { kinPersonChoices } from "@t3tools/client-runtime/kin/kinMoneyForms";
import { useKinOpensClients } from "./useKinOwnerLevel";
import { KIN_DEFAULT_HOME_CURRENCY } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { kinHasNotesHistory } from "@t3tools/client-runtime/kin/kinTemplates";
import { kinAskRecordDraft } from "@t3tools/client-runtime/kin/kinAskRecord";
import {
  KIN_FIELD_FILES_MAX,
  KIN_YES_NO,
  KIN_LISTS,
  kinEntryPrivateLine,
  kinEntryWhoSees,
  kinAmountCheck,
  kinFieldCheck,
  kinListEntryView,
  kinPaymentCheck,
  kinSuggestion,
  type KinListEntryView,
  type KinListFieldView,
  type KinPaymentDraft,
} from "@t3tools/client-runtime/kin/kinLists";
import {
  KIN_ENTRY_SHARE,
  kinWorkDayOf,
  kinWorkDueChoices,
  type KinWorkItemView,
} from "@t3tools/client-runtime/kin/kinWork";
import { KIN_QUOTES_LIST, kinQuoteRow } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import { KIN_WORK_COPY } from "@t3tools/client-runtime/kin/kinWorkChanges";
import {
  KIN_CREDIT_NOTES_LIST,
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
  kinInvoiceHistoryFold,
  kinIssuedAmountQuestion,
  kinPaymentSaveLabel,
  kinPaymentStart,
  KIN_INVOICE_PAGE,
} from "@t3tools/client-runtime/kin/kinInvoices";
import type { KinFieldValue, KinFileRef, KinRecordDetail, KinRecordKey } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  CheckIcon,
  ChevronDownIcon,
  FileIcon,
  FileTextIcon,
  MessageSquareIcon,
  PlusIcon,
  RepeatIcon,
  XIcon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import {
  ExpandedImageDialogHost,
  openExpandedImagePreview,
} from "../components/chat/ExpandedImageDialog";
import { AttachmentImage } from "../components/media/AttachmentImage";
import { Alert, AlertDescription } from "../components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Calendar } from "../components/ui/calendar";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../components/ui/menu";
import { SheetDescription, SheetHeader, SheetTitle } from "../components/ui/sheet";
import { cn, randomUUID } from "../lib/utils";
import {
  KinInvoiceActions,
  KinInvoiceCreditOffer,
  KinMakeDocumentStep,
  KinQuoteActions,
  KinInvoiceDocuments,
  KinInvoiceFigures,
  KinInvoiceSent,
  KinInvoicePayments,
  KinMoneyActionNotice,
} from "./KinInvoice";
import { KinCreditNoteActions, KinCreditNoteDraftForm } from "./KinCreditNote";
import { KinSuggestionKeep } from "./KinMoneySuggested";
import { KinInvoiceCurrency } from "./KinMoneyEstimate";
import { KinNotesVersions } from "./KinConfirm";
import { KinEntryFilePicker, KinEntryPick, KinEntryText } from "./KinWorkEntryEdit";
import { KinCountryFirstField } from "./KinCountryFirst";
import { KinWorkPrivateMark, KinWorkSection as Section } from "./KinWorkParts";
import { KinWorkShareRow } from "./KinWorkShareRow";
import { useKinOwnerLevel } from "./useKinOwnerLevel";
import { KinWorkStateIcon } from "./KinWorkStateIcon";
import { kinClient } from "./kinClient";
import {
  kinListsOf,
  useKinAskAgent,
  useKinEntryChanges,
  useKinListContext,
  useKinLists,
  useKinMoneyActions,
  useKinRates,
} from "./useKinMoney";
import { kinWorkChoicesAtom, type KinWorkDirectory, type KinWorkTarget } from "./useKinWork";
import { useKinSectionNamed, useKinSectionOn, useKinShell } from "./useKinShell";
import { kinListCanBeSection } from "@t3tools/client-runtime/kin/kinShell";
import {
  KIN_BILL_TO,
  kinBilledName,
  kinBillToFieldPatch,
  kinUseClientInstead,
} from "@t3tools/client-runtime/kin/kinBillTo";

const isImage = (file: KinFileRef) => file.mimeType.startsWith("image/");

/** An entry's files: a photo opens large, anything else downloads. */
function EntryFiles(
  props: KinWorkTarget & {
    readonly files: ReadonlyArray<KinFileRef>;
    readonly previewKey: string;
    /** Takes the file off the entry; the file itself stays in its chat. */
    readonly onRemove?: ((file: KinFileRef) => void) | undefined;
  },
) {
  const { files } = props;
  const urls = useAssetUrls(
    props.environmentId,
    files.map((file) => ({
      _tag: "attachment" as const,
      attachmentId: file.attachmentId,
      fileName: file.name,
      mimeType: file.mimeType,
    })),
  );
  const images = files.flatMap((file, index) => {
    const src = urls[index];
    return isImage(file) && src != null
      ? [{ id: file.attachmentId, src, name: file.name, mimeType: file.mimeType }]
      : [];
  });
  return (
    <ul className="flex flex-wrap gap-2">
      {files.map((file, index) => {
        const src = urls[index] ?? null;
        const at = images.findIndex((image) => image.id === file.attachmentId);
        return (
          <li key={file.attachmentId} className="relative min-w-0">
            {props.onRemove === undefined ? null : (
              <div className="absolute -end-2 -top-2 z-10">
                <Button
                  size="icon-xs"
                  variant="outline"
                  aria-label={`${KIN_LISTS.entry.removeFile} ${file.name}`}
                  onClick={() => props.onRemove?.(file)}
                >
                  <XIcon />
                </Button>
              </div>
            )}
            {isImage(file) && src !== null ? (
              <button
                type="button"
                aria-label={`Open ${file.name}`}
                onClick={() =>
                  openExpandedImagePreview(props.previewKey, {
                    images: images.map(({ id: _id, ...image }) => image),
                    index: Math.max(at, 0),
                  })
                }
                className="block size-24 cursor-zoom-in overflow-hidden rounded-lg border border-border/80 outline-none ring-ring focus-visible:ring-2 focus-visible:ring-inset"
              >
                <AttachmentImage
                  name={file.name}
                  mimeType={file.mimeType}
                  src={src}
                  alt={file.name}
                  decoding="async"
                  className="block size-full object-cover"
                />
              </button>
            ) : (
              <a
                {...(src === null ? {} : { href: src, download: file.name })}
                aria-disabled={src === null}
                className="flex max-w-56 items-center gap-2 rounded-md border border-border/80 px-2 py-1.5 text-sm text-foreground outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
              >
                <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{file.name}</span>
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One of the entry's two dates as its own control: the days people pick, any other day, or none. */
function DayMenu(props: {
  readonly label: string;
  readonly text: string | null;
  readonly day: string | null;
  readonly now: Date;
  readonly zone: string | null;
  readonly disabled: boolean;
  readonly onPick: (day: string | null) => void;
}) {
  const picked = props.day === null ? undefined : new Date(`${props.day}T00:00:00`);
  const shown = props.text ?? KIN_LISTS.entry.noDate;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            disabled={props.disabled}
            aria-label={`${props.label}: ${shown}. Change`}
          />
        }
      >
        {shown}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        {kinWorkDueChoices(props.now, props.zone).map((choice) => (
          <MenuItem
            key={choice.day}
            disabled={choice.day === props.day}
            onClick={() => props.onPick(choice.day)}
          >
            {choice.label}
          </MenuItem>
        ))}
        <MenuSub>
          <MenuSubTrigger>{KIN_WORK_COPY.pickDate}</MenuSubTrigger>
          <MenuSubPopup>
            <Calendar
              mode="single"
              {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
              selected={picked}
              defaultMonth={picked ?? props.now}
              onSelect={(date) => {
                if (date !== undefined) props.onPick(kinWorkDayOf(date));
              }}
            />
          </MenuSubPopup>
        </MenuSub>
        {props.text === null ? null : (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => props.onPick(null)}>{KIN_LISTS.entry.noDate}</MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

/** Money that came in against the entry: how much, when, and a word about how. */
function PaymentForm(props: {
  readonly entry: KinListEntryView;
  readonly today: string;
  readonly busy: boolean;
  readonly onSave: (draft: KinPaymentDraft) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const left = props.entry.balance?.left ?? null;
  // It starts at what is still owed; a part payment is typed over it.
  const [draft, setDraft] = useState<KinPaymentDraft>(() =>
    left === null
      ? { amount: "", paidOn: props.today, note: "", tds: "" }
      : kinPaymentStart(left, props.today),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const ids = { amount: useId(), day: useId(), note: useId(), tds: useId() };
  if (left === null) return null;
  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        const checked = kinPaymentCheck(draft, left, props.entry.balance?.owed);
        if (!checked.ok) return setProblem(checked.problem);
        setProblem(null);
        void props.onSave(draft).then((saved) => {
          if (saved) props.onCancel();
        });
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.amount}>{KIN_LISTS.entry.payAmount}</Label>
          <Input
            id={ids.amount}
            inputMode="decimal"
            autoComplete="off"
            autoFocus
            value={draft.amount}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft({ ...draft, amount: event.target.value })}
          />
          <span className="text-xs text-muted-foreground">{KIN_INVOICE_PAGE.payNoteFull}</span>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.day}>{KIN_LISTS.entry.payDay}</Label>
          <Input
            id={ids.day}
            type="date"
            max={props.today}
            value={draft.paidOn}
            onChange={(event) => setDraft({ ...draft, paidOn: event.target.value })}
          />
        </div>
      </div>
      {props.entry.takesTds ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.tds}>{KIN_LISTS.entry.payTds}</Label>
          <Input
            id={ids.tds}
            inputMode="decimal"
            autoComplete="off"
            placeholder={KIN_INVOICE_PAGE.tdsNone}
            value={draft.tds}
            onChange={(event) => setDraft({ ...draft, tds: event.target.value })}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={ids.note}>{KIN_LISTS.entry.payNote}</Label>
        <Input
          id={ids.note}
          maxLength={500}
          autoComplete="off"
          placeholder={KIN_LISTS.entry.payNotePlaceholder}
          value={draft.note}
          onChange={(event) => setDraft({ ...draft, note: event.target.value })}
        />
      </div>
      {problem === null ? null : (
        <Alert variant="error">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          {KIN_WORK_COPY.cancel}
        </Button>
        <Button type="submit" size="sm" disabled={props.busy} aria-busy={props.busy}>
          {kinPaymentSaveLabel(draft, left)}
        </Button>
      </div>
    </form>
  );
}

type Choice = { readonly value: string; readonly label: string };
type Ref = { readonly recordId: string; readonly key: KinRecordKey; readonly name: string };

/** One of the list's own details with the control its type calls for, saved as it is changed. */
function FieldEdit(
  props: KinWorkTarget & {
    readonly field: KinListFieldView;
    readonly currency: string;
    readonly busy: boolean;
    readonly now: Date;
    readonly zone: string | null;
    readonly previewKey: string;
    readonly people: ReadonlyArray<Choice>;
    readonly clients: ReadonlyArray<Ref>;
    readonly projects: ReadonlyArray<Ref>;
    readonly onSet: (value: KinFieldValue | null) => Promise<boolean>;
    readonly onEdit: (value: KinFieldValue | null) => Promise<string | null>;
    readonly onOpenClient: (key: KinRecordKey) => void;
    readonly onOpenProject: (key: KinRecordKey) => void;
  },
) {
  const { field, busy } = props;
  const [picking, setPicking] = useState(false);
  const current = typeof field.value === "string" ? field.value : null;
  switch (field.type) {
    case "yesno":
      return (
        <KinEntryPick
          label={field.label}
          shown={field.text}
          current={current}
          disabled={busy}
          choices={KIN_YES_NO}
          onPick={(value) => void props.onSet(value)}
        />
      );
    case "text":
    case "number":
    case "money": {
      const edit = (
        <KinEntryText
          label={field.label}
          shown={field.text}
          draft={field.draft}
          numeric={field.type === "money" || field.type === "number"}
          {...(field.type === "money" ? { placeholder: KIN_LISTS.entry.amountPlaceholder } : {})}
          disabled={busy}
          onSave={async (text) => {
            const checked = kinFieldCheck(field, text, props.currency);
            return checked.ok ? props.onEdit(checked.value) : checked.problem;
          }}
        />
      );
      return field.type === "money" ? (
        <KinCountryFirstField environmentId={props.environmentId} label={field.label}>
          {edit}
        </KinCountryFirstField>
      ) : (
        edit
      );
    }
    case "date":
      return (
        <DayMenu
          label={field.label}
          text={field.text}
          day={current}
          now={props.now}
          zone={props.zone}
          disabled={busy}
          onPick={(day) => void props.onSet(day)}
        />
      );
    case "choice":
    case "person":
      return (
        <KinEntryPick
          label={field.label}
          shown={field.text}
          current={current}
          disabled={busy}
          choices={
            field.type === "person"
              ? kinPersonChoices(field.key, props.people)
              : field.choices.map((choice) => ({ value: choice, label: choice }))
          }
          onPick={(value) => void props.onSet(value)}
        />
      );
    case "link": {
      const { opens } = field;
      return (
        <div className="flex flex-wrap items-center gap-1">
          <KinEntryPick
            label={field.label}
            shown={field.text}
            current={current}
            disabled={busy}
            choices={(field.link === "projects" ? props.projects : props.clients).map((row) => ({
              value: row.recordId,
              label: row.name,
            }))}
            onPick={(value) => void props.onSet(value)}
          />
          {opens === null ? null : (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                opens.list === "projects"
                  ? props.onOpenProject(opens.key)
                  : props.onOpenClient(opens.key)
              }
            >
              Open
            </Button>
          )}
        </div>
      );
    }
    case "file": {
      const ids = field.files.map((file) => file.attachmentId);
      return (
        <>
          {field.files.length === 0 ? null : (
            <EntryFiles
              {...props}
              files={field.files}
              onRemove={(file) =>
                void props.onSet(
                  ids.length === 1 ? null : ids.filter((id) => id !== file.attachmentId),
                )
              }
            />
          )}
          {ids.length >= KIN_FIELD_FILES_MAX ? null : (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => setPicking(true)}>
              <PlusIcon />
              {KIN_LISTS.entry.addFile}
            </Button>
          )}
          {picking ? (
            <KinEntryFilePicker
              environmentId={props.environmentId}
              orgId={props.orgId}
              label={field.label}
              held={ids}
              onClose={() => setPicking(false)}
              onPick={(file) => {
                setPicking(false);
                void props.onSet([...ids, file.attachmentId]);
              }}
            />
          ) : null}
        </>
      );
    }
  }
}

/**
 * An entry of any list beside the page: every field by its type, its files, what repeats, and
 * for an entry that takes payments, what came in and what is left. The quick taps are here;
 * anything else is a message to an agent.
 */
export function KinListEntry(
  props: KinWorkTarget & {
    readonly item: KinRecordDetail;
    /** The same entry as a task reads it: its notes, links, history and privacy. */
    readonly view: KinWorkItemView;
    readonly directory: KinWorkDirectory;
    readonly now: Date;
    readonly links: React.ReactNode;
    /** Giving it to someone, where the host lets this reader; shown on a company's own list. */
    readonly give?: React.ReactNode;
    /** That its section is off, for an entry opened by its link; null while it is on. */
    readonly offLine?: string | null;
    readonly sinceLooked?: KinSinceLookedView | null;
    readonly onOpenClient: (key: KinRecordKey) => void;
    readonly onOpenProject: (key: KinRecordKey) => void;
    readonly onOpenDoc: (key: KinRecordKey) => void;
    readonly onOpenKey: (key: KinRecordKey) => void;
  },
) {
  const { item, view, environmentId } = props;
  const clientsOn = useKinSectionOn(environmentId, "clients");
  const named = useKinSectionNamed(environmentId);
  const shell = useKinShell(environmentId);
  // Clients off: an entry's client and project are names alone, with no link or picker.
  const billing = clientsOn;
  const opensClients = useKinOpensClients(environmentId) && billing;
  const [naming, setNaming] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const lists = useKinLists(props, { enabled: true, archived: true });
  const context = useKinListContext(props, props.directory);
  const def = kinListsOf(lists).find((one) => one.list === item.list) ?? null;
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
  const ownerLevel = useKinOwnerLevel(environmentId);
  const whoSees = kinEntryWhoSees(item, def, shell, ownerLevel);
  // A project's lead drafts its entries' words and figures (`can.edit`); state, files and the
  // rest are owner-level, which the host says by letting this reader set its client.
  const canChange = mayUpdate && view.can.party && !creditNoteLocked;
  const canDraft = mayUpdate && view.can.edit && !creditNoteLocked;
  // A company's own list: its status and who has it, as far as the host lets this reader.
  const ownList = def !== null && kinListCanBeSection({ ...def, archivedAt: null });
  const moves = canChange || (ownList && mayUpdate && view.can.states.length > 0);
  const give = ownList ? (props.give ?? null) : null;
  const canPay = useAtomValue(kinClient.workPaymentRecord.permissionAtom(environmentId));
  const [paying, setPaying] = useState(false);
  const [draftingCreditNote, setDraftingCreditNote] = useState(false);
  const [takingBack, setTakingBack] = useState<string | null>(null);
  // The amount box waits on this question's answer: the reason it wasn't saved, or null.
  const [askingAmount, setAskingAmount] = useState<{
    readonly question: NonNullable<ReturnType<typeof kinIssuedAmountQuestion>>;
    readonly save: () => Promise<string | null>;
    readonly done: (failed: string | null) => void;
  } | null>(null);
  // Make invoice and Make its PDF are a step of this sheet, never a dialog over it.
  const [making, setMaking] = useState<"invoice" | "pdf" | null>(null);
  const today = kinWorkDayOf(props.now);
  const previewKey = `kin-entry:${environmentId}:${item.key}`;
  const { busy } = changes;
  const pay = (draft: KinPaymentDraft) => {
    const checked =
      entry.balance === null
        ? null
        : kinPaymentCheck(draft, entry.balance.left, entry.balance.owed);
    if (checked === null || !checked.ok) return Promise.resolve(false);
    return changes.pay({
      amount: checked.amount,
      ...(checked.tds === undefined ? {} : { tds: checked.tds }),
      paidOn: draft.paidOn,
      ...(draft.note.trim() === "" ? {} : { note: draft.note.trim() }),
      clientRequestId: randomUUID(),
    });
  };
  const draftNote = kinInvoiceDraftNote(item, invoice, def);
  // A draft invoice takes no payment: it says what Issue does, under its amount. Any invoice is
  // paid only through Record payment, which covers a part and the whole.
  const finish = invoice !== null ? null : entry.finish;
  const recordsPayment =
    invoice !== null && draftNote === null && entry.finish?.pays != null && entry.balance !== null;
  const invoiceHead = invoice === null ? null : kinInvoiceHead(invoice, kinBilledName(item));
  const due = invoice === null ? null : kinInvoiceDue(item, invoice);
  const [historyOpen, setHistoryOpen] = useState(false);
  // The entry's amount, as the headline, or as a row where an invoice leads with what is due.
  const amountBlock = (headline: boolean) =>
    amountEdit !== null && canDraft ? (
      <KinCountryFirstField environmentId={environmentId} label={KIN_LISTS.entry.amount}>
        <div>
          <KinEntryText
            headline={headline}
            numeric
            label={KIN_LISTS.entry.amount}
            shown={entry.amount}
            draft={amountEdit.draft}
            placeholder={KIN_LISTS.entry.amountPlaceholder}
            disabled={busy}
            ask={changes.ask}
            onSave={async (text) => {
              const checked = kinAmountCheck(
                text,
                amountEdit.currency,
                amountEdit.received,
                amountEdit.belowZero,
              );
              if (!checked.ok) return checked.problem;
              const save = () => changes.edit(item.rev, { amount: checked.value }, text.trim());
              const question = kinIssuedAmountQuestion(item, checked.value, shell);
              if (question === null) return save();
              return new Promise<string | null>((done) =>
                setAskingAmount({ question, save, done }),
              );
            }}
          />
        </div>
      </KinCountryFirstField>
    ) : entry.amount === null ? null : (
      <p
        className={
          headline
            ? "text-2xl font-semibold tracking-tight text-foreground tabular-nums"
            : "text-sm text-foreground tabular-nums"
        }
      >
        {entry.amount}
      </p>
    );
  const stateItems = entry.states
    .filter((choice) => canChange || choice.current || view.can.states.includes(choice.state))
    .map((choice) => (
      <MenuItem
        key={choice.state}
        disabled={choice.current}
        onClick={() => void changes.update(item.rev, { state: choice.state })}
      >
        <KinWorkStateIcon state={choice.state} />
        {choice.label}
      </MenuItem>
    ));
  const history =
    invoice === null
      ? { shown: view.history, earlier: null, hide: null }
      : kinInvoiceHistoryFold(view.history, historyOpen);
  const { amountEdit } = entry;
  const held = Option.getOrNull(AsyncResult.value(useAtomValue(kinWorkChoicesAtom(props))));
  const clients = held?.clients ?? [];
  const projects = held?.projects ?? [];
  const { names } = props.directory;
  const people = [
    ...[...names.people].map(([id, name]) => ({ value: `person:${id}`, label: name })),
    ...[...names.agents]
      .filter(([id]) => names.retired?.has(id) !== true)
      .map(([id, name]) => ({ value: `agent:${id}`, label: name })),
  ];
  const open = (fact: KinListEntryView["facts"][number]) =>
    fact.opens === null || !billing || (fact.id !== "project" && !opensClients)
      ? null
      : fact.id === "project"
        ? () => props.onOpenProject(fact.opens!)
        : () => props.onOpenClient(fact.opens!);
  if (making !== null)
    return (
      <KinMakeDocumentStep
        {...props}
        itemKey={item.key}
        list={
          def?.list ??
          (creditNote !== null ? KIN_CREDIT_NOTES_LIST : making === "pdf" ? "quotes" : "invoices")
        }
        {...(making === "pdf" ? { title: KIN_INVOICES.makePdf } : {})}
        currency={item.amount?.currency ?? def?.currency ?? KIN_DEFAULT_HOME_CURRENCY}
        actions={money}
        party={item.party ?? null}
        backLabel={invoice?.heading ?? creditNote?.heading ?? item.title}
        onClose={() => setMaking(null)}
      />
    );
  const details = (
    <>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        {entry.dateLabel === null ? null : (
          <>
            <dt className="text-muted-foreground">{entry.dateLabel}</dt>
            <dd className="flex min-w-0 items-center text-foreground">
              {canChange ? (
                <DayMenu
                  label={entry.dateLabel}
                  text={entry.date}
                  day={entry.dateDay}
                  now={props.now}
                  zone={names.zone}
                  disabled={busy}
                  onPick={(day) =>
                    void changes.update(
                      item.rev,
                      day === null ? { dateAt: null } : { dateAt: day, dateAllDay: true },
                    )
                  }
                />
              ) : (
                (entry.date ?? KIN_LISTS.entry.noDate)
              )}
            </dd>
          </>
        )}
        {entry.dueLabel === null ? null : (
          <>
            <dt className="text-muted-foreground">{entry.dueLabel}</dt>
            <dd className="flex min-w-0 items-center text-foreground">
              {canChange && !entry.closed ? (
                <DayMenu
                  label={entry.dueLabel}
                  text={entry.due}
                  day={entry.dueDay}
                  now={props.now}
                  zone={names.zone}
                  disabled={busy}
                  onPick={(day) =>
                    void changes.update(
                      item.rev,
                      day === null ? { dueAt: null } : { dueAt: day, dueAllDay: true },
                    )
                  }
                />
              ) : (
                (entry.due ?? KIN_LISTS.entry.noDate)
              )}
            </dd>
          </>
        )}
        {entry.facts
          .map((said) => ({
            ...said,
            label: said.id === "party" ? named(said.label) : said.label,
          }))
          .map((fact) => {
            const { billTo } = entry;
            if (
              fact.id === "party" &&
              billTo !== null &&
              item.party === undefined &&
              (billTo.typed || naming || !clientsOn)
            )
              return (
                <BillToRows
                  key={fact.id}
                  billTo={billTo}
                  canName={canDraft && billTo.editable}
                  canUseClient={canChange && billTo.editable && clientsOn && billTo.typed}
                  useClientLabel={named(KIN_BILL_TO.useClient)}
                  opening={naming}
                  busy={busy}
                  clients={clients.map((row) => ({ value: row.key, label: row.name }))}
                  onSave={async (key, value) => {
                    const failed = await changes.edit(item.rev, {
                      fields: kinBillToFieldPatch(key, value),
                    });
                    if (failed === null) setNaming(false);
                    return failed;
                  }}
                  onCancelName={() => setNaming(false)}
                  onUseClient={(key) => void changes.update(item.rev, kinUseClientInstead(key))}
                />
              );
            const opens = open(fact);
            const picks =
              canChange &&
              fact.id !== "owner" &&
              !(creditNote !== null && fact.id === "party") &&
              (fact.id === "category" || billing);
            const offersName =
              fact.id === "party" &&
              billTo !== null &&
              item.party === undefined &&
              canDraft &&
              billTo.editable;
            if (!picks && fact.value === null) return null;
            return (
              <div key={fact.id} className="contents">
                <dt className="text-muted-foreground">{fact.label}</dt>
                <dd className="flex min-w-0 flex-wrap items-center gap-1 text-foreground">
                  {picks ? (
                    <KinEntryPick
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
                      onPick={(value) =>
                        void changes.update(
                          item.rev,
                          fact.id === "category"
                            ? { listCategory: value as never }
                            : fact.id === "project"
                              ? { project: value }
                              : { party: value },
                        )
                      }
                    />
                  ) : opens === null ? (
                    <span className="truncate">{fact.value}</span>
                  ) : null}
                  {opens === null ? null : (
                    <Button size="xs" variant="ghost" className="max-w-full" onClick={opens}>
                      <span className="truncate">{picks ? "Open" : fact.value}</span>
                    </Button>
                  )}
                  {offersName ? (
                    <Button size="xs" variant="ghost" onClick={() => setNaming(true)}>
                      {KIN_BILL_TO.byName}
                    </Button>
                  ) : null}
                </dd>
              </div>
            );
          })}
        {entry.repeat === null ? null : (
          <>
            <dt className="text-muted-foreground">{KIN_LISTS.entry.repeats}</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-2 text-foreground">
              <span className="inline-flex items-center gap-1.5">
                <RepeatIcon aria-hidden className="size-3.5 text-muted-foreground" />
                {entry.repeat}
              </span>
              {canChange ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void changes.update(item.rev, { repeat: null })}
                >
                  {KIN_LISTS.entry.stopRepeat}
                </Button>
              ) : null}
            </dd>
          </>
        )}
        {entry.fields
          .filter(
            (field) =>
              (invoice === null && creditNote === null) || field.key !== KIN_INVOICE_NUMBER_FIELD,
          )
          .map((field) => (
            <div key={field.key} className="contents">
              <dt className="flex items-center gap-1.5 self-start pt-0.5 text-muted-foreground">
                {field.label}
                {field.private ? <KinWorkPrivateMark /> : null}
              </dt>
              <dd className="flex min-w-0 flex-col items-start gap-1.5 text-foreground">
                <InvoiceFileDoc
                  doc={kinInvoiceFileDoc(field, invoice ?? creditNote)}
                  onOpenDoc={props.onOpenDoc}
                />
                {canDraft &&
                !field.retired &&
                (canChange || field.type !== "file") &&
                !(creditNote !== null && field.key === "invoice") &&
                !(item.list === "receipts" && field.key === KIN_INVOICE_NUMBER_FIELD) ? (
                  <FieldEdit
                    {...props}
                    field={field}
                    currency={amountEdit?.currency ?? def?.currency ?? KIN_DEFAULT_HOME_CURRENCY}
                    busy={busy}
                    zone={names.zone}
                    previewKey={previewKey}
                    people={people}
                    clients={clients}
                    projects={projects}
                    onSet={(value) => changes.update(item.rev, { fields: { [field.key]: value } })}
                    onEdit={(value) => changes.edit(item.rev, { fields: { [field.key]: value } })}
                  />
                ) : creditNote !== null &&
                  field.key === "invoice" &&
                  creditNote.invoiceKey !== null ? (
                  <div>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => props.onOpenKey(creditNote.invoiceKey!)}
                    >
                      {creditNote.invoiceName ?? field.text}
                    </Button>
                  </div>
                ) : field.files.length > 0 ? (
                  <EntryFiles {...props} files={field.files} previewKey={previewKey} />
                ) : field.opens !== null && (field.opens.list === "projects" || opensClients) ? (
                  <div>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        field.opens?.list === "projects"
                          ? props.onOpenProject(field.opens.key)
                          : field.opens === null
                            ? undefined
                            : props.onOpenClient(field.opens.key)
                      }
                    >
                      {field.text}
                    </Button>
                  </div>
                ) : (
                  <span
                    className={cn(
                      "whitespace-pre-wrap",
                      field.text === null && "text-muted-foreground",
                    )}
                  >
                    {field.text ?? "–"}
                  </span>
                )}
                {field.retired ? (
                  <span className="text-xs text-muted-foreground">
                    {KIN_LISTS.entry.retiredField}
                  </span>
                ) : null}
              </dd>
            </div>
          ))}
      </dl>
      {view.privacy.private && ownerLevel && !view.shared ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <KinWorkPrivateMark />
          {kinEntryPrivateLine(item.owner, props.directory.names)}
        </p>
      ) : null}
      {whoSees !== null ? (
        <p className="text-xs text-muted-foreground">{whoSees.line}</p>
      ) : view.can.share ? (
        <KinWorkShareRow
          environmentId={environmentId}
          orgId={props.orgId}
          itemKey={item.key}
          shared={view.shared}
          disabled={busy}
          copy={KIN_ENTRY_SHARE}
        />
      ) : null}
    </>
  );
  return (
    <>
      <SheetHeader>
        <div className="flex flex-col gap-1 pe-8">
          <SheetDescription>{invoiceHead?.quiet ?? entry.heading}</SheetDescription>
          <SheetTitle>{invoiceHead?.title ?? creditNote?.heading ?? item.title}</SheetTitle>
          <KinAsideNote {...props} record={item.key} names={props.directory.names} />
          <KinWatchLine environmentId={environmentId} orgId={props.orgId} recordKey={item.key} />
          <KinSinceLookedLine
            view={props.sinceLooked ?? null}
            onOpen={() => scrollIntoViewRespectingMotion(historyRef.current)}
          />
          {props.offLine == null ? null : (
            <p role="note" className="text-pretty text-sm text-muted-foreground">
              {props.offLine}
            </p>
          )}
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        <div className="flex flex-col gap-3">
          {due === null ? (
            amountBlock(true)
          ) : (
            <div className="flex flex-col gap-0.5">
              <p className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                {due.figure}{" "}
                <span className="text-sm font-normal text-muted-foreground">
                  {KIN_INVOICE_PAGE.due}
                </span>
              </p>
              {entry.due === null ? null : (
                <p
                  className={cn(
                    "text-sm",
                    entry.late ? "text-destructive-foreground" : "text-muted-foreground",
                  )}
                >
                  {KIN_INVOICE_PAGE.dueLine(entry.due, entry.late)}
                </p>
              )}
              {due.line === null ? null : (
                <p className="text-sm text-muted-foreground tabular-nums">{due.line}</p>
              )}
            </div>
          )}
          {draftNote === null || invoice === null ? null : (
            <p className="text-sm text-muted-foreground">
              {KIN_INVOICE_PAGE.issueLine(invoice.prefix)}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <KinWorkStateIcon state={entry.state} />
            <span>{quote?.stateLabel ?? creditNote?.stateLabel ?? entry.stateLabel}</span>
            {invoice?.void === true ? (
              entry.stateLabel === KIN_INVOICES.void ? null : (
                <Badge size="sm" variant="secondary">
                  {KIN_INVOICES.void}
                </Badge>
              )
            ) : entry.late && quote === null && creditNote === null && due === null ? (
              <Badge size="sm" variant="error">
                {KIN_LISTS.late}
              </Badge>
            ) : null}
            {busy ? (
              <span role="status" className="text-xs text-muted-foreground">
                {KIN_WORK_COPY.saving}
              </span>
            ) : null}
          </div>
          {said === undefined ? null : (
            <p className="text-sm text-destructive-foreground">{said.join(" ")}</p>
          )}
          {invoice !== null ? (
            <>
              <KinInvoiceCurrency {...props} item={item} rates={rates} settled={invoice.settled} />
              {due === null ? <KinInvoiceFigures invoice={invoice} /> : null}
              <KinInvoiceSent invoice={invoice} />
              <KinInvoiceCreditOffer
                {...props}
                itemKey={item.key}
                invoice={invoice}
                actions={money}
                busy={busy}
              />
            </>
          ) : entry.balance === null ? null : (
            <dl className="grid grid-cols-2 gap-x-6 text-sm">
              <div className="flex flex-col">
                <dt className="text-xs text-muted-foreground">{KIN_LISTS.entry.left}</dt>
                <dd className="text-foreground tabular-nums">
                  {entry.balance.settled ? KIN_LISTS.entry.paidInFull : entry.balance.leftText}
                </dd>
              </div>
              <div className="flex flex-col">
                <dt className="text-xs text-muted-foreground">{entry.balance.receivedLabel}</dt>
                <dd className="text-foreground tabular-nums">{entry.balance.receivedText}</dd>
              </div>
            </dl>
          )}
          {invoice !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              {!recordsPayment || !canPay || paying || !canChange ? null : (
                <Button size="sm" disabled={busy} onClick={() => setPaying(true)}>
                  {KIN_INVOICE_PAGE.recordPayment}
                </Button>
              )}
              <KinInvoiceActions
                {...props}
                itemKey={item.key}
                invoice={invoice}
                def={def}
                actions={money}
                busy={busy}
                party={item.party ?? null}
                onMake={() => setMaking("invoice")}
                onCreditNote={() => setDraftingCreditNote(true)}
                status={
                  !moves ? null : (
                    <MenuSub>
                      <MenuSubTrigger>{KIN_LISTS.entry.status}</MenuSubTrigger>
                      <MenuSubPopup>{stateItems}</MenuSubPopup>
                    </MenuSub>
                  )
                }
              />
              {give}
            </div>
          ) : quote !== null ? (
            <KinQuoteActions
              {...props}
              item={item}
              quote={quote}
              def={def}
              actions={money}
              busy={busy}
              canChange={canChange}
              onState={(state) => void changes.update(item.rev, { state })}
              onMakePdf={() => setMaking("pdf")}
            />
          ) : creditNote !== null ? (
            <KinCreditNoteActions
              {...props}
              item={item}
              note={creditNote}
              actions={money}
              busy={busy}
              onMakePdf={() => setMaking("pdf")}
            />
          ) : !moves && give === null ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {finish === null || !canChange ? null : (
                <Button
                  size="sm"
                  disabled={busy || (finish.pays !== null && !canPay)}
                  onClick={() =>
                    void (finish.pays === null
                      ? changes.update(item.rev, { state: "done" })
                      : changes.pay({
                          amount: finish.pays,
                          paidOn: today,
                          clientRequestId: randomUUID(),
                        }))
                  }
                >
                  <CheckIcon />
                  {finish.label}
                </Button>
              )}
              {finish?.pays == null || !canPay || paying || !canChange ? null : (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setPaying(true)}>
                  {KIN_LISTS.entry.recordPayment}
                </Button>
              )}
              {!moves ? null : (
                <Menu>
                  <MenuTrigger render={<Button size="sm" variant="outline" disabled={busy} />}>
                    {KIN_LISTS.entry.status}
                    <ChevronDownIcon />
                  </MenuTrigger>
                  <MenuPopup align="start">{stateItems}</MenuPopup>
                </Menu>
              )}
              {give}
            </div>
          )}
          {canChange && kinSuggestion(item) ? (
            <KinSuggestionKeep {...props} item={item} def={def} />
          ) : null}
          <KinMoneyActionNotice actions={money} onOpenDoc={props.onOpenDoc} />
          {paying ? (
            <PaymentForm
              entry={entry}
              today={today}
              busy={busy}
              onSave={pay}
              onCancel={() => setPaying(false)}
            />
          ) : null}
          {draftingCreditNote && invoice?.creditNoteMax != null ? (
            <KinCreditNoteDraftForm
              owed={invoice.creditNoteMax}
              busy={busy || money.busy}
              onSave={async (input) => {
                const made = await money.draftCreditNote(item.key, input);
                if (made === null) return false;
                setDraftingCreditNote(false);
                props.onOpenKey(made.key);
                return true;
              }}
              onCancel={() => setDraftingCreditNote(false)}
            />
          ) : null}
          {changes.problem === null ? null : (
            <Alert variant="error">
              <AlertDescription>{changes.problem}</AlertDescription>
            </Alert>
          )}
          {invoice === null ? details : null}
        </div>
        {invoice === null ? null : (
          <Section
            title={KIN_INVOICE_PAGE.details}
            fold={{ summary: KIN_INVOICE_PAGE.detailsLine }}
          >
            <div className="flex flex-col gap-4 px-2">
              {due === null ? null : (
                <>
                  {amountBlock(false)}
                  <KinInvoiceFigures invoice={invoice} />
                </>
              )}
              {details}
              {entry.otherFiles.length === 0 ? null : (
                <EntryFiles {...props} files={entry.otherFiles} previewKey={previewKey} />
              )}
              <KinInvoiceDocuments invoice={invoice} onOpenDoc={props.onOpenDoc} />
            </div>
          </Section>
        )}
        {invoice !== null || entry.otherFiles.length === 0 ? null : (
          <Section title={KIN_LISTS.entry.files}>
            <EntryFiles {...props} files={entry.otherFiles} previewKey={previewKey} />
          </Section>
        )}
        {invoice !== null ? (
          <>
            <KinInvoicePayments
              {...props}
              itemKey={item.key}
              invoice={invoice}
              actions={money}
              canPay={canPay}
              busy={busy}
              onTakeBack={setTakingBack}
              onOpenKey={props.onOpenKey}
            />
          </>
        ) : entry.balance === null ? null : (
          <Section title={KIN_LISTS.entry.payments}>
            {entry.payments.length === 0 ? (
              <p className="text-sm text-muted-foreground">{KIN_LISTS.entry.noPayments}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {entry.payments.map((payment) => (
                  <li key={payment.paymentId} className="flex items-start gap-3 text-sm">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span
                        className={cn(
                          "tabular-nums",
                          payment.voided ? "text-muted-foreground line-through" : "text-foreground",
                        )}
                      >
                        {payment.amount}
                      </span>
                      <span className="text-xs break-words text-muted-foreground">
                        {[
                          payment.when,
                          payment.note,
                          payment.source,
                          payment.voided ? KIN_LISTS.entry.takenBack : null,
                        ]
                          .filter((part) => part !== null)
                          .join(" · ")}
                      </span>
                    </span>
                    {payment.voided || !canPay ? null : (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`${KIN_LISTS.entry.takeBack}: ${payment.amount}`}
                        onClick={() => setTakingBack(payment.paymentId)}
                      >
                        {KIN_LISTS.entry.takeBack}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}
        {view.notes === null && !kinHasNotesHistory(item) ? null : (
          <Section title={KIN_LISTS.entry.notes}>
            {view.notes === null ? null : (
              <p className="whitespace-pre-wrap text-sm text-foreground">{view.notes}</p>
            )}
            <KinNotesVersions
              item={item}
              names={names}
              now={props.now}
              busy={changes.busy}
              onRestore={canChange ? (notes) => void changes.edit(item.rev, { notes }) : null}
            />
          </Section>
        )}
        {props.links}
        <div ref={historyRef}>
          <Section title={KIN_LISTS.entry.history}>
            <ol className="flex flex-col gap-1.5">
              {history.shown.map((line) => (
                <li key={line.key} className="flex gap-3 text-sm">
                  <span className="w-14 shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
                    {line.when}
                  </span>
                  <span className="min-w-0 flex-1 text-foreground">{line.text}</span>
                </li>
              ))}
            </ol>
            {history.earlier === null && history.hide === null ? null : (
              <div>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen(!historyOpen)}
                >
                  {history.earlier ?? history.hide}
                </Button>
              </div>
            )}
            {view.historyNote === null || history.earlier !== null ? null : (
              <p className="text-xs text-muted-foreground">{view.historyNote}</p>
            )}
          </Section>
        </div>
        {agent === null ? null : (
          <div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                agent.ask(
                  kinAskRecordDraft({
                    key: item.key,
                    title: item.title,
                    number: item.fields?.number,
                  }),
                )
              }
            >
              <MessageSquareIcon />
              {KIN_LISTS.entry.askChange}
            </Button>
          </div>
        )}
      </div>
      <ExpandedImageDialogHost threadKey={previewKey} />
      <AlertDialog
        open={askingAmount !== null}
        onOpenChange={(next) => {
          if (next || askingAmount === null) return;
          setAskingAmount(null);
          askingAmount.done(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{askingAmount?.question.title}</AlertDialogTitle>
            <AlertDialogDescription>{askingAmount?.question.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {KIN_WORK_COPY.cancel}
            </AlertDialogClose>
            <Button
              onClick={() => {
                const asked = askingAmount;
                setAskingAmount(null);
                if (asked !== null) void asked.save().then(asked.done);
              }}
            >
              {askingAmount?.question.confirm}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={takingBack !== null}
        onOpenChange={(next) => {
          if (!next) setTakingBack(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{KIN_LISTS.entry.takeBackTitle}</AlertDialogTitle>
            <AlertDialogDescription>{KIN_LISTS.entry.takeBackDetail}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {KIN_WORK_COPY.cancel}
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                const paymentId = takingBack;
                setTakingBack(null);
                if (paymentId !== null) void changes.takeBack(paymentId);
              }}
            >
              {KIN_LISTS.entry.takeBack}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

/**
 * Who an invoice or quote with no client bills: its typed name and the details this reader was
 * sent, edited in place on a draft. Clearing the name clears the details, as the host does.
 */
function BillToRows(props: {
  readonly billTo: NonNullable<KinListEntryView["billTo"]>;
  readonly canName: boolean;
  readonly canUseClient: boolean;
  /** "Use a client instead", in the company's word for Clients. */
  readonly useClientLabel: string;
  /** The person just chose to bill by name: the name opens as a box. */
  readonly opening: boolean;
  readonly busy: boolean;
  readonly clients: ReadonlyArray<{ readonly value: KinRecordKey; readonly label: string }>;
  readonly onSave: (key: string, value: string) => Promise<string | null>;
  readonly onCancelName: () => void;
  readonly onUseClient: (key: KinRecordKey) => void;
}) {
  const { name, details } = props.billTo;
  const rows = [name, ...(props.billTo.typed ? details : [])];
  return (
    <>
      {rows.map((field) => {
        if (!props.canName && field.text === null) return null;
        const isName = field === name;
        return (
          <div key={field.key} className="contents">
            <dt className="flex items-center gap-1.5 self-start pt-0.5 text-muted-foreground">
              {isName ? KIN_BILL_TO.label : field.label}
              {field.private ? <KinWorkPrivateMark /> : null}
            </dt>
            <dd className="flex min-w-0 flex-col items-start gap-1.5 text-foreground">
              {props.canName ? (
                <KinEntryText
                  label={isName ? KIN_BILL_TO.label : field.label}
                  shown={field.text}
                  draft={field.draft}
                  disabled={props.busy}
                  {...(isName && props.opening && field.text === null
                    ? { open: true, onCancel: props.onCancelName }
                    : {})}
                  onSave={(text) => props.onSave(field.key, text)}
                />
              ) : (
                <span className="whitespace-pre-wrap">{field.text}</span>
              )}
              {isName && props.canUseClient && props.clients.length > 0 ? (
                <Menu>
                  <MenuTrigger render={<Button size="xs" variant="ghost" disabled={props.busy} />}>
                    {props.useClientLabel}
                    <ChevronDownIcon />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {props.clients.map((client) => (
                      <MenuItem key={client.value} onClick={() => props.onUseClient(client.value)}>
                        {client.label}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
            </dd>
          </div>
        );
      })}
    </>
  );
}

/** The PDF Kin made for an invoice, shown in its empty file slot and opened on its doc's page. */
function InvoiceFileDoc(props: {
  readonly doc: { readonly key: KinRecordKey; readonly title: string } | null;
  readonly onOpenDoc: (key: KinRecordKey) => void;
}) {
  const { doc } = props;
  if (doc === null) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      className="max-w-full"
      title={`${doc.title} · ${doc.key}`}
      onClick={() => props.onOpenDoc(doc.key)}
    >
      <FileTextIcon />
      <span className="truncate">
        {doc.title} · {doc.key}
      </span>
    </Button>
  );
}
