import {
  LAN_GROUP_ATTACHMENT_MAX_BYTES,
  LAN_GROUP_MESSAGE_ATTACHMENTS_MAX,
  LAN_GROUP_MESSAGE_MAX_LENGTH,
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupMessageId,
} from "@t3tools/contracts";
import {
  ArrowUpIcon,
  AtSignIcon,
  BotIcon,
  PaperclipIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { ComposerControl, ComposerControlIcon } from "../../components/chat/ComposerControl";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { newLanGroupRequestId } from "../client/LanGroupClient";
import { sendLanGroupCommand } from "../client/hooks";
import { readComposerDraft, writeComposerDraft } from "./composerDraft";
import { errorText } from "./feedback";
import { type ComposerFile, LanGroupComposerFiles } from "./LanGroupComposerFiles";
import { inertRanges } from "./LanGroupMarkdown";
import { isUnreachableError, LanGroupUnreachableHelp } from "./LanGroupUnreachableHelp";
import { LanGroupWorkPlanPreview, type WorkPlanPreview } from "./LanGroupWorkPlanPreview";
import {
  activeMentionQuery,
  carryPickedMentions,
  filterMentionCandidates,
  insertMention,
  livePickedMentions,
  mentionSpansToSend,
  mentionsToSend,
  type MentionCandidate,
  type PickedMention,
} from "./mentions";
import { proposeWorkPlan, workPlanSteps } from "./workPlan";

interface Draft {
  readonly text: string;
  readonly picked: ReadonlyArray<PickedMention>;
}

const MAX_MIB = LAN_GROUP_ATTACHMENT_MAX_BYTES / (1024 * 1024);

/** The file's bytes as base64, as `attachment.upload` carries them. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.readAsDataURL(file);
  });
}

const hasFiles = (types: ReadonlyArray<string>) => types.includes("Files");

/**
 * The group's message box: Enter sends, Shift+Enter adds a line. Typing @ (or the @ button)
 * lists people and AIs to mention; a picked mention counts while its text stays as inserted.
 * Files come from the paperclip, a paste or a drop. What is typed, picked and uploaded stays on
 * this machine per group until it is sent.
 */
export function LanGroupComposer({
  groupId,
  candidates,
  replyTo,
  onCancelReply,
  onSent,
}: {
  readonly groupId: LanGroupId;
  /** Who can be mentioned from here: everyone but me. */
  readonly candidates: ReadonlyArray<MentionCandidate>;
  readonly replyTo: { readonly id: LanGroupMessageId; readonly label: string } | null;
  readonly onCancelReply: () => void;
  /** The message went out, answering `replyTo` as it was when sent. */
  readonly onSent: (repliedTo: LanGroupMessageId | null) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [saved] = useState(() => readComposerDraft(groupId));
  const [draft, setDraft] = useState<Draft>({ text: saved.text, picked: saved.picked });
  const [files, setFiles] = useState<ReadonlyArray<ComposerFile>>(() =>
    saved.attachments.map((attachment) => ({
      key: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      status: "uploaded",
      file: null,
      requestId: "",
      localUrl: null,
      attachment,
      error: null,
    })),
  );
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ readonly text: string; readonly unreachable: boolean }>();
  const [plan, setPlan] = useState<WorkPlanPreview | null>(null);
  const [dragging, setDragging] = useState(false);

  const text = draft.text;
  const query = activeMentionQuery(text, caret);
  const options =
    query === null || query.start === dismissedAt
      ? []
      : filterMentionCandidates(candidates, query.query);
  const picking = options.length > 0;
  const activeIndex = Math.min(active, options.length - 1);
  const replyId = replyTo?.id ?? null;
  const uploaded = files.flatMap((entry) => (entry.attachment === null ? [] : [entry.attachment]));
  const waiting = files.some((entry) => entry.status !== "uploaded");
  const canSend = !sending && !waiting && (text.trim() !== "" || uploaded.length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the unsent text, @s and uploaded files on this machine, so leaving the group and coming back finds them
  useEffect(() => {
    writeComposerDraft(groupId, {
      text: draft.text,
      picked: draft.picked,
      attachments: files.flatMap((entry) => (entry.attachment === null ? [] : [entry.attachment])),
    });
  }, [groupId, draft, files]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves keyboard focus to the message box when a reply is chosen
  useEffect(() => {
    if (replyId !== null) textareaRef.current?.focus();
  }, [replyId]);

  const replaceText = (
    next: { readonly text: string; readonly caret: number },
    added?: PickedMention,
  ) => {
    const picked = carryPickedMentions(draft.picked, text, next.text);
    flushSync(() => {
      setDraft({ text: next.text, picked: added ? [...picked, added] : picked });
      setCaret(next.caret);
      setActive(0);
    });
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(next.caret, next.caret);
  };

  const pick = (candidate: MentionCandidate) => {
    if (query === null) return;
    const inserted = insertMention(text, { start: query.start, end: caret }, candidate);
    replaceText(inserted, inserted.picked);
  };

  const startMention = () => {
    const at = textareaRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, at);
    const prefix = before === "" || /\s$/.test(before) ? "@" : " @";
    setDismissedAt(null);
    replaceText({ text: `${before}${prefix}${text.slice(at)}`, caret: at + prefix.length });
  };

  const updateFile = (key: string, patch: Partial<ComposerFile>) =>
    setFiles((current) =>
      current.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)),
    );

  const upload = async (entry: ComposerFile) => {
    if (entry.file === null) return;
    updateFile(entry.key, { status: "uploading", error: null });
    const failure = await readBase64(entry.file)
      .then((base64) =>
        sendLanGroupCommand(
          groupId,
          {
            type: "attachment.upload",
            name: entry.name,
            mimeType: entry.mimeType,
            base64,
            purpose: "message",
          },
          entry.requestId,
        ),
      )
      .then(
        (result) => {
          if (result.attachmentId === undefined) return gt("The group did not keep the file.");
          // The host checked the bytes; its type decides how the file shows.
          updateFile(entry.key, {
            status: "uploaded",
            attachment: {
              id: result.attachmentId,
              name: entry.name,
              mimeType: entry.mimeType,
              bytes: entry.file?.size ?? 0,
            },
          });
          return null;
        },
        (cause: unknown) => errorText(cause),
      );
    if (failure !== null) updateFile(entry.key, { status: "failed", error: failure });
  };

  const addFiles = (picked: ReadonlyArray<File>) => {
    if (picked.length === 0) return;
    setError(undefined);
    const room = LAN_GROUP_MESSAGE_ATTACHMENTS_MAX - files.length;
    if (picked.length > room) {
      setError({
        text: gt("A message can carry up to {count} files.", {
          count: LAN_GROUP_MESSAGE_ATTACHMENTS_MAX,
        }),
        unreachable: false,
      });
    }
    const tooLarge = picked
      .slice(0, Math.max(0, room))
      .filter((file) => file.size > LAN_GROUP_ATTACHMENT_MAX_BYTES);
    if (tooLarge.length > 0) {
      setError({
        text: gt("{name} is larger than {size} MiB.", { name: tooLarge[0]!.name, size: MAX_MIB }),
        unreachable: false,
      });
    }
    const added = picked
      .slice(0, Math.max(0, room))
      .filter((file) => file.size <= LAN_GROUP_ATTACHMENT_MAX_BYTES)
      .map((file): ComposerFile => ({
        key: newLanGroupRequestId(),
        name: file.name.trim() === "" ? "file" : file.name,
        mimeType: file.type === "" ? "application/octet-stream" : file.type,
        status: "uploading",
        file,
        requestId: newLanGroupRequestId(),
        localUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
        attachment: null,
        error: null,
      }));
    setFiles((current) => [...current, ...added]);
    for (const entry of added) void upload(entry);
  };

  const removeFile = (key: string) => {
    const entry = files.find((candidate) => candidate.key === key);
    if (entry?.localUrl) URL.revokeObjectURL(entry.localUrl);
    setFiles((current) => current.filter((candidate) => candidate.key !== key));
  };

  const send = async (how: "ask" | "plain" | "plan") => {
    if (!canSend || (how === "ask" && plan !== null)) return;
    const trimmed = text.trim();
    const inert = inertRanges(text);
    const live = livePickedMentions(draft.picked, text, inert);
    if (how === "ask") {
      const steps = proposeWorkPlan(text, live);
      if (steps !== null) {
        setPlan({ mode: "sequential", steps });
        return;
      }
    }
    const steps = how === "plan" && plan !== null ? workPlanSteps(plan.steps) : null;
    const spans = mentionSpansToSend(
      draft.picked,
      text,
      inert,
      text.length - text.trimStart().length,
    );
    const command: LanGroupCommand = {
      type: "message.send",
      text: trimmed,
      mentions: mentionsToSend(draft.picked, text, inert),
      replyTo: replyId,
      ...(uploaded.length === 0 ? {} : { attachmentIds: uploaded.map((file) => file.id) }),
      ...(spans.length === 0 ? {} : { mentionSpans: spans }),
      ...(steps === null || plan === null ? {} : { workPlan: { mode: plan.mode, steps } }),
    };
    const repliedTo = replyId;
    const sentFiles = files;
    setSending(true);
    setError(undefined);
    const failure = await sendLanGroupCommand(groupId, command).then(
      () => null,
      (cause: unknown) => ({ text: errorText(cause), unreachable: isUnreachableError(cause) }),
    );
    setSending(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setPlan(null);
    // Keep anything typed or attached while the message was on its way.
    setDraft((current) => (current.text.trim() === trimmed ? { text: "", picked: [] } : current));
    setFiles((current) => current.filter((entry) => !sentFiles.includes(entry)));
    for (const entry of sentFiles) if (entry.localUrl) URL.revokeObjectURL(entry.localUrl);
    setCaret(0);
    onSent(repliedTo);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (picking) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + step + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const candidate = options[activeIndex];
        if (candidate) pick(candidate);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedAt(query?.start ?? null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send("ask");
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    // A copied picture often comes with its HTML too; only plain text is still pasted as text.
    if (event.clipboardData.getData("text/plain") === "") event.preventDefault();
    addFiles(pasted);
  };

  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    if (!hasFiles([...event.dataTransfer.types])) return;
    event.preventDefault();
    setDragging(false);
    addFiles([...event.dataTransfer.files]);
  };

  return (
    <form
      aria-label={gt("Write a message")}
      className={cn(
        "relative flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-composer dark:shadow-composer-dark",
        dragging && "border-primary ring-2 ring-primary/30",
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void send("ask");
      }}
      onDragOver={(event) => {
        if (!hasFiles([...event.dataTransfer.types])) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {picking ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={gt("People and AIs to mention")}
          className="absolute start-3 bottom-full mb-2 flex max-h-64 w-64 flex-col overflow-y-auto rounded-xl border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
        >
          {options.map((candidate, index) => (
            <li
              key={candidate.key}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5",
                index === activeIndex && "bg-accent",
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => pick(candidate)}
            >
              {candidate.mention.type === "member" ? (
                <UserRoundIcon aria-hidden className="size-4 text-muted-foreground" />
              ) : (
                <BotIcon aria-hidden className="size-4 text-primary" />
              )}
              <span className="min-w-0 truncate">{candidate.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {replyTo !== null ? (
        <div className="flex items-center gap-2 border-s-2 border-input ps-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{replyTo.label}</span>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Cancel reply")}
            onClick={onCancelReply}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      {plan !== null ? (
        <LanGroupWorkPlanPreview
          preview={plan}
          sending={sending}
          onChange={setPlan}
          onConfirm={() => void send("plan")}
          onSendPlain={() => void send("plain")}
          onCancel={() => setPlan(null)}
        />
      ) : null}
      {files.length > 0 ? (
        <LanGroupComposerFiles
          groupId={groupId}
          files={files}
          onRemove={removeFile}
          onRetry={(key) => {
            const entry = files.find((candidate) => candidate.key === key);
            if (entry !== undefined) void upload(entry);
          }}
        />
      ) : null}
      <textarea
        ref={textareaRef}
        aria-label={gt("Group message")}
        placeholder={gt("Message the group. Type @ to mention someone or an AI.")}
        rows={2}
        maxLength={LAN_GROUP_MESSAGE_MAX_LENGTH}
        value={text}
        readOnly={plan !== null}
        aria-autocomplete="list"
        aria-controls={picking ? listId : undefined}
        aria-activedescendant={picking ? `${listId}-${activeIndex}` : undefined}
        onChange={(event) => {
          const next = event.target.value;
          setDraft({ text: next, picked: carryPickedMentions(draft.picked, text, next) });
          setCaret(event.target.selectionStart);
          setActive(0);
          setError(undefined);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => setDismissedAt(query?.start ?? null)}
        onFocus={() => setDismissedAt(null)}
        className="max-h-60 min-h-12 w-full resize-none bg-transparent text-sm outline-none field-sizing-content placeholder:text-placeholder"
      />
      {error?.unreachable ? <LanGroupUnreachableHelp /> : null}
      <div className="flex items-center gap-3">
        <ComposerControl aria-label={gt("Mention someone")} onClick={startMention}>
          <ComposerControlIcon icon={AtSignIcon} />
        </ComposerControl>
        <ComposerControl
          aria-label={gt("Attach files")}
          disabled={files.length >= LAN_GROUP_MESSAGE_ATTACHMENTS_MAX}
          onClick={() => fileInputRef.current?.click()}
        >
          <ComposerControlIcon icon={PaperclipIcon} />
        </ComposerControl>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-hidden
          tabIndex={-1}
          onChange={(event) => {
            addFiles([...(event.currentTarget.files ?? [])]);
            event.currentTarget.value = "";
          }}
        />
        {error !== undefined && !error.unreachable ? (
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive-foreground">
            {error.text}
          </p>
        ) : files.some((entry) => entry.status === "failed") ? (
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive-foreground">
            {gt("A file did not upload. Try it again or remove it.")}
          </p>
        ) : (
          <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            <T>Everyone in the group sees this</T>
          </p>
        )}
        <button
          type="submit"
          aria-label={gt("Send", { $context: "verb, sends the message" })}
          disabled={!canSend || plan !== null}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs hover:bg-message-action-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
        >
          <ArrowUpIcon aria-hidden className="size-4" />
        </button>
      </div>
    </form>
  );
}
