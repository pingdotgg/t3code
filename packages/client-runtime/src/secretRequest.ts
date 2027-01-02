import { errorDisplayMessage } from "./errors/translatable.ts";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { SecretReference, type SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  secretRequestPageUrl,
  type SecretRequestAnswerInput,
} from "@t3tools/contracts/secretRequest";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import {
  formatComposerContextHref,
  markdownLinkExclusionRanges,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

export const secretRequestPrivacyLabel = (
  item: Pick<SecretRequestItem, "delivery">,
  resolve: M = mSource,
) =>
  item.delivery === "file"
    ? resolve(msg("Agent access for 24h"))
    : resolve(msg("Hidden from agent"));

/** A `file` request lets the agent's commands read the value, so its card must not promise more. */
export const secretRequestPrivacyNote = (
  item: Pick<SecretRequestItem, "delivery" | "fields">,
  resolve: M = mSource,
) =>
  item.delivery !== "file"
    ? resolve(msg("Stored securely, never shown to the agent"))
    : item.fields === undefined
      ? resolve(
          msg("Kept out of chat, in a private file this agent's commands can read for 24 hours"),
        )
      : resolve(
          msg("Kept out of chat, in private files this agent's commands can read for 24 hours"),
        );
const SECRET_REQUEST_DEFAULT_PLACEHOLDER = msg("Paste the secret");

export interface SecretRequestInput {
  /** Key in the card's values: the field name, or "" for a request without fields. */
  readonly key: string;
  readonly label: string;
  /** Read from the agent's own words: "(optional)" would count towards the interface language. */
  readonly labelDirection: TextDirection | undefined;
  readonly placeholder: string;
  /** Masked, with a toggle to show it. */
  readonly secret: boolean;
  /** May be left empty. */
  readonly optional: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
  resolve: M = mSource,
): ReadonlyArray<SecretRequestInput> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        labelDirection: textDirection(item.label),
        placeholder: item.placeholder ?? resolve(SECRET_REQUEST_DEFAULT_PLACEHOLDER),
        secret: true,
        optional: false,
      },
    ];
  }
  return item.fields.map((field) => {
    const optional = field.optional === true;
    return {
      key: field.name,
      label: optional ? resolve(msg`${{ label: field.label }} (optional)`) : field.label,
      labelDirection: textDirection(field.label),
      placeholder: field.placeholder ?? "",
      secret: field.secret !== false,
      optional,
    };
  });
}

// Backticks, <angle brackets> and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])+)/giu;
/** Drops trailing sentence punctuation; a `)` stays when the link opened a matching `(`. */
function trimPunctuation(link: string): string {
  let end = link.length;
  let extraClosers = 0;
  for (const char of link) {
    if (char === "(") extraClosers -= 1;
    if (char === ")") extraClosers += 1;
  }
  while (end > 0 && ".,;:!?)".includes(link[end - 1]!)) {
    if (link[end - 1] === ")") {
      if (extraClosers <= 0) break;
      extraClosers -= 1;
    }
    end -= 1;
  }
  return link.slice(0, end);
}

/** Drops a closing `*` or `_` run only when the same run opened emphasis before the link and is still open. */
function trimEmphasis(link: string, before: string) {
  const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
  if (run === undefined) return link;
  const escaped = run.replaceAll("*", "\\*");
  // Nested emphasis (`**_url_**`) opens one run right after another.
  const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(-1);
  if (opener === undefined) return link;
  const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
    before.slice(opener.index + opener[0].length),
  );
  return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

function reasonLinks(reason: string) {
  return Array.from(reason.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    const start = match.index;
    let link = ticked ?? angled ?? target ?? "";
    if (bare !== undefined) {
      const before = reason.slice(0, start);
      link = trimPunctuation(bare);
      for (
        let next = trimEmphasis(link, before);
        next !== link;
        next = trimEmphasis(link, before)
      ) {
        link = next;
      }
    }
    const end = start + (bare === undefined ? match[0].length : link.length);
    return { start, end, href: secretRequestPageUrl(link)?.href ?? link, target };
  });
}

