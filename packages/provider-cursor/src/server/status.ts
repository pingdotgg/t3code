import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import type { SDKModel, SDKUser } from "@cursor/sdk";
import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts/server";
import type { CursorSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { cursorSdkParameterPriority, cursorSdkProviderOptionId } from "./sdkModel.ts";
import {
  buildBooleanOptionDescriptor,
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as CursorSdkCatalog from "./CursorSdkCatalog.ts";
import packageJson from "../../package.json" with { type: "json" };

const CURSOR_PRESENTATION = {
  displayName: "Grok Build",
  supportsConversationRollback: true,
  showInteractionModeToggle: true,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const CURSOR_SLASH_COMMANDS = [
  COMPACT_SLASH_COMMAND,
  {
    name: "goal",
    description: "Set a goal Grok Build keeps working toward until it is done",
    input: { hint: "Objective, or pause, resume, clear" },
  },
];

const CURSOR_SDK_CATALOG_TIMEOUT_MS = 15_000;
const CURSOR_SDK_VERSION = packageJson.dependencies["@cursor/sdk"];

export const buildInitialCursorProviderSnapshot = Effect.fn(
  "CursorProviderStatus.buildInitialCursorProviderSnapshot",
)(function* (cursorSettings: CursorSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = getCursorFallbackModels(cursorSettings);

  if (!cursorSettings.enabled) {
    return buildServerProvider({
      presentation: CURSOR_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok Build is disabled in T3 Code settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: CURSOR_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: CURSOR_SLASH_COMMANDS,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Cursor SDK availability...",
    },
  });
});

function getCursorFallbackModels(
  cursorSettings: Pick<CursorSettings, "customModels">,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings([], cursorSettings.customModels, EMPTY_CAPABILITIES);
}

function toTitleCaseWords(value: string): string {
  const parts: Array<string> = [];
  for (const part of value.split(/[\s_-]+/g)) {
    if (part.length > 0) {
      parts.push(part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
    }
  }
  return parts.join(" ");
}

function cursorSdkDefaultParameterValue(model: SDKModel, parameterId: string): string | undefined {
  return model.variants
    ?.find((variant) => variant.isDefault)
    ?.params.find((parameter) => parameter.id === parameterId)?.value;
}

/**
 * Marks pairs of values that no variant combines, since variants list every combination a model
 * runs. A partial list, where a variant omits a parameter or never lists one of its values,
 * rules nothing out for that parameter.
 */
function withCursorOptionConflicts(
  model: SDKModel,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  const variants = (model.variants ?? []).map(
    (variant) =>
      new Map(
        variant.params.map(({ id, value }) => [cursorSdkProviderOptionId(id.trim()), value.trim()]),
      ),
  );
  const listing = (id: string, value: string | boolean) =>
    variants.filter((variant) => variant.get(id) === String(value));
  const values = (descriptor: ProviderOptionDescriptor): ReadonlyArray<string | boolean> =>
    descriptor.type === "boolean" ? [false, true] : descriptor.options.map(({ id }) => id);
  const complete = descriptors.filter(
    (descriptor) =>
      variants.every((variant) => variant.has(descriptor.id)) &&
      values(descriptor).every((value) => listing(descriptor.id, value).length > 0),
  );
  return descriptors.map((owner) => {
    if (owner.type !== "select" || !complete.includes(owner)) return owner;
    // Each pair is stored once, on its first select.
    const others = complete.filter(
      (other) => other.type === "boolean" || complete.indexOf(other) > complete.indexOf(owner),
    );
    return {
      ...owner,
      options: owner.options.map((choice) => {
        const withChoice = listing(owner.id, choice.id);
        const conflictsWith = others.flatMap((other) =>
          values(other)
            .filter(
              (value) => !withChoice.some((variant) => variant.get(other.id) === String(value)),
            )
            .map((value) => ({ id: other.id, value })),
        );
        return conflictsWith.length === 0 ? choice : { ...choice, conflictsWith };
      }),
    };
  });
}

export function buildCursorCapabilitiesFromSdkModel(model: SDKModel): ModelCapabilities {
  const seen = new Set<string>();
  const optionDescriptors: Array<ProviderOptionDescriptor> = [];
  const parameters = (model.parameters ?? [])
    .map((parameter, index) => ({ parameter, index }))
    .toSorted(
      (left, right) =>
        cursorSdkParameterPriority(left.parameter.id) -
          cursorSdkParameterPriority(right.parameter.id) || left.index - right.index,
    );
  for (const { parameter } of parameters) {
    const nativeId = parameter.id.trim();
    const id = cursorSdkProviderOptionId(nativeId);
    if (!nativeId || !id || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const values = parameter.values.flatMap((entry) => {
      const value = entry.value.trim();
      if (!value) {
        return [];
      }
      return [
        {
          value,
          label: entry.displayName?.trim() || value,
        },
      ];
    });
    if (values.length === 0) {
      continue;
    }

    const label = parameter.displayName?.trim() || toTitleCaseWords(id);
    const defaultValue = cursorSdkDefaultParameterValue(model, nativeId);
    const normalizedValues = new Set(values.map((entry) => entry.value.toLowerCase()));
    if (values.length === 2 && normalizedValues.has("true") && normalizedValues.has("false")) {
      if (defaultValue === "true" || defaultValue === "false") {
        optionDescriptors.push(
          buildBooleanOptionDescriptor({
            id,
            label,
            currentValue: defaultValue === "true",
          }),
        );
      } else {
        optionDescriptors.push(buildBooleanOptionDescriptor({ id, label }));
      }
      continue;
    }

    optionDescriptors.push(
      buildSelectOptionDescriptor({
        id,
        label,
        options: values.map((entry) => ({
          ...entry,
          ...(entry.value === defaultValue ? { isDefault: true } : {}),
        })),
      }),
    );
  }

  return createModelCapabilities({
    optionDescriptors: withCursorOptionConflicts(model, optionDescriptors),
  });
}

export function buildCursorDiscoveredModelsFromSdk(
  models: ReadonlyArray<SDKModel>,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  return models.flatMap((model) => {
    const slug = model.id.trim();
    const name = model.displayName.trim();
    if (!slug || !name || seen.has(slug)) {
      return [];
    }
    seen.add(slug);
    const aliases = model.aliases?.map((alias) => alias.trim()).filter(Boolean) ?? [];
    return [
      {
        slug,
        name,
        ...(aliases.length > 0 ? { aliases } : {}),
        isCustom: false,
        capabilities: buildCursorCapabilitiesFromSdkModel(model),
      } satisfies ServerProviderModel,
    ];
  });
}

function cursorSdkAuth(user: SDKUser | undefined, type: "api-key" | "browser"): ServerProviderAuth {
  const email = user?.userEmail?.trim();
  const apiKeyName = user?.apiKeyName.trim();
  return {
    status: "authenticated",
    type,
    label:
      type === "browser"
        ? "Grok Build account"
        : apiKeyName
          ? `Grok Build API key (${apiKeyName})`
          : "Grok Build API key",
    ...(email ? { email } : {}),
  };
}

export const checkCursorProviderStatus = Effect.fn("checkCursorProviderStatus")(function* (
  cursorSettings: CursorSettings,
  environment?: NodeJS.ProcessEnv,
  authenticationType: "api-key" | "browser" = "api-key",
): Effect.fn.Return<ServerProviderDraft, never, CursorSdkCatalog.CursorSdkCatalog> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = getCursorFallbackModels(cursorSettings);

  if (!cursorSettings.enabled) {
    return buildServerProvider({
      presentation: CURSOR_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok Build is disabled in T3 Code settings.",
      },
    });
  }

  const sdkApiKey = environment?.CURSOR_API_KEY?.trim();
  if (!sdkApiKey) {
    return buildServerProvider({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Sign in with Grok Build or add CURSOR_API_KEY in provider settings.",
      },
    });
  }

  const sdkCatalog = yield* CursorSdkCatalog.CursorSdkCatalog;
  const timeoutMs = resolveProviderProbeTimeoutMs(
    "cursor",
    CURSOR_SDK_CATALOG_TIMEOUT_MS,
    environment,
  );
  const readCatalog = Effect.suspend(() => sdkCatalog.read(sdkApiKey)).pipe(
    Effect.timeoutOption(timeoutMs),
  );
  // api.cursor.com latency is intermittent; one slow read should not flip the provider to error.
  const catalogResult = yield* readCatalog.pipe(
    Effect.filterOrElse(Option.isSome, () => readCatalog),
    Effect.result,
  );

  if (Result.isFailure(catalogResult)) {
    yield* Effect.logWarning("Cursor SDK catalog probe failed", {
      cause: catalogResult.failure.cause,
    });
    const failure = catalogResult.failure;
    let message = "Cursor SDK catalog request failed. Check server logs for details.";
    if (failure.authenticationFailure) {
      message =
        authenticationType === "browser"
          ? "Grok Build sign-in expired or was rejected. Sign in again in provider settings."
          : "Cursor SDK authentication failed. Check CURSOR_API_KEY.";
    } else if (failure.planRequired) {
      message =
        authenticationType === "browser"
          ? "Grok Build needs a paid plan to run in T3 Code. Upgrade this account or sign in with a different one."
          : "Grok Build needs a paid plan to run in T3 Code. Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account.";
    }
    return buildServerProvider({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: failure.authenticationFailure ? "unauthenticated" : "unknown" },
        message,
        ...(failure.authenticationFailure || failure.planRequired
          ? {}
          : {
              usageLimits: makeUnavailableUsageLimits({
                checkedAt,
                reason: "probeFailed",
                message,
              }),
            }),
      },
    });
  }

  if (Option.isNone(catalogResult.success)) {
    const message = `Cursor SDK catalog request timed out after ${timeoutMs}ms.`;
    return buildServerProvider({
      presentation: CURSOR_PRESENTATION,
      enabled: cursorSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message,
        usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message }),
      },
    });
  }

  const snapshot = catalogResult.success.value;
  const discoveredModels = buildCursorDiscoveredModelsFromSdk(snapshot.models);
  const hasNoModels = discoveredModels.length === 0;
  return buildServerProvider({
    presentation: CURSOR_PRESENTATION,
    enabled: cursorSettings.enabled,
    checkedAt,
    models: providerModelsFromSettings(
      discoveredModels,
      cursorSettings.customModels,
      EMPTY_CAPABILITIES,
    ),
    slashCommands: CURSOR_SLASH_COMMANDS,
    probe: {
      installed: true,
      version: CURSOR_SDK_VERSION,
      status: hasNoModels ? "warning" : "ready",
      auth: {
        ...cursorSdkAuth(snapshot.user, authenticationType),
        ...(snapshot.endpoint === undefined ? {} : { endpoint: snapshot.endpoint }),
      },
      ...(hasNoModels
        ? { message: "Cursor SDK model discovery returned no built-in models." }
        : {}),
    },
  });
});
