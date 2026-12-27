import { BwsSecretProviderConfig } from "@t3tools/secret-provider-definitions/registry";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  SecretProviderKind,
  SecretProviderLabel,
  type SecretProviderConfig,
} from "@t3tools/contracts/settings";
import {
  OnePasswordSecretProviderConfig,
  type OnePasswordAccount,
} from "@t3tools/secret-provider-onepassword/shared/definition";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeBwsConfig = Schema.decodeUnknownOption(BwsSecretProviderConfig);
const validateBwsConfig = Schema.decodeOption(BwsSecretProviderConfig);
const decodeOnePasswordConfig = Schema.decodeUnknownOption(OnePasswordSecretProviderConfig);

export type ClassifiedSecretProvider =
  | { readonly kind: "bws"; readonly config: BwsSecretProviderConfig }
  | { readonly kind: "one_password"; readonly account: OnePasswordAccount }
  | { readonly kind: "unsupported" };

/** Unknown kinds and configs that no longer decode are shown read-only; removal stays available. */
export function classifySecretProvider(provider: SecretProviderConfig): ClassifiedSecretProvider {
  if (provider.kind === "bws") {
    const config = decodeBwsConfig(provider.config);
    return Option.isSome(config) ? { kind: "bws", config: config.value } : { kind: "unsupported" };
  }
  if (provider.kind !== "one_password") return { kind: "unsupported" };
  const decoded = decodeOnePasswordConfig(provider.config);
  return decoded._tag === "Some"
    ? { kind: "one_password", account: decoded.value.account }
    : { kind: "unsupported" };
}

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(
  existingIds: ReadonlySet<string>,
  name: string,
): SecretProviderId {
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? name : `${name}-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

export interface SecretProviderDraft {
  readonly name: string;
  readonly account: string;
  readonly kind?: "bws" | "one_password";
  readonly projectId?: string;
  readonly binaryPath?: string;
}

export function draftFromSecretProvider(provider: SecretProviderConfig): SecretProviderDraft {
  const classified = classifySecretProvider(provider);
  return {
    name: provider.label,
    account: classified.kind === "one_password" ? classified.account : "",
    ...(classified.kind === "bws" ? ({ kind: "bws", ...classified.config } as const) : {}),
  };
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

export type SecretProviderDraftIssues = {
  readonly [Field in keyof SecretProviderDraft]?: string;
};

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  emptyMessage: string,
): Result.Result<S["Type"], string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.fail(emptyMessage);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: MessageResolver = mSource,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const label = decodeField(SecretProviderLabel, draft.name, resolve(msg("Enter a name.")));
  const kind = draft.kind ?? "one_password";
  const account = decodeField(
    OnePasswordSecretProviderConfig.fields.account,
    draft.account,
    resolve(msg("Enter the 1Password account.")),
  );

  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = label.failure;
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id =
      secretProviderIdFromName(label.success) ??
      fallbackSecretProviderId(existingIds, kind === "bws" ? "bitwarden" : "one-password");
    if (existingIds.has(id)) nameIssue = resolve(msg("A secret provider with this name exists."));
  }

  if (kind === "bws") {
    const projectId = draft.projectId?.trim();
    const binaryPath = draft.binaryPath?.trim();
    const config = {
      ...(projectId ? { projectId } : {}),
      ...(binaryPath ? { binaryPath } : {}),
    };
    const decoded = validateBwsConfig(config);
    if (
      id === null ||
      nameIssue !== undefined ||
      Result.isFailure(label) ||
      Option.isNone(decoded)
    ) {
      return Result.fail({
        ...(nameIssue === undefined ? {} : { name: nameIssue }),
        ...(Option.isSome(decoded)
          ? {}
          : { projectId: resolve(msg("Enter a valid project UUID and CLI path.")) }),
      });
    }
    return Result.succeed({
      id,
      config: { kind: SecretProviderKind.make("bws"), label: label.success, config: decoded.value },
    });
  }

  if (
    id === null ||
    nameIssue !== undefined ||
    Result.isFailure(label) ||
    Result.isFailure(account)
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(Result.isFailure(account) ? { account: account.failure } : {}),
    });
  }
  return Result.succeed({
    id,
    config: {
      kind: SecretProviderKind.make("one_password"),
      label: label.success,
      config: { account: account.success },
    },
  });
}
