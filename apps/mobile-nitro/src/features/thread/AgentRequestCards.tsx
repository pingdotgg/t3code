import { useAtomValue } from "@effect/atom-react";
import {
  feedbackCardPreview,
  feedbackConversationHint,
  feedbackPreviewFields,
  feedbackRequestDisplay,
  feedbackRequestFailureMessage,
  type FeedbackRequestItem,
  feedbackTraceLines,
  feedbackTraceSummary,
} from "@t3tools/client-runtime/feedback-request";
import {
  isSecretRequestFilled,
  pickedSecretSources,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestInputs,
  secretRequestInvalidReference,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestProblem,
  secretRequestReasonLinks,
  secretRequestSource,
  secretRequestText,
  configuredSecretSources,
  supportsSecretRequestReferences,
  type SecretRequestDraft,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestProblem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isFeedbackRequestActivityGroup,
  isHandoffRequestActivityGroup,
  isLinkRequestActivityGroup,
  isSecretRequestActivityGroup,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { AgentFeedbackPreview } from "@t3tools/contracts/agentFeedback";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, promptSecrets } from "../../ui/uikit.ts";
import { HandoffRequestCard } from "./HandoffRequestCard.tsx";
import { LinkRequestCard } from "./LinkRequestCard.tsx";
import {
  Card,
  CopyLinkMenu,
  RequestError,
  RequestField,
  RequestNote,
  RequestOutcome,
  RequestTitle,
} from "./RequestCards.tsx";

type ActivityGroup = Extract<ThreadFeedEntry, { type: "activity-group" }>;

/** The feed entries apps/mobile draws as an agent's request card instead of work rows. */
export const isAgentRequestActivityGroup = (entry: ActivityGroup) =>
  isSecretRequestActivityGroup(entry) ||
  isFeedbackRequestActivityGroup(entry) ||
  isHandoffRequestActivityGroup(entry) ||
  isLinkRequestActivityGroup(entry);

/** apps/mobile's SecretRequestCard, FeedbackRequestCard, HandoffRequestCard and LinkRequestCard. */
export function AgentRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { projectedItem } = props;
  const content =
    projectedItem.item.type === "secret_request" ? (
      <SecretRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "feedback_request" ? (
      <FeedbackRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "handoff_request" ? (
      <HandoffRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : projectedItem.item.type === "link_request" ? (
      <LinkRequestCard environmentId={props.environmentId} projectedItem={projectedItem} />
    ) : null;
  return (
    // The timeline reuses its rows, and what one card was set to must not carry over to the next.
    <View
      key={projectedItem.item.id}
      layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}
    >
      {content}
    </View>
  );
}

/** A selectable chip, like apps/mobile's small Chip. */
export function Chip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        height: 32,
        justifyContent: "center",
        paddingLeft: 12,
        paddingRight: 12,
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? theme.primary : theme.groupedCard,
        borderColor: props.selected ? theme.primary : theme.groupedCard,
        cornerRadius: 16,
        opacity: props.disabled ? 0.5 : 1,
      }}
    >
      <Text
        fontSize={14}
        fontWeight="medium"
        color={props.selected ? theme.primaryForeground : theme.muted}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};
const answerOptions = { reportFailure: false, reportDefect: false } as const;

type FillSecret = (value: string, consume: () => boolean) => boolean;
const pendingRequests = new Map<string, Set<FillSecret>>();

/** apps/mobile's paste fill: the newest pending one-value request in the thread takes the key. */
export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
  /** Takes the key out of the draft once the user confirms; false leaves the request unanswered. */
  consume: () => boolean,
) {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value, consume)) : false;
}

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const display = secretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingSecretRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <RequestOutcome
      icon={
        display.kind === "pending-elsewhere"
          ? "lock"
          : display.outcome === "saved"
            ? "checkmark"
            : "minus"
      }
      label={`${textDirectionIsolate(item.label)}${item.label}${POP_DIRECTIONAL_ISOLATE} · ${display.label}`}
    />
  );
}