function requestLink(url: string | undefined, links: ReturnType<typeof reasonLinks>) {
  const first = links[0]?.href;
  const raw = url ?? (links.every((link) => link.href === first) ? first : undefined);
  const page = raw === undefined ? null : secretRequestPageUrl(raw);
  return page === null ? null : { href: page.href, host: page.host };
}

export function secretRequestLink(item: Pick<SecretRequestItem, "url" | "reason">) {
  return requestLink(item.url, item.url === undefined ? reasonLinks(item.reason) : []);
}

/** Every distinct link a reason shows, in order. */
export function secretRequestReasonLinks(reason: string): ReadonlyArray<string> {
  return [...new Set(reasonLinks(reason).map((link) => link.href))];
}

/** Match normalized destinations, but split at the original spelling in the reason. */
export function secretRequestReasonParts(item: Pick<SecretRequestItem, "url" | "reason">) {
  const reason = item.reason.trim();
  const links = reasonLinks(reason);
  const link = requestLink(item.url, links);
  if (link === null) return { before: reason, link, after: "" };
  const span = links.find(({ href, end }) => href === link.href && !reason.startsWith("](", end));
  if (span === undefined) return { before: reason === "" ? "" : reason + " ", link, after: "" };
  const after = reason.slice(span.end);
  const before = reason.slice(0, span.start);
  if (span.target !== undefined) {
    const open = before.lastIndexOf("[");
    if (open !== -1) {
      const label = before.slice(open + 1);
      const prefix = before.slice(0, open);
      return label &&
        label.toLowerCase() !== link.host &&
        secretRequestPageUrl(label)?.href !== link.href
        ? { before: prefix + label + " (", link, after: ")" + after }
        : { before: prefix, link, after };
    }
  }
  return { before, link, after };
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local"
        ? PENDING_DISPLAY
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label: resolve(msg("Saved securely and kept private")),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

/** A configured secret provider a pending card can read its answer from. */
export interface SecretRequestSource {
  readonly id: SecretProviderId;
  readonly label: string;
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

// Secret provider packages author this text in English; the same English, translatable here.
const INVALID_REFERENCE_MESSAGES: ReadonlyMap<string, string | Msg> = new Map([
  [
    "Use a 1Password reference like op://vault/item/field.",
    msg`Use a 1Password reference like ${{ example: "op://vault/item/field" }}.`,
  ],
]);

/** A secret provider's `invalidReferenceMessage` in the UI language when it is a known one. */
export function invalidSecretReferenceText(message: string, resolve: M = mSource): string {
  const translated = INVALID_REFERENCE_MESSAGES.get(message);
  return translated === undefined ? message : resolve(translated);
}
const decodeConfigByKind = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/** Providers this build cannot read are left out. */
export function configuredSecretSources(
  providers: ServerSettings["secretProviders"],
  resolve: M = mSource,
): ReadonlyArray<SecretRequestSource> {
  return (Object.keys(providers) as Array<SecretProviderId>).flatMap((id) => {
    const provider = providers[id];
    const definition =
      provider === undefined ? undefined : builtInSecretProviderDefinitions.find(provider.kind);
    if (
      provider === undefined ||
      definition === undefined ||
      decodeConfigByKind.get(definition.kind)?.(provider.config)._tag !== "Some"
    ) {
      return [];
    }
    return [
      {
        id,
        label: provider.label,
        isReference: definition.isReference,
        referencePlaceholder: definition.referencePlaceholder,
        invalidReferenceMessage: invalidSecretReferenceText(
          definition.invalidReferenceMessage,
          resolve,
        ),
      },
    ];
  });
}

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** An entered reference without the quotes 1Password's "Copy Secret Reference" puts around it. */
export const secretReferenceText = (text: string): string => text.trim().replace(/^"(.*)"$/, "$1");

/** The reference `text` names, or undefined when it is not `source`'s syntax. */
export function secretRequestReference(
  source: SecretRequestSource,
  text: string,
): SecretReference | undefined {
  const decoded = decodeSecretReference({
    provider: source.id,
    reference: secretReferenceText(text),
  });
  return Option.isSome(decoded) && source.isReference(decoded.value.reference)
    ? decoded.value
    : undefined;
}

/** Whether a setting on this environment can name a secret provider reference instead of a value. */
export const supportsSecretReferences = (
  config: Pick<ServerConfig, "featureFlags" | "secretReferences"> | null | undefined,
): boolean => config?.featureFlags?.secretProviders === true && config.secretReferences === true;

/** Whether this request's card can be answered from a secret provider on this environment. */
export const supportsSecretRequestReferences = (
  config:
    | Pick<
        ServerConfig,
        "featureFlags" | "secretRequestReferences" | "secretRequestFieldReferences"
      >
    | null
    | undefined,
  item: Pick<SecretRequestItem, "fields">,
): boolean =>
  config?.featureFlags?.secretProviders === true &&
  (item.fields === undefined
    ? config.secretRequestReferences === true
    : config.secretRequestFieldReferences === true &&
      item.fields.some((field) => field.secret !== false));

/** Sources a secret setting can pick; a saved reference whose provider is gone keeps its own entry. */
export function settingSecretSources(
  config: Pick<ServerConfig, "featureFlags" | "secretReferences" | "settings"> | null | undefined,
  saved: string | SecretReference | undefined,
  resolve: M = mSource,
): ReadonlyArray<SecretRequestSource> {
  const sources =
    config && supportsSecretReferences(config)
      ? configuredSecretSources(config.settings.secretProviders, resolve)
      : [];
  if (!isSecretReference(saved) || sources.some((source) => source.id === saved.provider)) {
    return sources;
  }
  return [
    ...sources,
    {
      id: saved.provider,
      label: saved.provider,
      isReference: () => true,
      referencePlaceholder: "",
      invalidReferenceMessage: resolve(msg("Enter a valid secret reference.")),
    },
  ];
}

/** A secret setting's form. A stored value never fills it: the client does not have one. */
export interface SecretSettingDraft {
  /** Null types the value in directly. */
  readonly sourceId: SecretProviderId | null;
  readonly text: string;
}

export const secretSettingDraft = (
  saved: string | SecretReference | undefined,
): SecretSettingDraft =>
  isSecretReference(saved)
    ? { sourceId: saved.provider, text: saved.reference }
    : { sourceId: null, text: "" };

/** Nothing was typed, so a stored value stays. Only spaces count as nothing. */
export const isBlankSecretDraft = (draft: SecretSettingDraft): boolean =>
  draft.sourceId === null && draft.text.trim() === "";

/** What the draft saves, or undefined when its text is not the picked source's syntax. */
export function secretSettingDraftValue(
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
): string | SecretReference | undefined {
  if (draft.sourceId === null) return draft.text;
  const source = sources.find((candidate) => candidate.id === draft.sourceId);
  return source && secretRequestReference(source, draft.text);
}

interface SavedSecret {
  readonly url: string;
  readonly secret: SettingsSecretValue;
}

/** What a form sends for an entry's secret, which is bound to the entry's address. */
export interface SecretForUrl {
  readonly value: SettingsSecretValue;
  /** A stored value is kept unless another is entered. */
  readonly stored: boolean;
  /** A secret is saved for another address, so it isn't sent to this one. */
  readonly leftBehind: boolean;
  /** `entered` is the saved reference, which the server would clear. */
  readonly refused: boolean;
}

/**
 * The secret to send when an entry is saved with `url`, given what was entered in its form. The
 * server sends a saved secret only to the address it was saved for and clears it when that
 * changes, so the form asks again instead of losing it silently.
 */
export function secretForUrl(
  saved: SavedSecret | null,
  url: string,
  entered: SettingsSecretValue,
): SecretForUrl {
  const moved = saved !== null && saved.url !== url;
  // A stored value arrives as a marker, and sending the marker back keeps it.
  const kept = saved !== null && !moved && typeof saved.secret === "string" ? saved.secret : "";
  return {
    value: entered === "" ? kept : entered,
    stored: kept !== "",
    leftBehind: moved && saved.secret !== "",
    refused:
      moved &&
      isSecretReference(entered) &&
      isSecretReference(saved.secret) &&
      entered.provider === saved.secret.provider &&
      entered.reference === saved.secret.reference,
  };
}

/**
 * `secretForUrl` for a form that saves to several environments. It can't show the reference each
 * one has, so entering nothing keeps that too.
 */
export const secretForUrlOrSaved = (
  saved: SavedSecret | null,
  url: string,
  entered: SettingsSecretValue,
): SecretForUrl =>
  secretForUrl(saved, url, entered === "" && saved?.url === url ? saved.secret : entered);

/** A card value by input key. Own keys only: a field may be named `constructor`. */
export const secretRequestValue = (values: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(values, key) ? (values[key] ?? "") : "";

/** What a card holds, by `SecretRequestInput.key`. */
export interface SecretRequestDraft {
  readonly values: Readonly<Record<string, string>>;
  /** Secret inputs read from a provider; every other input is typed. */
  readonly sources?: Readonly<Record<string, SecretRequestSource>>;
  /** Kept apart from `values`, so a typed secret never shows in a reference's place. */
  readonly references?: Readonly<Record<string, string>>;
}

/** The sources picked on a card, without those whose provider is gone. */
export const pickedSecretSources = (
  picked: Readonly<Record<string, SecretProviderId | null>>,
  sources: ReadonlyArray<SecretRequestSource>,
): Readonly<Record<string, SecretRequestSource>> =>
  Object.fromEntries(
    Object.entries(picked).flatMap(([key, id]) => {
      const source = sources.find((candidate) => candidate.id === id);
      return source === undefined ? [] : [[key, source] as const];
    }),
  );

/** Where an input's text is read from, or null when it is typed. */
export const secretRequestSource = (
  draft: SecretRequestDraft,
  input: Pick<SecretRequestInput, "key" | "secret">,
): SecretRequestSource | null =>
  input.secret && draft.sources !== undefined && Object.hasOwn(draft.sources, input.key)
    ? (draft.sources[input.key] ?? null)
    : null;

export type SecretRequestReply =
  | ({ readonly type: "save" } & SecretRequestDraft)
  | { readonly type: "decline" };

/** The text an input shows and sends. */
export const secretRequestText = (
  draft: SecretRequestDraft,
  input: Pick<SecretRequestInput, "key" | "secret">,
) =>
  secretRequestValue(
    secretRequestSource(draft, input) === null ? draft.values : (draft.references ?? {}),
    input.key,
  );

/** Whether every required input (and at least one) has text; a reference's syntax is not checked. */
export function isSecretRequestFilled(
  draft: SecretRequestDraft,
  inputs: ReadonlyArray<SecretRequestInput>,
): boolean {
  const filled = (input: SecretRequestInput) => secretRequestText(draft, input).trim() !== "";
  return inputs.some(filled) && inputs.every((input) => input.optional || filled(input));
}

/** Why a card was not saved, and the input at fault when there is one. */
export interface SecretRequestProblem {
  readonly message: string;
  readonly key?: string;
}

/** The first reference that is not its source's syntax. */
export function secretRequestInvalidReference(
  draft: SecretRequestDraft,
  inputs: ReadonlyArray<SecretRequestInput>,
): SecretRequestProblem | null {
  for (const input of inputs) {
    const source = secretRequestSource(draft, input);
    const text = secretRequestText(draft, input);
    if (source && text.trim() !== "" && secretRequestReference(source, text) === undefined) {
      return { message: source.invalidReferenceMessage, key: input.key };
    }
  }
  return null;
}

/** Null until the card is filled, or while a reference is not its source's syntax. */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "label" | "placeholder" | "fields">,
  answer: SecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer: { type: "decline" } };
  const inputs = secretRequestInputs(item);
  if (!isSecretRequestFilled(answer, inputs)) return null;
  const typed: Array<readonly [string, string]> = [];
  const named: Array<readonly [string, SecretReference]> = [];
  for (const input of inputs) {
    const text = secretRequestText(answer, input).trim();
    if (text === "") continue;
    const source = secretRequestSource(answer, input);
    if (source === null) {
      typed.push([input.key, text]);
      continue;
    }
    const reference = secretRequestReference(source, text);
    if (reference === undefined) return null;
    named.push([input.key, reference]);
  }
  const reference = named[0]?.[1];
  if (item.fields === undefined) {
    return reference === undefined
      ? { ...base, answer: { type: "save", secret: typed[0]?.[1] ?? "" } }
      : { ...base, answer: { type: "reference", reference } };
  }
  const values = Object.fromEntries(typed);
  // Optional secrets can all be left empty, and then there is nothing to read.
  return reference === undefined
    ? { ...base, answer: { type: "save", values } }
    : { ...base, answer: { type: "reference", references: Object.fromEntries(named), values } };
}

const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/**
 * Only known server errors pass their message through: anything else (transport or encoding
 * failures) gets the generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown, resolve: M = mSource): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}

/** `secretRequestFailureMessage` with the input whose reference could not be read. */
export function secretRequestProblem(
  failure: unknown,
  inputs: ReadonlyArray<SecretRequestInput>,
  resolve: M = mSource,
): SecretRequestProblem {
  const message = secretRequestFailureMessage(failure, resolve);
  const label =
    typeof failure === "object" && failure !== null && "field" in failure
      ? failure.field
      : undefined;
  const input = inputs.find((candidate) => candidate.secret && candidate.label === label);
  return input === undefined ? { message } : { message, key: input.key };
}

interface PastedKeyShape {
  readonly name: string;
  /** Group 1 is the documented prefix; group 2, if any, is the random part. */
  readonly pattern: RegExp;
  /** The random part's alphabet, checked so camelCase names and readable slugs don't match. */
  readonly body: "alnum" | "letters" | null;
}

// Whole-token matches on documented prefixes and lengths only: a false positive interrupts an
// ordinary paste, so an unlisted key shape is left alone.
const PASTED_KEY_SHAPES: ReadonlyArray<PastedKeyShape> = [
  { name: "OPENROUTER_API_KEY", pattern: /^(sk-or-v1-)[0-9a-f]{64}$/, body: null },
  {
    name: "ANTHROPIC_API_KEY",
    pattern: /^(sk-ant-(?:api03|admin01)-)([A-Za-z0-9_-]{93})AA$/,
    body: "alnum",
  },
  {
    name: "CLAUDE_CODE_OAUTH_TOKEN",
    pattern: /^(sk-ant-oat01-)[A-Za-z0-9_-]{80,120}$/,
    body: "alnum",
  },
  {
    name: "OPENAI_API_KEY",
    pattern:
      /^(sk-(?:proj|svcacct|admin)-)(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})$/,
    body: "alnum",
  },
  {
    name: "OPENAI_API_KEY",
    pattern: /^(sk-)[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}$/,
    body: "alnum",
  },
  { name: "GITHUB_TOKEN", pattern: /^(gh[pousr]_)[A-Za-z0-9]{36}$/, body: "alnum" },
  {
    name: "GITHUB_TOKEN",
    pattern: /^(github_pat_)[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/,
    body: "alnum",
  },
  { name: "GOOGLE_API_KEY", pattern: /^(AIza)[0-9A-Za-z_-]{35}$/, body: "alnum" },
  { name: "GROQ_API_KEY", pattern: /^(gsk_)[A-Za-z0-9]{52}$/, body: "alnum" },
  { name: "XAI_API_KEY", pattern: /^(xai-)[A-Za-z0-9]{80}$/, body: "alnum" },
  { name: "HF_TOKEN", pattern: /^(hf_)[A-Za-z]{34}$/, body: "letters" },
  { name: "PERPLEXITY_API_KEY", pattern: /^(pplx-)[A-Za-z0-9]{48}$/, body: "alnum" },
  { name: "REPLICATE_API_TOKEN", pattern: /^(r8_)[A-Za-z0-9]{37}$/, body: "alnum" },
  {
    name: "STRIPE_SECRET_KEY",
    pattern: /^((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{24,247}$/,
    body: "alnum",
  },
  { name: "NPM_TOKEN", pattern: /^(npm_)[A-Za-z0-9]{36}$/, body: "alnum" },
  { name: "LINEAR_API_KEY", pattern: /^(lin_api_)[A-Za-z0-9]{40}$/, body: "alnum" },
  {
    name: "SENDGRID_API_KEY",
    pattern: /^(SG\.)[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/,
    body: "alnum",
  },
  {
    name: "SLACK_TOKEN",
    pattern: /^(xox[bp]-)\d{6,}-\d{6,}(?:-\d{6,})?-[A-Za-z0-9]{24,64}$/,
    body: null,
  },
];

// Build tools ship variables with these prefixes to the browser, so a NAME=value line using one
// holds a value its owner already publishes.
const PUBLIC_ENV_PREFIXES = [
  "NEXT_PUBLIC_",
  "NUXT_PUBLIC_",
  "EXPO_PUBLIC_",
  "PUBLIC_",
  "VITE_",
  "REACT_APP_",
  "VUE_APP_",
  "GATSBY_",
  "STORYBOOK_",
];

const PASTED_ASSIGNMENT =
  /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,63})[ \t]*=[ \t]*(["']?)([^\s"'#]+)\2(?:[ \t]*#.*)?$/;

export interface PastedSecret {
  /** The key alone, without a `NAME=` the paste carried. */
  readonly value: string;
  /** The paste's own name, or one guessed from the key's shape. */
  readonly name: string;
}

// Random bodies have both cases with two capitals in a row somewhere (and a digit, when the
// alphabet has digits); camelCase names and Title-Case slugs almost never do.
function looksRandom(body: string, alphabet: "alnum" | "letters") {
  return /[a-z]/.test(body) && /[A-Z]{2}/.test(body) && (alphabet === "letters" || /\d/.test(body));
}

function matchPastedKey(value: string) {
  for (const shape of PASTED_KEY_SHAPES) {
    const match = shape.pattern.exec(value);
    if (match === null) continue;
    const prefix = match[1] ?? "";
    const body = match[2] ?? value.slice(prefix.length);
    if (shape.body !== null && !looksRandom(body, shape.body)) return null;
    return shape.name;
  }
  return null;
}

/** The key when the whole paste is one known API key shape, optionally as a single `NAME=value`. */
export function detectPastedSecret(text: string): PastedSecret | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  const assignment = PASTED_ASSIGNMENT.exec(trimmed);
  const assigned = assignment?.[1]?.toUpperCase();
  if (assigned !== undefined && PUBLIC_ENV_PREFIXES.some((prefix) => assigned.startsWith(prefix))) {
    return null;
  }
  const value = assignment?.[3] ?? trimmed;
  const name = matchPastedKey(value);
  if (name === null) return null;
  return { value, name: assignment?.[1] ?? name };
}

/** Keep detected lines out of draft text, retaining each original for an explicit plain paste. */
export function detectPastedSecrets(text: string, formatted = text) {
  // Link restoration preserves line breaks. Detect on plain labels and retain formatting only on other lines.
  const lines = formatted === text ? null : formatted.split(/\r\n?|\n/);
  let index = 0;
  const secrets: Array<PastedSecret & { text: string }> = [];
  const remaining = text.replace(
    /([^\r\n]*)(\r\n?|\n|$)/g,
    (whole, line: string, ending: string) => {
      const restored = lines?.[index++];
      const secret = detectPastedSecret(line);
      if (!secret) return restored === undefined ? whole : restored + ending;
      secrets.push({ ...secret, text: line });
      return "";
    },
  );
  return secrets.length === 0 ? null : { secrets, text: remaining.trim() ? remaining : "" };
}

/** A key name must work as an env var and must not itself look like a key. */
export function pastedSecretNameProblem(name: string, taken: readonly string[]) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || detectPastedSecret(name)) return "invalid";
  return taken.includes(name) ? "taken" : null;
}

/** `name`, or `name_2`, `name_3`… trimmed to stay within the 64 characters a reference allows. */
export function uniquePastedSecretName(name: string, taken: ReadonlySet<string>) {
  let candidate = name;
  for (let index = 2; taken.has(candidate); index += 1) {
    const suffix = `_${index}`;
    candidate = name.slice(0, 64 - suffix.length) + suffix;
  }
  return candidate;
}

/** What `secrets.storePasted` saves: a typed key, or one read through a secret provider. */
export type PastedSecretSource =
  | { readonly value: string }
  | { readonly reference: SecretReference };

/** What the message carries in place of a stored key; the file path is all the agent needs. */
export const pastedSecretReference = (name: string, file: string) =>
  `${name} (saved in \`${file}\`; read it inside commands and never print it)`;

const PASTED_SECRET_REFERENCE_FILE =
  /\b([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in `([^`\r\n]+[\\/]secrets[\\/]files[\\/][0-9a-f]{32})`; read it inside commands and never print it\)/g;

export function pastedSecretReferenceFiles(text: string) {
  if (!text.includes("never print it)")) return [];
  return Array.from(text.matchAll(PASTED_SECRET_REFERENCE_FILE), (match) => ({
    name: match[1]!,
    file: match[2]!,
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * A sent message's display copy: each saved-key reference becomes a `secret` context link named
 * by its key, whose id indexes `secrets`. Only display copies change; the prompt keeps the path.
 */
export function linkPastedSecretReferences(text: string) {
  const secrets = pastedSecretReferenceFiles(text);
  if (secrets.length === 0) return { text, secrets };
  const excluded = markdownLinkExclusionRanges(text);
  let linked = text;
  for (let index = secrets.length - 1; index >= 0; index--) {
    const { name, start, end } = secrets[index]!;
    if (excluded.some((range) => range.start <= start && start < range.end)) continue;
    const href = formatComposerContextHref("secret", toComposerContextId(String(index)));
    linked = linked.slice(0, start) + `[${name}](${href})` + linked.slice(end);
  }
  return { text: linked, secrets };
}

// The shortest recognized key is longer than this, so typing never pays for detection.
const PASTED_SECRET_MIN_INSERT = 20;

/**
 * The recognized keys one edit inserted, for editors that report a paste only as a text change.
 * `start`/`end` bound the inserted text in `next`; `text` is what stays once the keys come out.
 */
export function pastedSecretsInEdit(previous: string, next: string) {
  if (next.length < PASTED_SECRET_MIN_INSERT) return null;
  let prefix = 0;
  while (prefix < previous.length && previous[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  // A replaced selection counts what was inserted, not how much the text grew.
  if (next.length - suffix - prefix < PASTED_SECRET_MIN_INSERT) return null;
  // Keys are whole tokens; an insert sharing letters with its neighbours must not lose them.
  const word = (index: number) => index >= 0 && index < next.length && !/\s/u.test(next[index]!);
  let start = prefix;
  let end = next.length - suffix;
  if (word(start)) while (word(start - 1)) start -= 1;
  if (word(end - 1)) while (word(end)) end += 1;
  const paste = detectPastedSecrets(next.slice(start, end));
  return paste === null ? null : { start, end, ...paste };
}

/**
 * The draft without any copy of a paste's keys, or null when one of them is not in it or is part
 * of other text. `next` is the draft right after the paste; `text` is the draft now, which may
 * have changed since.
 */
export function removePastedSecrets(
  text: string,
  next: string,
  paste: NonNullable<ReturnType<typeof pastedSecretsInEdit>>,
) {
  // Whole tokens only: a key can be the start of a longer one.
  const find = (draft: string, part: string, from = 0): number => {
    const index = draft.indexOf(part, from);
    const joined = [index, index + part.length].some((edge) =>
      /\S{2}/.test(draft.slice(Math.max(0, edge - 1), edge + 1)),
    );
    return index >= 0 && joined ? find(draft, part, index + 1) : index;
  };
  const parts = paste.secrets.map((secret) => [secret.text.trim(), secret.value]);
  // Checked before anything comes out: a longer key must not stand in for a deleted one.
  if (!parts.every((own) => own.some((part) => find(text, part) >= 0))) return null;
  const pasted = next.slice(paste.start, paste.end);
  const at = text === next ? paste.start : find(text, pasted);
  let caret = at < 0 ? -1 : at + paste.text.length;
  let rest = at < 0 ? text : text.slice(0, at) + paste.text + text.slice(at + pasted.length);
  for (const part of parts.flat()) {
    for (let index = find(rest, part); index >= 0; index = find(rest, part)) {
      rest = rest.slice(0, index) + rest.slice(index + part.length);
      if (caret < 0) caret = index;
      else if (caret > index) caret = Math.max(index, caret - part.length);
    }
  }
  return paste.secrets.some((secret) => rest.includes(secret.value)) ? null : { text: rest, caret };
}
