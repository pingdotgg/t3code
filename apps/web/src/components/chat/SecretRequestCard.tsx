import { pipe } from "effect/Function";
import {
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReasonParts,
  secretRequestReference,
  secretRequestSources,
  secretRequestValue,
  pastedSecretReference,
  type PastedSecret,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type SecretProviderId,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  MinusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
import { pendingDraftWork } from "./pendingDraftWork";
import { WorkLogRow } from "./WorkLog";

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = secretRequestDisplay(item, props.visibility, messages);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "saved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  return <PendingSecretRequestForm environmentId={props.environmentId} item={item} />;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

// One secret card per thread. A key pasted into the composer goes to the agent's pending card when
// one is mounted, and a pending card that mounts takes over a key still held above the composer.
type SecretCardSlot = {
  readonly kind: "request" | "paste";
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
};
interface MountedSecretCard {
  readonly kind: SecretCardSlot["kind"];
  readonly accepts: () => boolean;
  /** Request cards take a value; a paste card gives its value up and closes. */
  readonly take: (value: string) => void;
  readonly yieldValue: () => string | null;
}
const mountedSecretCards = new Map<string, Set<MountedSecretCard>>();
const secretCardSlotKey = (environmentId: EnvironmentId, threadId: string) =>
  `${environmentId}\u0000${threadId}`;
const mountedOfKind = (key: string, kind: SecretCardSlot["kind"]) =>
  [...(mountedSecretCards.get(key) ?? [])].filter((card) => card.kind === kind);
// A request card mid-save, or with no hidden field, leaves the paste to the composer's own card.
const acceptingRequest = (key: string) =>
  mountedOfKind(key, "request").findLast((card) => card.accepts());

/** True when the thread's pending agent card took the pasted key, so no second card opens. */
export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
): boolean {
  const request = acceptingRequest(secretCardSlotKey(environmentId, threadId));
  request?.take(value);
  return request !== undefined;
}

function useSecretCardSlot(
  slot: SecretCardSlot | undefined,
  card: Omit<MountedSecretCard, "kind">,
) {
  const accepts = useEffectEvent(card.accepts);
  const take = useEffectEvent(card.take);
  const yieldValue = useEffectEvent(card.yieldValue);
  const kind = slot?.kind;
  const environmentId = slot?.environmentId;
  const threadId = slot?.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds this card's entry in the thread's card registry until unmount
  useEffect(() => {
    if (kind === undefined || environmentId === undefined || threadId === undefined) return;
    const key = secretCardSlotKey(environmentId, threadId);
    const mounted: MountedSecretCard = {
      kind,
      accepts: () => accepts(),
      take: (value) => take(value),
      yieldValue: () => yieldValue(),
    };
    const cards = mountedSecretCards.get(key) ?? new Set<MountedSecretCard>();
    mountedSecretCards.set(key, cards.add(mounted));
    // The agent asked while a pasted key was waiting above the composer: move it to the agent's card.
    const request = acceptingRequest(key);
    if (request !== undefined) {
      for (const paste of mountedOfKind(key, "paste")) {
        const value = paste.yieldValue();
        if (value !== null) request.take(value);
      }
    }
    return () => {
      cards.delete(mounted);
      if (cards.size === 0) mountedSecretCards.delete(key);
    };
  }, [kind, environmentId, threadId]);
}

/** A label written as an environment variable name, the only kind worth repeating as a prefix. */
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,47}$/;

/** The host as a text link inside the reason; the full address shows on hover and focus. */
function HostLink(props: { readonly href: string; readonly host: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={props.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4"
          />
        }
      >
        {props.host}
        <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup variant="code" side="bottom">
        {props.href}
      </TooltipPopup>
    </Tooltip>
  );
}