/**
 * The value is typed into a native secure alert (no inline field: alpha.17's TextInput cannot
 * mask), handed straight to the RPC and dropped; it never enters React state, so a failed
 * answer asks for it again instead of keeping it.
 */
function PendingSecretRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const inputs = secretRequestInputs(item, m);
  const multiple = item.fields !== undefined;
  const configAtom = serverEnvironment.configValueAtom(props.environmentId);
  const supportsReferences = useAtomValue(configAtom, (config) =>
    supportsSecretRequestReferences(config, item),
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const sources =
    canUseReferences && supportsReferences
      ? configuredSecretSources(secretProviders, m)
      : NO_SOURCES;
  const [picked, setPicked] = useState<Readonly<Record<string, SecretProviderId | null>>>({});
  // Only what is typed beside a reference, such as an email; no secret value comes here.
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [references, setReferences] = useState<Readonly<Record<string, string>>>({});
  const draft: SecretRequestDraft = {
    values,
    sources: pickedSecretSources(picked, sources),
    references,
  };
  const isPicked = (input: SecretRequestInput) => secretRequestSource(draft, input) !== null;
  // Typed secrets go through the native alert, and so does the rest until a source is picked.
  const anyPicked = inputs.some(isPicked);
  const prompted = inputs.filter((input) => (anyPicked ? input.secret && !isPicked(input) : true));
  const inline = inputs.filter((input) => !prompted.includes(input));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SecretRequestProblem | null>(null);
  // A tap can land while the alert or an answer is still open; this guard is synchronous.
  const inFlight = useRef(false);
  const privacyLabel = secretRequestPrivacyLabel(item, m);
  const privacyNote = secretRequestPrivacyNote(item, m);
  const link = secretRequestLink(item);
  const { url } = item;
  const alertTitle = withTextDirectionMark(item.label);

  // A reference belongs to the source it was entered for, so switching clears it.
  const pickSource = (key: string, id: SecretProviderId | null) => {
    if (id === (draft.sources?.[key]?.id ?? null)) return;
    const next = { ...picked, [key]: id };
    setPicked(next);
    setReferences((current) => ({ ...current, [key]: "" }));
    if (Object.values(next).every((sourceId) => sourceId === null)) setValues({});
    setError(null);
  };

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null) return;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerSecretRequest,
      { environmentId: props.environmentId, input },
      // The failure cause holds the request; keep it out of the console.
      answerOptions,
    );
    setSubmitting(false);
    if (result._tag === "Success") {
      setValues({});
      setReferences({});
    } else if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestProblem(squashAtomCommandFailure(result), inputs, mNow));
    }
  };
  const guarded = async (run: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await run();
    } finally {
      inFlight.current = false;
    }
  };
  // With no inline field to fill, a pasted key is confirmed in an alert, then answers the request.
  const fill = useEffectEvent((value: string, consume: () => boolean) => {
    const [input] = inputs;
    if (inFlight.current || anyPicked || multiple || input === undefined) return false;
    void guarded(async () => {
      const confirmed = await confirmAlert({
        title: alertTitle,
        message: privacyNote,
        confirmTitle: mNow(msg("Save securely")),
      });
      if (!confirmed || !consume()) return;
      await send({ type: "save", values: { [input.key]: value } });
    });
    return true;
  });
  const requestKey = `${props.environmentId}\u0000${item.threadId}`;
  // Registers the mounted request as a paste target for this thread.
  useEffect(() => {
    const requests = pendingRequests.get(requestKey) ?? new Set<FillSecret>();
    const take: FillSecret = (value, consume) => fill(value, consume);
    pendingRequests.set(requestKey, requests.add(take));
    return () => {
      requests.delete(take);
      if (!requests.size) pendingRequests.delete(requestKey);
    };
  }, [requestKey]);
  const save = () =>
    guarded(async () => {
      const invalid = secretRequestInvalidReference(draft, inputs);
      if (invalid !== null) {
        setError(invalid);
        return;
      }
      if (prompted.length === 0) {
        await send({ type: "save", ...draft });
        return;
      }
      const typed = await promptSecrets({
        title: alertTitle,
        message: privacyNote,
        fields: prompted.map((input) => {
          const label = withTextDirectionMark(input.label, input.labelDirection);
          return {
            label,
            // An alert's fields have no labels of their own.
            placeholder: !multiple
              ? input.placeholder
              : input.placeholder
                ? `${label} (${input.placeholder})`
                : label,
            secure: input.secret,
          };
        }),
        confirmText: mNow(msg("Save securely")),
      });
      if (typed === undefined) return;
      await send({
        type: "save",
        ...draft,
        values: {
          ...values,
          ...Object.fromEntries(prompted.map((input, index) => [input.key, typed[index] ?? ""])),
        },
      });
    });
  const isReady = (input: SecretRequestInput) =>
    input.optional || secretRequestText(draft, input).trim() !== "";

  return (
    <Card>
      <RequestTitle
        title={item.label}
        detail={item.reason}
        // A reason without a link gets no menu.
        detailLinks={
          item.reason.includes("://") ? () => secretRequestReasonLinks(item.reason) : undefined
        }
        singleLine
      />
      {link !== null ? (
        <View layout={{ gap: 6 }}>
          <Button
            label={m(msg`Open ${{ host: link.host }}`)}
            tone="secondary"
            fullWidth
            onPress={() => openUrl(link.href)}
          />
          {/* A link found in the reason is already shown there. */}
          {url !== undefined ? (
            <CopyLinkMenu links={() => [url]}>
              <Text fontSize={12} color={theme.muted}>
                {url}
              </Text>
            </CopyLinkMenu>
          ) : null}
        </View>
      ) : null}
      {sources.length === 0
        ? null
        : inputs.map((input) => {
            const source = secretRequestSource(draft, input);
            return (
              <View key={input.key} layout={{ gap: 6 }}>
                {multiple ? (
                  <Text fontSize={14} fontWeight="medium" color={theme.muted}>
                    {withTextDirectionMark(input.label, input.labelDirection)}
                  </Text>
                ) : null}
                {input.secret ? (
                  <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <Chip
                      label={m(msg({ context: "noun, enter the secret value directly" })`Value`)}
                      selected={source === null}
                      disabled={submitting}
                      onPress={() => pickSource(input.key, null)}
                    />
                    {sources.map((candidate) => (
                      <Chip
                        key={candidate.id}
                        label={candidate.label}
                        selected={candidate.id === source?.id}
                        disabled={submitting}
                        onPress={() => pickSource(input.key, candidate.id)}
                      />
                    ))}
                  </View>
                ) : null}
                {inline.includes(input) ? (
                  <RequestField
                    key={source?.id ?? ""}
                    placeholder={source?.referencePlaceholder ?? input.placeholder}
                    defaultValue={secretRequestText(draft, input)}
                    editable={!submitting}
                    onChange={(text) => {
                      const set = source === null ? setValues : setReferences;
                      set((current) => ({ ...current, [input.key]: text }));
                      setError(null);
                    }}
                  />
                ) : null}
                {error?.key === input.key ? <RequestError message={error.message} /> : null}
              </View>
            );
          })}
      {error?.key === undefined ? <RequestError message={error?.message ?? null} /> : null}
      {prompted.length > 0 ? (
        <Button
          label={multiple ? m(msg("Enter values securely")) : m(msg("Enter securely"))}
          icon="lock"
          tone="primary"
          fullWidth
          disabled={submitting || !inline.every(isReady)}
          onPress={() => void save()}
        />
      ) : (
        <Button
          label={m(msg("Save securely"))}
          tone="primary"
          fullWidth
          disabled={submitting || !isSecretRequestFilled(draft, inputs)}
          onPress={() => void save()}
        />
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          layout={{ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="checkmark.shield" size={13} color={theme.iconSubtle} />
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
            {privacyLabel}
          </Text>
          <MenuOverlay
            items={[]}
            onSelect={() => {}}
            accessibilityTitle={privacyLabel}
            onPress={() => alert(alertTitle, privacyNote)}
          />
        </View>
        <Button
          label={m(msg({ context: "verb, refuses the secret request" })`Decline`)}
          tone="text"
          compact
          disabled={submitting}
          onPress={() => void guarded(() => send({ type: "decline" }))}
        />
      </View>
    </Card>
  );
}

const FEEDBACK_TITLE = msg("Feedback for the T3 team");

function FeedbackRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  const [open, setOpen] = useState(false);
  if (item.type !== "feedback_request") return null;
  const display = feedbackRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingFeedbackRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <View layout={{ gap: 8 }}>
      <RequestOutcome
        icon={
          display.kind === "pending-elsewhere"
            ? "lock"
            : display.outcome === "sent"
              ? "checkmark"
              : "minus"
        }
        label={`${m(FEEDBACK_TITLE)} · ${display.label}`}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
          <FeedbackPreview preview={item.preview} />
        </View>
      ) : null}
    </View>
  );
}

function PendingFeedbackRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: FeedbackRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canAnswer = useAtomValue(
    serverEnvironment.answerFeedbackRequest.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [includeConversation, setIncludeConversation] = useState(false);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const disabled = submitting || !canAnswer;

  const send = async (reply: "send" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerFeedbackRequest,
      {
        environmentId: props.environmentId,
        input: {
          threadId: props.item.threadId,
          turnItemId: props.item.id,
          answer: reply,
          includeConversation,
        },
      },
      { reportFailure: false },
    ).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(feedbackRequestFailureMessage(squashAtomCommandFailure(result), mNow));
  };

  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Send this report to the T3 team?"))}
        </Text>
        <RequestNote>
          {m(
            msg(
              "This is everything that leaves your machine. Nothing is sent unless you tap Send.",
            ),
          )}
        </RequestNote>
      </View>
      {props.item.conversationTrace !== undefined ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={14} color={theme.foreground}>
              {m(msg("Include the conversation"))}
            </Text>
            <RequestNote>{feedbackConversationHint(props.item.conversationTrace, m)}</RequestNote>
          </View>
          <Switch
            value={includeConversation}
            disabled={disabled}
            accessibilityTitle={m(msg("Include the conversation"))}
            onChange={setIncludeConversation}
          />
        </View>
      ) : null}
      <FeedbackPreview preview={feedbackCardPreview(props.item, includeConversation)} />
      {error !== null ? (
        <RequestError message={error} />
      ) : !canAnswer ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can send or decline it."))}
        </RequestNote>
      ) : null}
      <Button
        label={m(msg("Send"))}
        tone="primary"
        fullWidth
        disabled={disabled}
        onPress={() => void send("send")}
      />
      <Button
        label={m(msg("Don't send"))}
        tone="text"
        fullWidth
        disabled={disabled}
        onPress={() => void send("decline")}
      />
    </Card>
  );
}

