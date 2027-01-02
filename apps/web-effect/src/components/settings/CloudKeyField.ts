import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import { type SecretProviderId, SecretReference } from "@t3tools/contracts/secretReference";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";

import type { SecretSource } from "../../domain/settings/AgentsModel.ts";
import { Input } from "../../ui/index.ts";
import { SecretSourcePicker } from "./SecretSourceInput.ts";

// apps/web's key dialogs (ReadAloudKeyDialog, CloudVoiceConfiguration): the environment's key for
// a cloud speech provider, pasted, or read from one of its secret providers by reference.

const isApiKey = Schema.is(CloudSpeechApiKey);

/** A pasted key, or a reference to one in a secret provider. */
export const CloudKeyCredential = Schema.Union([Schema.Redacted(Schema.String), SecretReference]);
export type CloudKeyCredential = typeof CloudKeyCredential.Type;

/**
 * apps/web's SecretInput: masked with CSS instead of `type=password`, so browsers and password
 * managers do not offer to save an API key as a site password. The placeholder stays readable.
 */
export const SECRET_INPUT_CLASS =
  "[&:not(:placeholder-shown)]:[-webkit-text-security:disc] [&:not(:placeholder-shown)]:[text-security:disc]";

/** The draft as the key it saves: undefined while it is neither a key nor the source's reference. */
export function cloudKeyCredential(
  sources: ReadonlyArray<SecretSource>,
  sourceId: SecretProviderId | null,
  draft: Redacted.Redacted<string>,
  m: M,
) {
  const picked = sources.find((entry) => entry.id === sourceId);
  const source =
    picked === undefined ? undefined : configuredSecretSources({ [picked.id]: picked }, m)[0];
  const value = Redacted.value(draft);
  const typed = value.trim();
  const credential: CloudKeyCredential | undefined =
    sourceId !== null
      ? source && secretRequestReference(source, value)
      : isApiKey(typed)
        ? Redacted.make(typed)
        : undefined;
  const invalid =
    typed !== "" && credential === undefined
      ? (source?.invalidReferenceMessage ??
        m(msg("Enter an API key, not a URL or secret reference.")))
      : null;
  return { source, credential, typed: typed !== "", invalid };
}

/** Whether `credential` is the reference the environment already reads. */
export const sameReference = (
  credential: CloudKeyCredential | undefined,
  reference: SecretReference | null,
) =>
  credential !== undefined &&
  !Redacted.isRedacted(credential) &&
  reference !== null &&
  credential.provider === reference.provider &&
  credential.reference === reference.reference;

/**
 * The key field, with the source picker before it when the environment has secret providers.
 * `input` adds the dialog's own handlers to the field.
 */
export const CloudKeyField = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly id: string;
    readonly company: string;
    readonly sources: ReadonlyArray<SecretSource>;
    readonly sourceId: SecretProviderId | null;
    readonly referencePlaceholder: string | undefined;
    readonly draft: Redacted.Redacted<string>;
    readonly saved: boolean;
    readonly disabled: boolean;
    readonly m: M;
    readonly onDraft: (value: Redacted.Redacted<string>) => Msg;
    readonly onSource: (provider: SecretProviderId | null) => Msg;
    readonly input: (field: ReturnType<typeof Input<Msg>>) => ReturnType<typeof Input<Msg>>;
  },
) => {
  const { m, company } = options;
  const field = Input(h, {
    value: Redacted.value(options.draft),
    disabled: options.disabled,
    onUpdate: (value) => options.onDraft(Redacted.make(value)),
  })
    .attr("id", options.id)
    .attr("type", "text")
    .attr("autocomplete", "off")
    .attr("autocapitalize", "off")
    .attr("autocorrect", "off")
    .attr("spellcheck", "false")
    .attr("data-1p-ignore", "true")
    .attr("data-lpignore", "true")
    .attr("data-bwignore", "true");
  const input =
    options.sourceId !== null
      ? field
          .key(`reference-${options.sourceId}`)
          .attr("name", "reference")
          .attr("aria-label", m(msg`${{ company }} API key reference`))
          .attr("placeholder", options.referencePlaceholder)
      : field
          .key("key")
          .attr("name", "key")
          .attr("maxlength", "4096")
          .class(SECRET_INPUT_CLASS)
          .attr("aria-label", m(msg`${{ company }} API key`))
          .attr(
            "placeholder",
            options.saved
              ? m(msg("Stored secret, enter a new value to replace"))
              : m(msg("Enter API key")),
          );
  return h.div.class("flex min-w-0 items-start gap-2").children(
    options.sources.length > 0
      ? SecretSourcePicker(h, {
          key: "cloud-key-source",
          props: {
            sources: options.sources,
            label: m(msg`${{ company }} API key`),
            provider: options.sourceId,
            disabled: options.disabled,
          },
          onEmit: { ChangedProvider: ({ provider }) => options.onSource(provider) },
        })
      : null,
    h.div.class("min-w-0 flex-1").children(options.input(input)),
  );
};