function useSecretRequestSources(environmentId: EnvironmentId) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const messages = useMessages();
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && hasFeatureFlag(config, "secretProviders")
    ? secretRequestSources(config, config?.settings.secretProviders ?? {}, messages)
    : NO_SOURCES;
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const messages = useMessages();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const multiple = item.fields !== undefined;
  // A reference answers one value, so a card with fields is always typed.
  const configuredSources = useSecretRequestSources(props.environmentId);
  const reason = secretRequestReasonParts(item);

  return (
    <SecretCardForm
      itemType={item.type}
      label={item.label}
      reason={
        reason.before !== "" || reason.link !== null ? (
          <>
            {reason.before}
            {reason.link !== null ? (
              <HostLink href={reason.link.href} host={reason.link.host} />
            ) : null}
            {reason.after}
          </>
        ) : null
      }
      privacyLabel={secretRequestPrivacyLabel(item, messages)}
      privacyNote={secretRequestPrivacyNote(item, messages)}
      inputs={secretRequestInputs(item, messages)}
      multiple={multiple}
      sources={multiple ? NO_SOURCES : configuredSources}
      prefix={!multiple && VARIABLE_NAME.test(item.label) ? item.label : null}
      slot={{ kind: "request", environmentId: props.environmentId, threadId: item.threadId }}
      canSave={(values) => secretRequestAnswerInput(item, { type: "save", values }) !== null}
      onReply={(reply) => {
        const input = secretRequestAnswerInput(item, reply);
        return input === null ? null : answer({ environmentId: props.environmentId, input });
      }}
    />
  );
}

/** Older servers have no place to keep the key, and a guest cannot write one. */
export function useCanStorePastedSecrets(environmentId: EnvironmentId): boolean {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const permitted = useAtomValue(serverEnvironment.storePastedSecret.permissionAtom(environmentId));
  return permitted && config?.pastedSecretFiles === true;
}

/**
 * The same card for a key pasted into the composer, saved the way a `file` request is. No secret
 * provider is offered: the key is already in hand.
 */
export function PastedSecretCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The draft the reference goes into; it cannot be sent while the save is in flight. */
  readonly draftKey: string;
  readonly secret: PastedSecret;
  readonly pastedText: string;
  /** Text for the composer in place of the paste, or null to insert nothing. */
  readonly onClose: (text: string | null) => void;
}) {
  const messages = useMessages();
  const store = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store pasted secret",
    // The failure cause holds the key; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const { name } = props.secret;
  const inputs = secretRequestInputs({ label: name }, messages);
  const valueKey = inputs[0]?.key ?? "";
  const pastedValue = (values: Readonly<Record<string, string>>) =>
    secretRequestValue(values, valueKey).trim();

  return (
    <SecretCardForm
      framed={false}
      autoFocus
      label={name}
      reason={
        <T>
          T3 Code saves it in a private file that this thread's agent can read for 24 hours. Your
          message gets a reference to the file instead of the key.
        </T>
      }
      privacyLabel={secretRequestPrivacyLabel({ delivery: "file" }, messages)}
      privacyNote={secretRequestPrivacyNote({ delivery: "file" }, messages)}
      inputs={inputs}
      multiple={false}
      sources={NO_SOURCES}
      prefix={VARIABLE_NAME.test(name) ? name : null}
      initialValues={{ [valueKey]: props.secret.value }}
      canSave={(values) => pastedValue(values).length > 0}
      onReply={(reply) => {
        const value = reply.type === "save" ? pastedValue(reply.values) : "";
        if (value.length === 0) return null;
        const { draftKey } = props;
        pendingDraftWork.begin(draftKey);
        return store({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, value },
        })
          .then((result) => {
            if (result._tag === "Success") {
              props.onClose(pastedSecretReference(name, result.value.file));
            }
            return result;
          })
          .finally(() => pendingDraftWork.end(draftKey));
      }}
      secondaryAction={{
        label: <T>Paste as is</T>,
        onClick: () => props.onClose(props.pastedText),
      }}
      // Closing without a choice inserts nothing; the key is still on the clipboard.
      onEscape={() => props.onClose(null)}
      slot={{ kind: "paste", environmentId: props.environmentId, threadId: props.threadId }}
    />
  );
}