function FeedbackPreview(props: { readonly preview: AgentFeedbackPreview }) {
  const theme = useTheme();
  const m = useMessages();
  const { preview } = props;
  const [outlineOpen, setOutlineOpen] = useState(false);
  return (
    <View layout={{ gap: 8 }}>
      {feedbackPreviewFields(preview, m).map((field) => (
        <View key={field.label} layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.muted}>
            {field.label}
          </Text>
          <Text fontSize={14} lineHeight={20} color={theme.foreground}>
            {field.value}
          </Text>
        </View>
      ))}
      {preview.trace !== null ? (
        <View layout={{ gap: 4 }}>
          <Pressable onPress={() => setOutlineOpen((value) => !value)}>
            <Text fontSize={12} color={theme.muted}>
              {`${feedbackTraceSummary(preview.trace, m)} · ${outlineOpen ? m(msg("Hide")) : m(msg("Show"))}`}
            </Text>
          </Pressable>
          {outlineOpen
            ? feedbackTraceLines(preview.trace, m).map((entry) => (
                <View key={entry.key} layout={{ gap: 2 }}>
                  <Text fontSize={12} color={theme.muted}>
                    {entry.line}
                  </Text>
                  {entry.text !== undefined ? (
                    <Text fontSize={12} color={theme.foreground}>
                      {entry.text}
                    </Text>
                  ) : null}
                </View>
              ))
            : null}
        </View>
      ) : null}
    </View>
  );
}
