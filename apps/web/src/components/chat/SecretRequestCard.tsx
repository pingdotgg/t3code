import {
  compatibleSavedSecrets,
  isSecretRequestCachedUnavailable,
  secretRequestAnswerInput,
  secretRequestCachedNotice,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReasonParts,
  secretRequestReference,
  configuredSecretSources,
  secretRequestValue,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type {
  SavedSecretRequestListResult,
  SavedSecretRequestSummary,
} from "@t3tools/contracts/secretRequest";
import {
  effectiveSecretRequestPersistence,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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
import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { textDirection } from "~/textDirection";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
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
            <bdi dir={textDirection(item.label)}>{item.label}</bdi> · {display.label}
          </>
        }
      />
    );
  }
  return <PendingSecretRequestForm environmentId={props.environmentId} item={item} />;
}

type FillSecret = (value: string) => boolean;
const pendingRequests = new Map<string, Set<FillSecret>>();

export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
) {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const NO_SAVED_SECRETS: ReadonlyArray<SavedSecretRequestSummary> = [];
const NO_SAVED_SECRETS_ATOM = Atom.make<
  AsyncResult.AsyncResult<SavedSecretRequestListResult, unknown>
>(AsyncResult.initial(true)).pipe(Atom.withLabel("secret-request-card:no-saved-secrets"));
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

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
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.secretRequestReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? configuredSecretSources(secretProviders, messages)
    : NO_SOURCES;
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const multiple = item.fields !== undefined;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const persistence = effectiveSecretRequestPersistence({
    settings: config?.settings,
    override: config?.secretRequestPersistenceOverride,
  });
  const canReuse = persistence === "reuse" && config?.secretRequestCachedReuse === true;
  const savedResult = useAtomValue(
    canReuse
      ? serverEnvironment.savedSecretRequests({
          environmentId: props.environmentId,
          input: { threadId: item.threadId },
        })
      : NO_SAVED_SECRETS_ATOM,
  );
  // A reference answers one value, so a card with fields is always typed.
  const configuredSources = useSecretRequestSources(props.environmentId);
  const sources = multiple ? NO_SOURCES : configuredSources;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [reference, setReference] = useState("");
  const [enteringNew, setEnteringNew] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const savedSecrets = selectEnvironmentQueryData(savedResult)?.secrets ?? NO_SAVED_SECRETS;
  const compatibleSaved = canReuse ? compatibleSavedSecrets(item, savedSecrets) : NO_SAVED_SECRETS;
  const hasCached = item.cachedSecret !== undefined && canReuse;
  const showCachedChoice = hasCached && !enteringNew;
  const otherSaved =
    item.cachedSecret === undefined
      ? compatibleSaved
      : compatibleSaved.filter((entry) => entry.id !== item.cachedSecret!.id);
  const inputs = secretRequestInputs(item, messages);
  const inputId = (index: number) => `${formId}-${index}`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;

  const formRef = useRef<HTMLFormElement>(null);
  const fill = useEffectEvent((value: string) => {
    if (inFlight.current || source !== null) return false;
    const index = inputs.findIndex(
      (input) => input.secret && !secretRequestValue(values, input.key).trim(),
    );
    const input = inputs[index];
    if (!input) return false;
    flushSync(() => {
      setError(null);
      setValues((current) => ({ ...current, [input.key]: value }));
    });
    formRef.current?.ownerDocument.getElementById(inputId(index))?.focus();
    return true;
  });
  const requestKey = `${props.environmentId}\u0000${item.threadId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the mounted request as a paste target for this thread
  useEffect(() => {
    const requests = pendingRequests.get(requestKey) ?? new Set<FillSecret>();
    const take = (value: string) => fill(value);
    pendingRequests.set(requestKey, requests.add(take));
    return () => {
      requests.delete(take);
      if (!requests.size) pendingRequests.delete(requestKey);
    };
  }, [requestKey]);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer puts the values back.
    const typed = values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isSecretRequestCachedUnavailable(failure)) {
        setEnteringNew(true);
      }
      setError(secretRequestFailureMessage(failure, messages));
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (showCachedChoice) return;
    if (source === null) {
      void send({ type: "save", values });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };

  const reason = secretRequestReasonParts(item);
  const labelDirection = textDirection(item.label);
  const privacyLabel = secretRequestPrivacyLabel(item, messages, persistence);
  const privacyNote = secretRequestPrivacyNote(item, messages, persistence);
  const prefix = !multiple && VARIABLE_NAME.test(item.label) ? item.label : null;
  const field = (input: SecretRequestInput, index: number) => (
    <SecretRequestField
      key={input.key}
      id={inputId(index)}
      input={input}
      // A single input is labelled by the card title.
      label={multiple ? input.label : undefined}
      prefix={prefix}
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
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
      onSubmit={onSubmit}
      autoComplete="off"
      // On click, not pointerdown: the mousedown that follows a pointerdown
      // moves focus back off the input. A click that ends a text selection
      // leaves it alone so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target))
          return;
        if (event.target.closest("input, button, a")) return;
        const ownerDocument = event.currentTarget.ownerDocument;
        if (ownerDocument.defaultView?.getSelection()?.isCollapsed === false) return;
        const empty = inputs.findIndex((input) => !secretRequestValue(values, input.key).trim());
        ownerDocument.getElementById(inputId(Math.max(empty, 0)))?.focus();
      }}
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
        {multiple ? (
          <p dir={labelDirection} className="flex-1 truncate text-sm font-medium text-foreground">
            {item.label}
          </p>
        ) : (
          <label
            dir={labelDirection}
            htmlFor={inputId(0)}
            className="flex-1 truncate text-sm font-medium text-foreground"
          >
            {item.label}
          </label>
        )}
        <span id={privacyId} className="sr-only">
          {privacyNote}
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
              <span className="truncate">{privacyLabel}</span>
            </span>
          </PopoverTrigger>
          <PopoverPopup
            aria-label={item.label}
            side="top"
            align="end"
            width="sm"
            padding="compact"
            touchBackdrop
          >
            <p dir={labelDirection} className="text-sm font-medium wrap-anywhere">
              {item.label}
            </p>
            <p className="text-xs text-muted-foreground">{privacyNote}</p>
          </PopoverPopup>
        </Popover>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {reason.before !== "" || reason.link !== null ? (
          <p
            dir={textDirection(item.reason)}
            className="min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground"
          >
            {reason.before}
            {reason.link !== null ? (
              <HostLink href={reason.link.href} host={reason.link.host} />
            ) : null}
            {reason.after}
          </p>
        ) : null}
        {showCachedChoice ? (
          <>
            <p className="px-1 text-xs text-muted-foreground">
              {secretRequestCachedNotice(item.cachedSecret!, messages)}
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Button
                type="button"
                disabled={submitting}
                onClick={() =>
                  void send({ type: "use_cached", savedSecretId: item.cachedSecret!.id })
                }
              >
                <T>Use saved secret</T>
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                onClick={() => {
                  setEnteringNew(true);
                  setError(null);
                }}
              >
                {multiple ? <T>Enter new values</T> : <T>Enter new value</T>}
              </Button>
              {otherSaved.length > 0 ? (
                <Menu>
                  <MenuTrigger
                    render={<Button type="button" variant="ghost-muted" disabled={submitting} />}
                  >
                    <T>Other saved…</T>
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {otherSaved.map((entry) => (
                      <MenuItem
                        key={entry.id}
                        onClick={() => void send({ type: "use_cached", savedSecretId: entry.id })}
                      >
                        {entry.label}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
              <Button
                type="button"
                variant="ghost-muted"
                disabled={submitting}
                onClick={() => void send({ type: "decline" })}
              >
                <T>Decline</T>
              </Button>
            </div>
          </>
        ) : (
          <>
            {multiple ? (
              <div className="flex min-w-0 flex-col gap-2">{inputs.map(field)}</div>
            ) : null}
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {sources.length > 0 ? (
                <SecretSourceSelect
                  value={source?.id ?? null}
                  sources={sources}
                  label={item.label}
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
                {!hasCached && compatibleSaved.length > 0 ? (
                  <Menu>
                    <MenuTrigger
                      render={<Button type="button" variant="outline" disabled={submitting} />}
                    >
                      <T>Use saved…</T>
                    </MenuTrigger>
                    <MenuPopup align="end">
                      {compatibleSaved.map((entry) => (
                        <MenuItem
                          key={entry.id}
                          onClick={() => void send({ type: "use_cached", savedSecretId: entry.id })}
                        >
                          {entry.label}
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                ) : null}
                <Button type="submit" disabled={submitting || !canSave}>
                  <T>Save securely</T>
                </Button>
                {hasCached ? (
                  <Button
                    type="button"
                    variant="ghost-muted"
                    disabled={submitting}
                    onClick={() => {
                      setEnteringNew(false);
                      setError(null);
                    }}
                  >
                    <T>Use saved instead</T>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost-muted"
                  disabled={submitting}
                  onClick={() => void send({ type: "decline" })}
                >
                  <T>Decline</T>
                </Button>
              </div>
            </div>
          </>
        )}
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
        dir={input.labelDirection}
        htmlFor={props.id}
        className="px-1 text-xs font-medium wrap-anywhere text-muted-foreground"
      >
        {props.label}
      </label>
      {control}
    </div>
  );
}