/** The pending card's form, answering an agent's request or a key pasted into the composer. */
function SecretCardForm(props: {
  readonly itemType?: string;
  /** False inside a composer drawer, which already draws the card's outer surface. */
  readonly framed?: boolean;
  readonly autoFocus?: boolean;
  readonly label: string;
  readonly reason: ReactNode;
  readonly privacyLabel: string;
  readonly privacyNote: string;
  readonly inputs: ReadonlyArray<SecretRequestInput>;
  readonly multiple: boolean;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly prefix: string | null;
  readonly initialValues?: Readonly<Record<string, string>>;
  readonly canSave: (values: Readonly<Record<string, string>>) => boolean;
  /** Null when `reply` is not a complete answer. */
  readonly onReply: (
    reply: SecretRequestReply,
  ) => Promise<AtomCommandResult<unknown, unknown>> | null;
  /** Takes Decline's place for a card no agent is waiting on. */
  readonly secondaryAction?: { readonly label: ReactNode; readonly onClick: () => void };
  readonly onEscape?: () => void;
  readonly slot?: SecretCardSlot;
}) {
  const { inputs, multiple, prefix, sources } = props;
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>(props.initialValues ?? {});
  const [reference, setReference] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const inputId = (index: number) => `${formId}-${index}`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const canSave = source === null ? props.canSave(values) : reference.trim().length > 0;

  const send = async (reply: SecretRequestReply) => {
    if (inFlight.current) return;
    const pending = props.onReply(reply);
    if (pending === null) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer puts the values back.
    const typed = values;
    setValues({});
    const result = await pending.finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => secretRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  // Emptied first for the same reason as `send`.
  const leave = (close: () => void) => {
    flushSync(() => setValues({}));
    close();
  };

  useSecretCardSlot(props.slot, {
    accepts: () => !inFlight.current && inputs.some((input) => input.secret),
    take: (value) => {
      const hidden = inputs.flatMap((input, index) => (input.secret ? [index] : []));
      const index =
        hidden.find((i) => secretRequestValue(values, inputs[i]?.key ?? "").length === 0) ??
        hidden[0];
      const input = index === undefined ? undefined : inputs[index];
      if (index === undefined || input === undefined) return;
      flushSync(() => {
        setSourceId(null);
        setError(null);
        setValues((current) => ({ ...current, [input.key]: value }));
      });
      formRef.current?.ownerDocument.getElementById(inputId(index))?.focus();
    },
    yieldValue: () => {
      const close = props.onEscape;
      if (inFlight.current || close === undefined) return null;
      const value = secretRequestValue(values, inputs[0]?.key ?? "").trim();
      leave(close);
      return value.length > 0 ? value : null;
    },
  });

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (source === null) {
      void send({ type: "save", values });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };

  const field = (input: SecretRequestInput, index: number) => (
    <SecretRequestField
      key={input.key}
      id={inputId(index)}
      input={input}
      // A single input is labelled by the card title.
      label={multiple ? input.label : undefined}
      prefix={prefix}
      autoFocus={props.autoFocus === true && index === 0}
      value={secretRequestValue(values, input.key)}
      disabled={submitting}
      invalid={error !== null}
      describedBy={describedBy}
      onChange={(value) => setValues((current) => ({ ...current, [input.key]: value }))}
    />
  );

  return (
    <form
      ref={formRef}
      data-v2-item-type={props.itemType}
      className={cn(
        "flex min-w-0 flex-col",
        props.framed !== false && "rounded-xl border border-border/60 bg-card p-1",
      )}
      onSubmit={onSubmit}
      autoComplete="off"
      onKeyDown={(event) => {
        if (
          props.onEscape === undefined ||
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          submitting
        ) {
          return;
        }
        event.preventDefault();
        leave(props.onEscape);
      }}
      // On click, not pointerdown: the mousedown that follows a pointerdown
      // moves focus back off the input. A click that ends a text selection
      // leaves it alone so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target))
          return;
        if (event.target.closest("input, button, a")) return;
        if (window.getSelection()?.isCollapsed === false) return;
        const empty = inputs.findIndex((input) => !secretRequestValue(values, input.key).trim());
        document.getElementById(inputId(Math.max(empty, 0)))?.focus();
      }}
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
        {multiple ? (
          <p className="flex-1 truncate text-sm font-medium text-foreground">{props.label}</p>
        ) : (
          <label
            htmlFor={inputId(0)}
            className="flex-1 truncate text-sm font-medium text-foreground"
          >
            {props.label}
          </label>
        )}
        <span id={privacyId} className="sr-only">
          {props.privacyNote}
        </span>
        <Popover>
          <PopoverTrigger
            type="button"
            openOnHover
            aria-describedby={privacyId}
            className="-mx-1 max-w-3/5"
          >
            <span className="flex min-h-6 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground">
              <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{props.privacyLabel}</span>
            </span>
          </PopoverTrigger>
          <PopoverPopup
            aria-label={props.label}
            side="top"
            align="end"
            width="sm"
            padding="compact"
            touchBackdrop
          >
            <p className="text-sm font-medium wrap-anywhere">{props.label}</p>
            <p className="text-xs text-muted-foreground">{props.privacyNote}</p>
          </PopoverPopup>
        </Popover>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {props.reason !== null ? (
          <p className="min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground">
            {props.reason}
          </p>
        ) : null}
        {multiple ? <div className="flex min-w-0 flex-col gap-2">{inputs.map(field)}</div> : null}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {sources.length > 0 ? (
            <SecretSourceSelect
              value={source?.id ?? null}
              sources={sources}
              label={props.label}
              disabled={submitting}
              onValueChange={(next) => {
                setSourceId(next);
                setError(null);
              }}
            />
          ) : null}
          {multiple ? null : (
            <div className={prefix ? "min-w-0 grow basis-72" : "min-w-40 flex-1"}>
              {source === null ? (
                inputs.map(field)
              ) : (
                <InputGroup>
                  {prefix !== null ? <SecretVariablePrefix prefix={prefix} /> : null}
                  <InputGroupInput
                    id={inputId(0)}
                    font="mono"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder={source.referencePlaceholder}
                    value={reference}
                    disabled={submitting}
                    aria-invalid={error !== null || undefined}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      setReference(event.currentTarget.value);
                      setError(null);
                    }}
                  />
                </InputGroup>
              )}
            </div>
          )}
          {/* One group, so a narrow pane wraps both buttons together. */}
          <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            <Button type="submit" disabled={submitting || !canSave}>
              <T>Save securely</T>
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              disabled={submitting}
              onClick={() => {
                const secondary = props.secondaryAction;
                if (secondary === undefined) void send({ type: "decline" });
                else leave(secondary.onClick);
              }}
            >
              {props.secondaryAction?.label ?? <T>Decline</T>}
            </Button>
          </div>
        </div>
        {error !== null ? (
          <p id={errorId} role="alert" className="px-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}

/** The variable's name before the value; the title above shows it whole when this is cut. */
function SecretVariablePrefix(props: { readonly prefix: string }) {
  return (
    <InputGroupAddon className="max-w-1/2 min-w-0 shrink-0">
      <p className="min-w-0 truncate border-e border-border pe-3 font-mono text-sm text-muted-foreground">
        {props.prefix}
      </p>
    </InputGroupAddon>
  );
}

function SecretRequestField(props: {
  readonly id: string;
  readonly input: SecretRequestInput;
  readonly label: string | undefined;
  readonly prefix: string | null;
  readonly autoFocus: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy: string;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const masked = input.secret && !revealed;
  const toggleRevealed = () => {
    const field = inputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    // After a click changes a focused input's type, Chromium moves the caret to the
    // start unless the new type is laid out before the selection is restored.
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };
  const control = (
    <InputGroup>
      {props.prefix !== null ? <SecretVariablePrefix prefix={props.prefix} /> : null}
      <InputGroupInput
        ref={inputRef}
        id={props.id}
        autoFocus={props.autoFocus}
        // A CSS-masked text field still exposes its value to screen readers.
        type={masked ? "password" : "text"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        // Edge adds its own reveal button to password inputs; this field has its own toggle.
        className="[&_input::-ms-reveal]:hidden"
        placeholder={input.placeholder}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        aria-describedby={props.describedBy}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      {input.secret ? (
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Show ${{ label: input.label }}`}
            aria-pressed={revealed}
            disabled={props.disabled}
            // Keep focus, and the caret, in the input.
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleRevealed}
          >
            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
  if (props.label === undefined) return control;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label
        htmlFor={props.id}
        className="px-1 text-xs font-medium wrap-anywhere text-muted-foreground"
      >
        {props.label}
      </label>
      {control}
    </div>
  );
}
