import { useAtomValue } from "@effect/atom-react";
import type {
  KinAskAddressee,
  KinAskButtonView,
  KinAskFilled,
  KinAskInputView,
  KinAskShowView,
  KinAskViewer,
} from "@t3tools/client-runtime/kin/kinAskBlocks";
import type { EnvironmentId, KinOrgId, KinPersonId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { FileTextIcon, PaperclipIcon } from "lucide-react";
import { Fragment, useId, useRef, useState } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import { startAttachmentUpload, useAttachmentUploadStore } from "../lib/attachmentUploadQueue";
import { randomUUID } from "../lib/utils";
import { kinClient } from "./kinClient";
import { useKinOwnerLevelKnown } from "./useKinOwnerLevel";

const KIN_ASK_WEB_COPY = {
  forOwners: "For owner or co-owner",
  forPerson: (name: string) => `For ${name}`,
  forYou: "For you",
  addFile: "Add a file",
  changeFile: "Change file",
  uploading: (name: string) => `Uploading ${name}…`,
  uploadFailed: (name: string) => `${name} didn't upload. Add it again.`,
} as const;

/**
 * Who looks at an ask card. Only owner level matters to the view model; a host's owner session is
 * always owner level, and a chat-only one reads it from the host (`useKinOwnerLevelKnown`).
 */
export function useKinAskViewer(
  environmentId: EnvironmentId,
  personId: KinPersonId | null,
): KinAskViewer {
  const ownerLevel = useKinOwnerLevelKnown(environmentId);
  return {
    personId,
    access: ownerLevel === undefined ? null : ownerLevel ? "owner" : "member",
  };
}

/** "For Rhea Kapoor" or "For owner or co-owner": whom the card asks, at its top. */
export function KinAskFor(props: {
  readonly addressedTo: KinAskAddressee;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const { addressedTo } = props;
  const personId = addressedTo.kind === "person" ? (addressedTo.personIds[0] ?? null) : null;
  if (addressedTo.kind === "owner_level")
    return <p className="text-xs text-muted-foreground">{KIN_ASK_WEB_COPY.forOwners}</p>;
  if (personId === null) return null;
  return (
    <KinAskForPerson
      personId={personId}
      environmentId={props.environmentId}
      orgId={props.orgId}
      viewerPersonId={props.viewerPersonId}
    />
  );
}

function KinAskForPerson(props: {
  readonly personId: KinPersonId;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const people = useAtomValue(
    kinClient.people({ environmentId: props.environmentId, input: { orgId: props.orgId } }),
  );
  const name = Option.getOrNull(AsyncResult.value(people))?.people.find(
    (person) => person.personId === props.personId,
  )?.displayName;
  const text =
    name !== undefined
      ? KIN_ASK_WEB_COPY.forPerson(name)
      : props.personId === props.viewerPersonId
        ? KIN_ASK_WEB_COPY.forYou
        : null;
  return text === null ? null : <p className="text-xs text-muted-foreground">{text}</p>;
}

// Blocks carry no ids; what each says is stable for one revision of the card.
const showKey = (block: KinAskShowView) => {
  switch (block.kind) {
    case "text":
    case "fallback":
      return `${block.kind}:${block.text}`;
    case "figure":
      return `figure:${block.name}`;
    case "table":
      return `table:${block.rows.map((row) => row.label).join("|")}`;
    case "file":
      return `file:${block.attachmentId}`;
  }
};

/** What the card shows, in the host's order: words, figures, tables with what changed, files. */
export function KinAskShows(props: {
  readonly show: ReadonlyArray<KinAskShowView>;
  readonly environmentId: EnvironmentId;
}) {
  return props.show.map((block) => {
    const key = showKey(block);
    switch (block.kind) {
      case "text":
        return block.heading ? (
          <p key={key} className="pt-1 text-xs font-medium text-muted-foreground">
            {block.text}
          </p>
        ) : (
          <p key={key} className="whitespace-pre-line text-xs text-muted-foreground">
            {block.text}
          </p>
        );
      case "figure":
        return (
          <KinAskFacts key={key} rows={[{ label: block.label, value: block.value, was: null }]} />
        );
      case "table":
        return <KinAskFacts key={key} rows={block.rows} />;
      case "file":
        return <KinAskFile key={key} file={block} environmentId={props.environmentId} />;
      case "fallback":
        return (
          <p key={key} className="whitespace-pre-line text-xs text-muted-foreground">
            {block.text}
          </p>
        );
    }
  });
}

function KinAskFacts(props: {
  readonly rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly was: string | null;
  }>;
}) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md border border-border px-3 py-2 text-xs">
      {props.rows.map((row) => (
        <Fragment key={row.label}>
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="text-end text-foreground tabular-nums">
            {row.was === null ? null : (
              <>
                <del className="text-muted-foreground">{row.was}</del>{" "}
              </>
            )}
            <span>{row.value}</span>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function KinAskFile(props: {
  readonly file: Extract<KinAskShowView, { kind: "file" }>;
  readonly environmentId: EnvironmentId;
}) {
  const { file } = props;
  const [href] = useAssetUrls(props.environmentId, [
    {
      _tag: "attachment",
      attachmentId: file.attachmentId,
      fileName: file.name,
      mimeType: file.mimeType,
    },
  ]);
  const body = (
    <>
      <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{file.name}</span>
    </>
  );
  const box = "flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs";
  return href == null ? (
    <p className={box}>{body}</p>
  ) : (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={`${box} text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
    >
      {body}
    </a>
  );
}

/** What the card asks for: values with the host's suggestion, words, a file. */
export function KinAskInputs(props: {
  readonly ask: ReadonlyArray<KinAskInputView>;
  readonly filled: KinAskFilled;
  readonly onFill: (id: string, value: string | undefined) => void;
  /** An added file still uploading, so submit waits. */
  readonly onUploading: (id: string, uploading: boolean) => void;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
}) {
  const { ask, filled } = props;
  if (ask.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 pt-1">
      {ask.map((input) =>
        input.kind === "fallback" ? (
          <p key={`fallback:${input.text}`} className="text-xs text-muted-foreground">
            {input.text}
          </p>
        ) : input.kind === "attach" ? (
          <KinAskAttach
            key={input.id}
            input={input}
            disabled={props.disabled}
            environmentId={props.environmentId}
            onFill={(value) => props.onFill(input.id, value)}
            onUploading={(uploading) => props.onUploading(input.id, uploading)}
          />
        ) : (
          <KinAskField
            key={input.id}
            input={input}
            value={filled[input.id] ?? (input.kind === "value" ? (input.suggestion ?? "") : "")}
            disabled={props.disabled}
            onChange={(value) => props.onFill(input.id, value)}
          />
        ),
      )}
    </div>
  );
}

const INPUT_FORMAT = {
  text: { type: "text", inputMode: "text" },
  amount: { type: "text", inputMode: "decimal" },
  number: { type: "text", inputMode: "numeric" },
  date: { type: "text", inputMode: "text" },
  email: { type: "email", inputMode: "email" },
} as const;

function KinAskField(props: {
  readonly input: Extract<KinAskInputView, { kind: "value" | "words" }>;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{input.label}</Label>
      {input.kind === "words" ? (
        <Textarea
          id={id}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      ) : (
        <Input
          id={id}
          {...INPUT_FORMAT[input.format]}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      )}
    </div>
  );
}

/** One file for the card, uploaded as a chat's files are; the card sends only its id. */
function KinAskAttach(props: {
  readonly input: Extract<KinAskInputView, { kind: "attach" }>;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly onFill: (attachmentId: string | undefined) => void;
  readonly onUploading: (uploading: boolean) => void;
}) {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ readonly id: string; readonly name: string } | null>(null);
  const upload = useAttachmentUploadStore((store) =>
    file === null ? undefined : store.uploadsByImageId[file.id],
  );
  const status =
    file === null
      ? null
      : upload === undefined || upload.status === "uploading"
        ? KIN_ASK_WEB_COPY.uploading(file.name)
        : upload.status === "failed"
          ? KIN_ASK_WEB_COPY.uploadFailed(file.name)
          : file.name;
  const pick = (chosen: File) => {
    const next = { id: randomUUID(), name: chosen.name || "file" };
    setFile(next);
    props.onFill(undefined);
    props.onUploading(true);
    startAttachmentUpload({
      environmentId: props.environmentId,
      image: {
        type: "file",
        id: next.id,
        name: next.name,
        mimeType: chosen.type || "application/octet-stream",
        sizeBytes: chosen.size,
        file: chosen,
      },
    });
    const settled = useAttachmentUploadStore.subscribe((store) => {
      const state = store.uploadsByImageId[next.id];
      if (state === undefined || state.status === "uploading") return;
      settled();
      props.onUploading(false);
      if (state.status === "ready") props.onFill(state.attachmentId);
    });
  };
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{props.input.label}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={picker}
          id={id}
          type="file"
          hidden
          onChange={(event) => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (chosen !== undefined) pick(chosen);
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={props.disabled}
          onClick={() => picker.current?.click()}
        >
          <PaperclipIcon />
          {file === null ? KIN_ASK_WEB_COPY.addFile : KIN_ASK_WEB_COPY.changeFile}
        </Button>
        {status === null ? null : (
          <p
            role={upload?.status === "failed" ? "alert" : undefined}
            className="min-w-0 truncate text-xs text-muted-foreground"
          >
            {status}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The card's buttons: the main one as the product's primary button and first, the rest quiet.
 * Each one's facts line sits above the buttons, so a button is the last thing read. On a wide
 * screen they sit in one row at the card's end; on a narrow one they stack.
 */
export function KinAskButtons(props: {
  readonly buttons: ReadonlyArray<KinAskButtonView>;
  readonly pending: string | null;
  /** Nothing may be tapped right now, such as while a file uploads or the card is being re-read. */
  readonly disabled: boolean;
  readonly onTap: (button: KinAskButtonView) => void;
}) {
  const prefix = useId();
  const lineId = (button: KinAskButtonView) => `${prefix}-${button.id}`;
  return (
    <div className="flex flex-col gap-1.5 pt-1">
      {props.buttons.map((button) =>
        button.line === null ? null : (
          <p key={button.id} id={lineId(button)} className="px-1 text-xs text-muted-foreground">
            {button.line}
          </p>
        ),
      )}
      <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:justify-end">
        {props.buttons.map((button) => (
          <Button
            key={button.id}
            variant={button.main ? "default" : "outline"}
            size="sm-multiline"
            aria-busy={props.pending === button.id}
            aria-describedby={button.line === null ? undefined : lineId(button)}
            disabled={props.disabled || props.pending !== null || !button.mayTap}
            onClick={() => props.onTap(button)}
          >
            {button.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
