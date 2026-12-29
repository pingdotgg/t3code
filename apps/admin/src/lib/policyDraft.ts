import { CABRICODE_POLICY_PROVIDERS } from "@t3tools/contracts/cabricodeAdmin";
import {
  ManagedPolicyClient,
  ManagedPolicyDocument,
  type ManagedPolicyLimits,
  type ManagedUpdatesMode,
} from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Limits that are on unless a policy turns them off. */
export type PolicyCapability = {
  [Key in keyof ManagedPolicyLimits]-?: NonNullable<ManagedPolicyLimits[Key]> extends boolean
    ? Key
    : never;
}[keyof ManagedPolicyLimits];

export interface PinDraft {
  readonly locked: boolean;
  readonly binaryPath: string;
  readonly launchArgs: string;
  readonly environment: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    readonly value: string;
  }>;
}

/** A policy as its form holds it: every field is there, filled in or not. */
export interface PolicyDraft {
  readonly organization: string;
  readonly supportUrl: string;
  /** Null for no limit. */
  readonly maxRuntimeMode: RuntimeMode | null;
  readonly clients: ReadonlyArray<ManagedPolicyClient>;
  readonly blocked: ReadonlyArray<PolicyCapability>;
  /** Not the same as every driver there is: a later version adds more. */
  readonly anyProvider: boolean;
  readonly allowedDrivers: ReadonlyArray<string>;
  readonly pins: Readonly<Record<string, PinDraft>>;
  readonly updatesMode: ManagedUpdatesMode;
  readonly feedUrl: string;
  readonly allowNightly: boolean;
  /** JSON, as typed. */
  readonly settings: string;
}

export const EMPTY_PIN: PinDraft = {
  locked: true,
  binaryPath: "",
  launchArgs: "",
  environment: [],
};

export const draftOf = (
  document: ManagedPolicyDocument | undefined,
  organizationName: string,
): PolicyDraft => {
  const { providers, updates, maxRuntimeMode, clients, ...capabilities } = document?.limits ?? {};
  return {
    organization: document?.organization ?? organizationName,
    supportUrl: document?.supportUrl ?? "",
    maxRuntimeMode: maxRuntimeMode ?? null,
    clients: clients ?? ManagedPolicyClient.literals,
    blocked: (Object.keys(capabilities) as Array<PolicyCapability>).filter(
      (key) => capabilities[key] === false,
    ),
    anyProvider: providers?.allowedDrivers === undefined,
    allowedDrivers:
      providers?.allowedDrivers ?? CABRICODE_POLICY_PROVIDERS.map(({ driver }) => driver),
    pins: Object.fromEntries(
      Object.entries(providers?.instances ?? {}).map(([driver, pin]) => [
        driver,
        {
          locked: pin.locked,
          binaryPath: pin.binaryPath ?? "",
          launchArgs: pin.launchArgs ?? "",
          environment: (pin.environment ?? []).map((variable, id) => ({ id, ...variable })),
        },
      ]),
    ),
    updatesMode: updates?.mode ?? "auto",
    feedUrl: updates?.feedUrl ?? "",
    allowNightly: updates?.allowNightly !== false,
    settings: document?.settings ? JSON.stringify(document.settings, null, 2) : "",
  };
};

/** `value` under `key`, unless there is nothing to say. */
const optional = <Key extends string, Value>(key: Key, value: Value) =>
  value === "" ||
  value === null ||
  value === undefined ||
  (typeof value === "object" && Object.keys(value).length === 0)
    ? {}
    : { [key]: value };

const decodeDocument = Schema.decodeUnknownResult(ManagedPolicyDocument, {
  // As machines do: a mistyped limit must not be published as no limit.
  onExcessProperty: "error",
});

/** The policy a draft stands for, or why no machine would take it. */
export const readDraft = (draft: PolicyDraft): Result.Result<ManagedPolicyDocument, string> => {
  if (draft.clients.length === 0) return Result.fail("Allow at least one kind of client.");
  if (!draft.anyProvider && draft.allowedDrivers.length === 0) {
    return Result.fail("Allow at least one provider.");
  }
  let settings: unknown;
  try {
    settings = draft.settings.trim() === "" ? undefined : JSON.parse(draft.settings);
  } catch (error) {
    return Result.fail(
      `The settings are not valid JSON: ${error instanceof Error ? error.message : "syntax error"}`,
    );
  }
  const updates = {
    mode: draft.updatesMode,
    ...optional("feedUrl", draft.feedUrl.trim()),
    ...(!draft.allowNightly && { allowNightly: false }),
  };
  const document = {
    schemaVersion: 1,
    organization: draft.organization.trim(),
    ...optional("supportUrl", draft.supportUrl.trim()),
    // Not `optional`: a list or a number has to be refused, not dropped.
    ...(settings !== undefined && { settings }),
    ...optional("limits", {
      ...optional("maxRuntimeMode", draft.maxRuntimeMode),
      ...(draft.clients.length < ManagedPolicyClient.literals.length && {
        clients: draft.clients,
      }),
      ...Object.fromEntries(draft.blocked.map((capability) => [capability, false])),
      ...optional("providers", {
        ...(!draft.anyProvider && { allowedDrivers: draft.allowedDrivers }),
        ...optional(
          "instances",
          Object.fromEntries(
            Object.entries(draft.pins).map(([driver, pin]) => [
              driver,
              {
                locked: pin.locked,
                ...optional("binaryPath", pin.binaryPath.trim()),
                ...optional("launchArgs", pin.launchArgs.trim()),
                ...optional(
                  "environment",
                  pin.environment.map(({ name, value }) => ({ name: name.trim(), value })),
                ),
              },
            ]),
          ),
        ),
      }),
      ...(Object.keys(updates).length > 1 || updates.mode === "off" ? { updates } : {}),
    }),
  };
  return Result.mapError(decodeDocument(document), (error) => error.message);
};
