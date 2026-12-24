import { RelativeTime } from "~/components/RelativeTime";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type {
  CompanyChannelAccount,
  CompanyDraft,
  CompanyOutbox,
} from "@t3tools/contracts/companyChannels";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { ExternalLinkIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/t4/messages";

import { ensureLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";
import { companyChannelEnvironment } from "~/state/companyChannels";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { CompanyChannelIcon } from "./CompanyChannelIcon";
import {
  CHANNEL_NAMES,
  channelFailure,
  firstLine,
  parseAddressList,
  postLength,
} from "./companyChannels.logic";
import { COMPANY_DIR } from "./companyHub.logic";

interface OutboxTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

const STATUS_BADGES: Record<
  CompanyDraft["status"],
  { readonly variant: "secondary" | "success" | "error"; readonly label: string | Msg }
> = {
  draft: { variant: "secondary", label: msg({ context: "outbox status" })`Draft` },
  sent: { variant: "success", label: msg({ context: "outbox status" })`Sent` },
  failed: { variant: "error", label: msg({ context: "outbox status" })`Failed` },
};

export function CompanyOutboxSection(
  props: OutboxTarget & {
    readonly outbox: CompanyOutbox | null;
    readonly error: string | null;
    readonly accounts: ReadonlyArray<CompanyChannelAccount>;
    readonly editing: CompanyDraft | null;
    readonly onEdit: (draft: CompanyDraft | null) => void;
  },
) {
  const canWrite = useAtomValue(
    companyChannelEnvironment.saveDraft.permissionAtom(props.environmentId),
  );
  const saveDraft = useAtomCommand(companyChannelEnvironment.saveDraft, {
    label: "create draft",
  });
  const accountOf = (draft: CompanyDraft) =>
    props.accounts.find((account) => account.id === draft.account);
  const messages = useMessages();

  const newDraft = async (account: CompanyChannelAccount) => {
    const saved = await saveDraft({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        draft: { channel: account.kind, accountId: account.id, text: "" },
      },
    });
    if (saved._tag === "Success") props.onEdit(saved.value);
  };

  const drafts = props.outbox?.drafts ?? [];
  const malformed = props.outbox?.malformed ?? [];

  return (
    <section aria-labelledby="company-hub-outbox" className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h2 id="company-hub-outbox" className="text-sm font-medium text-muted-foreground">
          <T>Outbox</T>
        </h2>
        {props.accounts.length > 0 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="xs" variant="outline" className="ml-auto" disabled={!canWrite} />
              }
            >
              <PlusIcon aria-hidden />
              <T>New draft</T>
            </MenuTrigger>
            <MenuPopup align="end">
              {props.accounts.map((account) => (
                <MenuItem key={account.id} onClick={() => void newDraft(account)}>
                  <CompanyChannelIcon kind={account.kind} />
                  {account.label}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      {props.error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {props.error}
        </p>
      ) : props.outbox === null ? null : drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No drafts.</T>{" "}
          <T>Agents add them here with t3_company_draft, and nothing goes out until you send it.</T>
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border/60 rounded-xl border border-border/60 bg-card">
          {drafts.map((draft) => {
            const status = STATUS_BADGES[draft.status];
            const preview =
              draft.channel === "email"
                ? draft.subject || firstLine(draft.body)
                : firstLine(draft.body);
            return (
              <li key={draft.id}>
                <button
                  type="button"
                  onClick={() => props.onEdit(draft)}
                  className="grid w-full cursor-pointer grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 px-3 py-2 text-left outline-none first:rounded-t-xl last:rounded-b-xl hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <CompanyChannelIcon kind={draft.channel} className="size-4" />
                  <span
                    className={cn(
                      "truncate text-sm",
                      preview.length === 0 && "text-muted-foreground",
                    )}
                  >
                    {preview || <T>Empty draft</T>}
                  </span>
                  <Badge variant={status.variant}>{messages(status.label)}</Badge>
                  <span className="col-start-2 col-end-4 truncate text-xs text-muted-foreground">
                    {accountOf(draft)?.label ?? draft.account} · {draft.createdBy} ·{" "}
                    <RelativeTime timestamp={DateTime.formatIso(draft.sentAt ?? draft.createdAt)} />
                    {draft.status === "failed" && draft.error ? ` · ${draft.error}` : ""}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {malformed.length > 0 ? (
        <Alert variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>
            <span>
              <T>These outbox files could not be read as drafts:</T>
            </span>
            <ul className="grid gap-0.5">
              {malformed.map((file) => (
                <li key={file.path}>
                  <code className="font-mono text-xs">{file.path}</code> {file.message}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      {props.editing !== null ? (
        <DraftDialog
          key={props.editing.id}
          environmentId={props.environmentId}
          projectId={props.projectId}
          draft={props.editing}
          account={accountOf(props.editing)}
          canWrite={canWrite}
          onClose={() => props.onEdit(null)}
        />
      ) : null}
    </section>
  );
}

/** Review, edit and send one draft from outside the hub, such as a thread's Work card. */
export function CompanyDraftDialog(
  props: OutboxTarget & { readonly draft: CompanyDraft; readonly onClose: () => void },
) {
  const canWrite = useAtomValue(
    companyChannelEnvironment.saveDraft.permissionAtom(props.environmentId),
  );
  const accounts = AsyncResult.getOrElse(
    useAtomValue(
      companyChannelEnvironment.accounts({
        environmentId: props.environmentId,
        input: { projectId: props.projectId },
      }),
    ),
    () => null,
  )?.accounts;
  return (
    <DraftDialog
      {...props}
      account={accounts?.find((account) => account.id === props.draft.account)}
      canWrite={canWrite}
    />
  );
}

interface DraftFields {
  readonly to: string;
  readonly cc: string;
  readonly subject: string;
  readonly body: string;
}

const fieldsOf = (draft: CompanyDraft): DraftFields => ({
  to: (draft.to ?? []).join(", "),
  cc: (draft.cc ?? []).join(", "),
  subject: draft.subject ?? "",
  body: draft.body,
});

function DraftDialog(
  props: OutboxTarget & {
    readonly draft: CompanyDraft;
    readonly account: CompanyChannelAccount | undefined;
    readonly canWrite: boolean;
    readonly onClose: () => void;
  },
) {
  const canSend = useAtomValue(companyChannelEnvironment.send.permissionAtom(props.environmentId));
  const saveDraft = useAtomCommand(companyChannelEnvironment.saveDraft, { reportFailure: false });
  const sendDraft = useAtomCommand(companyChannelEnvironment.send, { reportFailure: false });
  const discardDraft = useAtomCommand(companyChannelEnvironment.discardDraft, {
    label: "discard draft",
  });
  const [draft, setDraft] = useState(props.draft);
  const [fields, setFields] = useState(() => fieldsOf(props.draft));
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [busy, setBusy] = useState<"save" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isEmail = draft.channel === "email";
  const sent = draft.status === "sent";
  const editable = !sent && props.canWrite;
  const saved = fieldsOf(draft);
  const dirty =
    fields.body !== saved.body ||
    (isEmail &&
      (fields.to !== saved.to || fields.cc !== saved.cc || fields.subject !== saved.subject));
  const count = postLength(draft.channel, fields.body);
  const tooLong = count !== null && count.length > count.limit;
  const recipients = parseAddressList(fields.to);
  const gt = useGT();
  const messages = useMessages();
  const channelName = messages(CHANNEL_NAMES[draft.channel]);
  const sendBlocker =
    fields.body.trim().length === 0
      ? gt`Write something first.`
      : tooLong && count !== null
        ? gt`${{ channel: channelName }} allows ${{ limit: count.limit }} characters.`
        : isEmail && recipients.length === 0
          ? gt`Add a recipient.`
          : props.account === undefined
            ? gt`Its account is no longer connected.`
            : null;
  const accountName = props.account
    ? `${props.account.label} (${props.account.address})`
    : draft.account;
  const sentAtLabel = draft.sentAt
    ? formatRelativeTimeLabel(DateTime.formatIso(draft.sentAt), m)
    : null;

  const persist = async () => {
    const result = await saveDraft({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        draftId: draft.id,
        draft: {
          channel: draft.channel,
          accountId: draft.account,
          text: fields.body,
          ...(isEmail
            ? {
                to: recipients,
                cc: parseAddressList(fields.cc),
                subject: fields.subject,
              }
            : {}),
        },
      },
    });
    if (result._tag === "Success") {
      setDraft(result.value);
      setFields(fieldsOf(result.value));
      return true;
    }
    setError(channelFailure(result.cause).message);
    return false;
  };

  const save = async () => {
    setBusy("save");
    setError(null);
    await persist();
    setBusy(null);
  };

  const send = async () => {
    setBusy("send");
    setError(null);
    if (dirty && !(await persist())) {
      setBusy(null);
      setStep("edit");
      return;
    }
    const result = await sendDraft({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, draftId: draft.id },
    });
    setBusy(null);
    setStep("edit");
    if (result._tag !== "Success") {
      setError(channelFailure(result.cause).message);
      return;
    }
    setDraft(result.value);
    if (result.value.status === "sent") {
      toastManager.add({
        type: "success",
        title: isEmail ? m(msg("Email sent")) : m(msg("Post published")),
      });
    } else {
      setError(
        result.value.error ?? (isEmail ? m(msg("Send failed.")) : m(msg("Publish failed."))),
      );
    }
  };

  const discard = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      `${m(msg("Discard this draft?"))}\n${m(msg`Its file in ${{ path: `${COMPANY_DIR}/outbox` }} is deleted.`)}`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await discardDraft({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, draftId: draft.id },
    });
    if (result._tag === "Success") props.onClose();
  };

  const update = (patch: Partial<DraftFields>) =>
    setFields((current) => ({ ...current, ...patch }));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy !== "send") props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {step === "confirm"
              ? isEmail
                ? gt`Send this email?`
                : gt`Publish this post?`
              : sent
                ? isEmail
                  ? gt`Sent email`
                  : gt`Published post`
                : gt`${{ channel: channelName }} draft`}
          </DialogTitle>
          <DialogDescription>
            {step === "confirm"
              ? sentAtLabel !== null
                ? gt`This goes out From ${{ account: accountName }} · ${{ author: draft.createdBy }} · sent ${{ time: sentAtLabel }}`
                : gt`This goes out From ${{ account: accountName }} · ${{ author: draft.createdBy }}`
              : sentAtLabel !== null
                ? gt({
                    context: "draft source",
                  })`From ${{ account: accountName }} · ${{ author: draft.createdBy }} · sent ${{ time: sentAtLabel }}`
                : gt({
                    context: "draft source",
                  })`From ${{ account: accountName }} · ${{ author: draft.createdBy }}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {step === "confirm" ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
              {isEmail ? (
                <>
                  <dt className="text-muted-foreground">
                    {gt({ context: "email header, preposition" })`To`}
                  </dt>
                  <dd className="wrap-anywhere">{recipients.join(", ")}</dd>
                  {parseAddressList(fields.cc).length > 0 ? (
                    <>
                      <dt className="text-muted-foreground">{gt({
                        context: "email header",
                      })`Cc`}</dt>
                      <dd className="wrap-anywhere">{parseAddressList(fields.cc).join(", ")}</dd>
                    </>
                  ) : null}
                  <dt className="text-muted-foreground">
                    {gt({ context: "email header" })`Subject`}
                  </dt>
                  <dd className="wrap-anywhere">{fields.subject || gt`(no subject)`}</dd>
                </>
              ) : null}
              <dd className="col-span-2 mt-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 whitespace-pre-wrap wrap-anywhere">
                {fields.body.trim()}
              </dd>
            </dl>
          ) : (
            <div className="grid gap-4">
              {sent && draft.url ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="justify-self-start"
                  render={<a href={draft.url} target="_blank" rel="noreferrer noopener" />}
                >
                  <T>
                    View on <Var>{channelName}</Var>
                  </T>
                  <ExternalLinkIcon aria-hidden />
                </Button>
              ) : null}
              {isEmail ? (
                <>
                  <DraftInput
                    id="draft-to"
                    label={gt({ context: "email header, preposition" })`To`}
                    value={fields.to}
                    disabled={!editable}
                    onChange={(to) => update({ to })}
                  />
                  <DraftInput
                    id="draft-cc"
                    label={gt({ context: "email header" })`Cc`}
                    value={fields.cc}
                    disabled={!editable}
                    onChange={(cc) => update({ cc })}
                  />
                  <DraftInput
                    id="draft-subject"
                    label={gt({ context: "email header" })`Subject`}
                    value={fields.subject}
                    disabled={!editable}
                    onChange={(subject) => update({ subject })}
                  />
                </>
              ) : null}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="draft-body">{isEmail ? <T>Message</T> : <T>Post</T>}</Label>
                  {count !== null ? (
                    <span
                      className={cn(
                        "text-xs tabular-nums",
                        tooLong ? "text-destructive" : "text-muted-foreground",
                      )}
                    >
                      {count.length} / {count.limit}
                    </span>
                  ) : null}
                </div>
                <Textarea
                  id="draft-body"
                  size="lg"
                  value={fields.body}
                  disabled={!editable}
                  aria-invalid={tooLong || undefined}
                  autoFocus={editable && fields.body.length === 0}
                  onChange={(event) => update({ body: event.target.value })}
                />
              </div>
            </div>
          )}
          {error !== null ? (
            <Alert variant="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {step === "confirm" ? (
            <>
              <Button variant="outline" disabled={busy !== null} onClick={() => setStep("edit")}>
                <T>Back</T>
              </Button>
              <Button disabled={busy !== null} onClick={() => void send()}>
                {busy === "send" ? <Spinner /> : null}
                {isEmail ? <T>Send now</T> : <T>Publish now</T>}
              </Button>
            </>
          ) : sent ? (
            <Button variant="outline" onClick={props.onClose}>
              <T context="verb">Close</T>
            </Button>
          ) : (
            <>
              <Button
                variant="ghost-destructive"
                className="sm:mr-auto"
                disabled={!props.canWrite || busy !== null}
                onClick={() => void discard()}
              >
                <T context="verb">Discard</T>
              </Button>
              <Button
                variant="outline"
                disabled={!editable || !dirty || busy !== null}
                onClick={() => void save()}
              >
                {busy === "save" ? <Spinner /> : null}
                <T context="verb">Save</T>
              </Button>
              <Button
                disabled={!canSend || !editable || sendBlocker !== null || busy !== null}
                title={sendBlocker ?? undefined}
                onClick={() => {
                  setError(null);
                  setStep("confirm");
                }}
              >
                {isEmail ? <T>Send…</T> : <T>Publish…</T>}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DraftInput(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input
        id={props.id}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>
  );
}
