import { msg } from "gt-i18n";
import {
  sourceControlClients,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import { acceptsSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { isSecretSetting } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import type {
  AgentsHostCredentials,
  AgentsSourceControlAccount,
} from "../../domain/settings/AgentsSourceControlModel.ts";

export const sourceControlDefinition = (kind: string): SourceControlDefinition | undefined =>
  sourceControlClients.definitions.find((definition) => definition.kind === kind);

/** GitHub is offered unless turned off; every other host is offered once turned on. */
export const isOffered = (offered: Readonly<Record<string, boolean>>, kind: string) =>
  offered[kind] ?? kind === sourceControlClients.get(undefined).kind;

/** A saved literal (a redaction marker) or a secret reference both count as saved. */
export const hasToken = (token: unknown) =>
  typeof token === "string" ? token.length > 0 : token !== undefined && token !== null;

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<AgentsSourceControlAccount>;
  readonly environmentVariable: string | null;
}

/** Mirrors apps/web SourceControlAccountSettings.logic.ts. */
export function groupHostAccounts(
  accounts: ReadonlyArray<AgentsSourceControlAccount>,
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set(accounts.map((entry) => entry.host))];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: selectable.map((entry) => entry.account),
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

export function nextHostAccountChoices(
  current: AgentsHostCredentials["hosts"],
  host: string,
  change: { readonly enabled?: boolean; readonly account?: string | null },
): AgentsHostCredentials["hosts"] {
  const previous = current[host];
  const enabled = change.enabled ?? previous?.enabled ?? true;
  const account = change.account === undefined ? previous?.account : (change.account ?? undefined);
  const { [host]: _replaced, ...rest } = current;
  if (enabled && account === undefined) return rest;
  return { ...rest, [host]: { enabled, ...(account === undefined ? {} : { account }) } };
}

export interface HostSettingsField {
  readonly key: string;
  readonly label: string;
  readonly description: string | null;
  /** A link after the description, such as where to create the token the field takes. */
  readonly descriptionLink: { readonly label: string; readonly href: string } | null;
  readonly placeholder: string | null;
  readonly secret: boolean;
  /** The field can read a secret provider's reference instead of a typed value. */
  readonly acceptsReference: boolean;
}

function titleize(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

type Annotations = Readonly<Record<string, unknown>>;
const isDescriptionLink = Schema.is(Schema.Struct({ label: Schema.String, href: Schema.String }));
const annotationsOf = (schema: Schema.Top): Annotations =>
  ((Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema)) as
    | Annotations
    | undefined) ?? {};

/** The visible text and password fields of a host without `credentials`, in schema order. */
export function hostSettingsFields(
  definition: SourceControlDefinition | undefined,
): ReadonlyArray<HostSettingsField> {
  const schema = definition?.settings;
  if (!schema) return [];
  const order = (annotationsOf(schema)["providerSettingsFormSchema"] as Annotations | undefined)?.[
    "order"
  ];
  const ranks = new Map(
    (Array.isArray(order) ? order : []).map((key, index) => [String(key), index]),
  );
  return Object.keys(schema.fields)
    .map((key, index) => ({ key, rank: ranks.get(key) ?? ranks.size + index }))
    .toSorted((left, right) => left.rank - right.rank)
    .flatMap(({ key }): ReadonlyArray<HostSettingsField> => {
      const field = schema.fields[key]!;
      const annotations = annotationsOf(field);
      const form = (annotations["providerSettingsForm"] as Annotations | undefined) ?? {};
      if (form["hidden"] === true) return [];
      return [
        {
          key,
          label: typeof annotations["title"] === "string" ? annotations["title"] : titleize(key),
          description:
            typeof annotations["description"] === "string" ? annotations["description"] : null,
          descriptionLink: isDescriptionLink(form["descriptionLink"])
            ? { label: form["descriptionLink"].label, href: form["descriptionLink"].href }
            : null,
          placeholder: typeof form["placeholder"] === "string" ? form["placeholder"] : null,
          secret: isSecretSetting(field),
          acceptsReference: acceptsSecretReference(field),
        },
      ];
    });
}

export const WRITING_MODES: ReadonlyArray<{
  readonly value: "repo_conventions" | "conventional_commits" | "custom";
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "repo_conventions",
    label: msg("Repository conventions"),
    description: msg(
      "Commit messages and pull request titles and descriptions match each project's history.",
    ),
  },
  {
    value: "conventional_commits",
    label: msg("Conventional Commits"),
    description: msg(
      "Conventional Commit prefixes, with short pull request titles and descriptions.",
    ),
  },
  {
    value: "custom",
    label: msg("Custom instructions"),
    description: msg(
      "Your instructions shape commit messages and pull request titles and descriptions.",
    ),
  },
];

export const MERGE_METHODS: ReadonlyArray<{
  readonly value: "last" | "merge" | "squash" | "rebase";
  readonly label: string;
}> = [
  { value: "last", label: msg("Last selected") },
  { value: "merge", label: msg("Merge") },
  { value: "squash", label: msg("Squash and merge") },
  { value: "rebase", label: msg("Rebase and merge") },
];

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** apps/web's redactedPlaceholder: a stable stand-in for an account, shown blurred until revealed. */
export function redactedPlaceholder(value: string): string {
  let state = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    state ^= value.charCodeAt(index);
    state = Math.imul(state, 0x01000193);
  }
  const nextChar = () => {
    state = Math.imul(state ^ (state >>> 13), 0x85ebca6b);
    state = Math.imul(state ^ (state >>> 16), 0xc2b2ae35);
    return REDACTED_TEXT_ALPHABET[Math.abs(state) % REDACTED_TEXT_ALPHABET.length] ?? "x";
  };
  return Array.from(value, (char) =>
    char === "@" || char === "." || char === "-" || char === "_" ? char : nextChar(),
  ).join("");
}
