import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
  SshDeviceHostConfig,
  DevicePlatformAvailability,
} from "@t3tools/contracts/device";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { SecretReference } from "@t3tools/contracts/secretReference";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, plural, part as gtPart } from "gt-i18n";
import { asText } from "../../i18n/messages.ts";
import type { M } from "gt-i18n";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetAgentsDeviceHosts } from "../../queries/settings/GetAgentsDeviceHosts.ts";
import {
  AgentsDeviceHostsPatch,
  AgentsDeviceHostsTag,
  AgentsEasAccount,
  AgentsSimlockIdentity,
  type AgentsDeviceHosts,
} from "../../domain/settings/AgentsDevicesModel.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { SecretSourceInput } from "./SecretSourceInput.ts";
import {
  GetDeviceHostsAcrossEnvironments,
  type DeviceHostsMember,
} from "../../queries/settings/GetDeviceHostsAcrossEnvironments.ts";
import {
  LiveDeviceStatesAcrossEnvironments,
  type MemberDeviceState,
} from "../../queries/settings/LiveDeviceStatesAcrossEnvironments.ts";
import {
  hostsById,
  easHostRemoved,
  replaceById,
  sshHostRemoved,
  sshRows,
  updateSshHosts,
} from "./deviceHostsAcrossEnvironments.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { Check as CheckMark, ChevronDown, EllipsisVertical, Minus, Monitor, Plus, X } from "lucide";
import { environmentRouter } from "../../queries/environment.ts";
import {
  LiveDeviceCheckTargets,
  type DeviceCheckTarget,
} from "../../queries/settings/LiveDeviceCheckTargets.ts";
import { AgentsSshHostCheck } from "../../services/settings/AgentsDevicesApi.ts";

import {
  Button,
  Dialog,
  Input,
  inlineButtonClass,
  LucideIcon,
  Menu,
  Settings,
  Popover,
  Spinner,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsDevicesTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

const HostKind = Schema.Literals(["ssh", "eas", "simlock"]);
type HostKind = typeof HostKind.Type;

/** One token field: apps/web's SimlockTokenEntry, and the Expo editor's single field. */
const TokenEntry = Schema.Struct({
  /** `Redacted`, so the Router never writes this section's state into history. */
  token: Schema.Redacted(Schema.String),
  /** A secret provider reference picked in place of a typed token (apps/web's SecretSourceInput). */
  tokenSecret: Schema.NullOr(SecretReference),
  /** False while the token field holds a reference that can't be saved yet. */
  tokenValid: Schema.Boolean,
  clearToken: Schema.Boolean,
});
type TokenEntry = typeof TokenEntry.Type;

const Draft = Schema.Struct({
  kind: HostKind,
  /** The saved id when editing; null for a new host. */
  originalId: Schema.NullOr(Schema.String),
  label: Schema.String,
  target: Schema.String,
  identityFile: Schema.String,
  port: Schema.String,
  appId: Schema.String,
  /** `Redacted`, so the Router never writes this section's state into history. */
  token: Schema.Redacted(Schema.String),
  /** A secret provider reference picked in place of a typed token (apps/web's SecretSourceInput). */
  tokenSecret: Schema.NullOr(SecretReference),
  /** False while the token field holds a reference that can't be saved yet. */
  tokenValid: Schema.Boolean,
  clearToken: Schema.Boolean,
  gatewayUrl: Schema.String,
  maxConcurrentSessions: Schema.String,
  maxSessionMinutes: Schema.String,
  idleMinutes: Schema.String,
  maxLeases: Schema.String,
  maxLeaseMinutes: Schema.String,
  /** The gateway URL was typed, so the one this machine already uses no longer fills it. */
  gatewayEdited: Schema.Boolean,
  /** Simlock counts leases per token, so each selected environment has its own, by id. */
  tokens: Schema.Record(Schema.String, TokenEntry),
  /** The SSH host as opened, so each environment's copy is found by its id or destination. */
  sshOriginal: Schema.NullOr(SshDeviceHostConfig),
  /** An SSH row that couldn't be matched across environments saves only where it is held. */
  only: Schema.NullOr(Schema.Array(EnvironmentId)),
});
type Draft = typeof Draft.Type;

const DraftField = Schema.Literals([
  "label",
  "target",
  "identityFile",
  "port",
  "appId",
  "gatewayUrl",
  "maxConcurrentSessions",
  "maxSessionMinutes",
  "idleMinutes",
  "maxLeases",
  "maxLeaseMinutes",
]);
type DraftField = typeof DraftField.Type;

/** `message` is a `msg()` string resolved at render; `detail` is text the server wrote. */
const Check = Schema.Struct({
  ok: Schema.Boolean,
  pending: Schema.Boolean,
  message: Schema.String,
  detail: Schema.NullOr(Schema.String),
});
type Check = typeof Check.Type;

/** apps/web's DeviceHostCheck for one environment. */
const SshTargetCheck = Schema.Struct({
  status: Schema.Literals(["pending", "local", "connected", "failed"]),
  platforms: Schema.Array(DevicePlatformAvailability),
  error: Schema.NullOr(Schema.String),
});
type SshTargetCheck = typeof SshTargetCheck.Type;

const checkKey = (scope: string, environmentId: string) => `${scope}\u0000${environmentId}`;

/** apps/web's write: one settings patch per environment, and which environments refused it. */
class SaveDeviceHosts extends Command.Service<SaveDeviceHosts>()(
  "settings/AgentsDevicesSources/SaveDeviceHosts",
  {
    args: {
      patches: Schema.Array(
        Schema.Struct({ environmentId: EnvironmentId, patch: AgentsDeviceHostsPatch }),
      ),
    },
    success: Schema.Array(
      Schema.Struct({ environmentId: EnvironmentId, error: Schema.NullOr(Schema.String) }),
    ),
    mode: "queue",
    invalidates: () => [AgentsDeviceHostsTag, AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ patches }) =>
        Effect.forEach(
          patches,
          ({ environmentId, patch }) =>
            route
              .effect(
                environmentId,
                Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
                  api.saveDeviceHosts(patch),
                ),
              )
              .pipe(
                Effect.match({
                  onSuccess: () => ({ environmentId, error: null }),
                  onFailure: (error) => ({
                    environmentId,
                    error: SettingsAgentsApi.settingsAgentsErrorText(error),
                  }),
                }),
              ),
          { concurrency: "unbounded" },
        );
    }),
  );
}

class RetryDeviceHost extends Command.Service<RetryDeviceHost>()(
  "settings/AgentsDevicesSources/RetryDeviceHost",
  {
    args: { environmentId: EnvironmentId, hostId: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ environmentId, hostId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            api.retryDeviceHost(hostId),
          ),
        );
    }),
  );
}

/** Tests an SSH host from one environment, as apps/web tests it from each selected one. */
class TestSshDeviceHost extends Command.Service<TestSshDeviceHost>()(
  "settings/AgentsDevicesSources/TestSshDeviceHost",
  {
    args: { host: SshDeviceHostConfig, environmentId: EnvironmentId },
    success: AgentsSshHostCheck,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ host, environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            api.testSshDeviceHost(host),
          ),
        );
    }),
  );
}

class CheckEasAccount extends Command.Service<CheckEasAccount>()(
  "settings/AgentsDevicesSources/CheckEasAccount",
  {
    args: {
      hostId: Schema.NullOr(Schema.String),
      accessToken: Schema.NullOr(Schema.Union([Schema.Redacted(Schema.String), SecretReference])),
    },
    success: AgentsEasAccount,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ hostId, accessToken }) =>
        api.checkEasAccount({
          ...(hostId === null ? {} : { hostId }),
          ...(accessToken === null ? {} : { accessToken }),
        });
    }),
  );
}

class CheckSimlockIdentity extends Command.Service<CheckSimlockIdentity>()(
  "settings/AgentsDevicesSources/CheckSimlockIdentity",
  {
    args: {
      environmentId: EnvironmentId,
      /** Null asks about the gateway this machine's agent-device already uses. */
      gatewayUrl: Schema.NullOr(Schema.String),
      hostId: Schema.NullOr(Schema.String),
      agentToken: Schema.NullOr(Schema.Union([Schema.Redacted(Schema.String), SecretReference])),
    },
    success: AgentsSimlockIdentity,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ environmentId, gatewayUrl, hostId, agentToken }) =>
        route.effect(
          environmentId,
          Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            api.checkSimlockIdentity({
              ...(gatewayUrl === null ? {} : { gatewayUrl }),
              ...(hostId === null ? {} : { hostId }),
              ...(agentToken === null ? {} : { agentToken }),
            }),
          ),
        );
    }),
  );
}

const DeviceSourcesMessage = UiSchema.TaggedEnum({
  PressedAddHost: { kind: HostKind },
  PressedEditHost: {
    kind: HostKind,
    id: Schema.String,
    only: Schema.NullOr(Schema.Array(EnvironmentId)),
  },
  ChangedDraftField: { field: DraftField, value: Schema.String },
  ChangedDraftToken: {
    environmentId: Schema.NullOr(EnvironmentId),
    value: Schema.Redacted(Schema.String),
  },
  ChangedDraftSecret: {
    environmentId: Schema.NullOr(EnvironmentId),
    secret: Schema.NullOr(SecretReference),
  },
  ChangedTokenValidity: { environmentId: Schema.NullOr(EnvironmentId), valid: Schema.Boolean },
  PressedClearToken: { environmentId: Schema.NullOr(EnvironmentId) },
  PressedCancelDraft: {},
  PressedSaveDraft: {},
  CompletedSaveHosts: {
    /** apps/web's "… not saved everywhere" toast title, used when an environment refused. */
    title: Schema.String,
    results: Schema.Array(
      Schema.Struct({ environmentId: EnvironmentId, error: Schema.NullOr(Schema.String) }),
    ),
  },
  PressedRemoveHost: { kind: HostKind, id: Schema.String },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  PressedTestDraft: {},
  PressedTestHost: { id: Schema.String },
  CompletedSshCheck: { scope: Schema.String, environmentId: EnvironmentId, check: SshTargetCheck },
  ToggledSshChecks: { key: Schema.String, open: Schema.Boolean },
  PressedCheckEasAccount: {},
  CompletedCheckEasAccount: {
    account: Schema.NullOr(AgentsEasAccount),
    error: Schema.NullOr(Schema.String),
  },
  DetectedSimlockGateway: { gatewayUrl: Schema.NullOr(Schema.String) },
  CompletedCheckSimlockToken: {
    environmentId: EnvironmentId,
    key: Schema.String,
    ok: Schema.Boolean,
    message: Schema.String,
    detail: Schema.NullOr(Schema.String),
  },
  RequestedOpenMenu: { menu: Schema.String },
  RequestedCloseMenu: {},
  PickedMenuItem: { menu: Schema.String, value: Schema.String },
  /** apps/web's Retry (a host) or Refresh (the local hub, `id` null) on one environment. */
  PressedRetryHost: { environmentId: EnvironmentId, id: Schema.NullOr(Schema.String) },
  RequestedOpenPlatform: { key: Schema.String },
  RequestedClosePlatform: {},
  CompletedRetryHost: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});

/** One environment's answer to a connection test, as `scope` (the editor's or a row's) keeps it. */
const sshCheckResult = (scope: string, environmentId: EnvironmentId) =>
  Command.match({
    onSuccess: (found: AgentsSshHostCheck) =>
      DeviceSourcesMessage.CompletedSshCheck({
        scope,
        environmentId,
        check:
          found.kind === "local"
            ? { status: "local", platforms: [], error: null }
            : { status: "connected", platforms: found.platforms, error: null },
      }),
    onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
      DeviceSourcesMessage.CompletedSshCheck({
        scope,
        environmentId,
        check: {
          status: "failed",
          platforms: [],
          error: SettingsAgentsApi.settingsAgentsErrorText(error),
        },
      }),
  });
type Msg = typeof DeviceSourcesMessage.Type;
type H = Html.H<Msg>;

const DeviceSourcesModel = Schema.Struct({
  /** The open menu: "add", or a source row's key. */
  menu: Schema.NullOr(Schema.String),
  draft: Schema.NullOr(Draft),
  removing: Schema.NullOr(Schema.Struct({ kind: HostKind, id: Schema.String })),
  checks: Schema.Record(Schema.String, Check),
  /** Connection tests by `scope\u0000environmentId`: the editor's draft, or `row:<host id>`. */
  sshChecks: Schema.Record(Schema.String, SshTargetCheck),
  /** The editor's per-machine results, opened or closed for the connection they describe. */
  sshChecksOpen: Schema.NullOr(Schema.Struct({ key: Schema.String, open: Schema.Boolean })),
  /** Each environment's Simlock token check: what it asked, and its answer so far. */
  simlockChecks: Schema.Record(Schema.String, Schema.Struct({ key: Schema.String, check: Check })),
  easApps: Schema.NullOr(AgentsEasAccount),
  /** The platform hover card or warning details open on a row, by row and platform. */
  platformOpen: Schema.NullOr(Schema.String),
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type DeviceSourcesModel = typeof DeviceSourcesModel.Type;

const emptyToken = Redacted.make("");

/** The typed token, trimmed, or null when nothing is typed. */
function typedToken(entry: TokenEntry): Redacted.Redacted<string> | null {
  const token = Redacted.value(entry.token).trim();
  return token.length > 0 ? Redacted.make(token) : null;
}

const EMPTY_DRAFT: Omit<Draft, "kind"> = {
  originalId: null,
  label: "",
  target: "",
  identityFile: "",
  port: "",
  appId: "",
  token: emptyToken,
  tokenSecret: null,
  tokenValid: true,
  clearToken: false,
  gatewayUrl: "",
  maxConcurrentSessions: "2",
  maxSessionMinutes: "30",
  idleMinutes: "10",
  maxLeases: "2",
  maxLeaseMinutes: "60",
  gatewayEdited: false,
  tokens: {},
  sshOriginal: null,
  only: null,
};

const EMPTY_TOKEN: TokenEntry = {
  token: Redacted.make(""),
  tokenSecret: null,
  tokenValid: true,
  clearToken: false,
};

const decodeSsh = Schema.decodeUnknownOption(SshDeviceHostConfig);
const decodeEas = Schema.decodeUnknownOption(EasDeviceHostConfig);
const decodeSimlock = Schema.decodeUnknownOption(SimlockDeviceHostConfig);

const allIds = (hosts: AgentsDeviceHosts) =>
  new Set([...hosts.ssh, ...hosts.eas, ...hosts.simlock].map((host) => host.id));

/** A readable id from the label, unique among every saved host. */
function newHostId(kind: HostKind, label: string, existing: ReadonlySet<string>): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 100) || kind;
  const base = slug === "local" ? `${kind}-local` : slug;
  if (!existing.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    if (!existing.has(`${base}-${suffix}`)) return `${base}-${suffix}`;
  }
}

const int = (value: string) => (/^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN);

/** What the token field holds: a typed token, a picked secret reference, or nothing. */
function draftCredential(entry: TokenEntry): Redacted.Redacted<string> | SecretReference | null {
  return typedToken(entry) ?? entry.tokenSecret;
}

/** The token to save: a new literal or reference, a cleared one, or the value already held. */
function nextToken(
  entry: TokenEntry,
  existing: SettingsSecretValue | undefined,
): SettingsSecretValue {
  const typed = typedToken(entry);
  if (typed !== null) return Redacted.value(typed);
  if (entry.tokenSecret !== null) return entry.tokenSecret;
  if (entry.clearToken) return "";
  return existing ?? "";
}

/** An environment's Simlock token field, as the editor opened it until it is changed. */
const tokenOf = (draft: Draft, environmentId: string): TokenEntry =>
  draft.tokens[environmentId] ?? EMPTY_TOKEN;

/** A saved reference shows in the field; a saved literal only counts as "configured". */
const savedSecret = (value: SettingsSecretValue | undefined) =>
  value !== undefined && isSecretReference(value) ? value : null;

function buildSsh(draft: Draft, id: string) {
  return decodeSsh({
    kind: "ssh",
    id,
    label: draft.label,
    target: draft.target,
    ...(draft.identityFile.trim() ? { identityFile: draft.identityFile } : {}),
    ...(draft.port.trim() ? { port: int(draft.port) } : {}),
  });
}

function buildEas(draft: Draft, id: string, existing: EasDeviceHostConfig | undefined) {
  return decodeEas({
    kind: "eas",
    id,
    label: draft.label,
    ...(draft.appId.trim() ? { appId: draft.appId } : {}),
    accessToken: nextToken(draft, existing?.accessToken),
    maxSessionMinutes: int(draft.maxSessionMinutes),
    idleMinutes: int(draft.idleMinutes),
    maxConcurrentSessions: int(draft.maxConcurrentSessions),
  });
}

function buildSimlock(draft: Draft, id: string, agentToken: SettingsSecretValue) {
  return decodeSimlock({
    kind: "simlock",
    id,
    label: draft.label,
    gatewayUrl: draft.gatewayUrl,
    agentToken,
    maxLeases: int(draft.maxLeases),
    maxLeaseMinutes: int(draft.maxLeaseMinutes),
  });
}

/** Why the draft does not save, worded as apps/web's editors word it. */
function draftProblem(draft: Draft): string {
  switch (draft.kind) {
    case "ssh":
      return msg("Give the host a name and an SSH target such as user@host or an SSH alias.");
    case "eas": {
      const session = int(draft.maxSessionMinutes);
      return session > 0 && int(draft.idleMinutes) >= session
        ? msg("Idle minutes must be smaller than session minutes.")
        : msg("Give the host a label and limits within the ranges shown.");
    }
    case "simlock":
      if (!draft.label.trim()) return msg("Give the host a label.");
      // With in-range limits, a draft that still fails has a bad gateway URL.
      return Option.isNone(
        buildSimlock({ ...draft, maxLeases: "1", maxLeaseMinutes: "60" }, "draft", "token"),
      )
        ? msg("Enter the gateway's origin, such as https://gateway.example.ts.net:4700.")
        : msg("Keep the limits within the ranges shown.");
  }
}

type EnvironmentPatch = {
  readonly environmentId: EnvironmentId;
  readonly patch: AgentsDeviceHostsPatch;
};

/** A policy that locks the Simlock pools refuses any save, so those environments are left out of one. */
const simlockMembers = (members: ReadonlyArray<DeviceHostsMember>) =>
  members.filter((member) => !member.hosts.simlockLocked);

const allMemberIds = (members: ReadonlyArray<DeviceHostsMember>) =>
  new Set(members.flatMap((member) => [...allIds(member.hosts)]));

/**
 * apps/web's saveSsh / saveEas / saveSimlock: the draft as one settings patch per selected
 * environment. `invalid` while the fields don't decode; `problem` when a list can't take it.
 */
function draftPatches(
  draft: Draft,
  members: ReadonlyArray<DeviceHostsMember>,
):
  | { readonly patches: ReadonlyArray<EnvironmentPatch> }
  | { readonly problem: string }
  | "invalid" {
  if (members.length === 0) return "invalid";
  const id = draft.originalId ?? newHostId(draft.kind, draft.label, allMemberIds(members));
  switch (draft.kind) {
    case "ssh": {
      const host = buildSsh(draft, id);
      if (Option.isNone(host)) return "invalid";
      const patches: Array<EnvironmentPatch> = [];
      for (const member of members) {
        if (draft.only !== null && !draft.only.includes(member.environmentId)) continue;
        const next = updateSshHosts(
          member.hosts.ssh,
          host.value,
          false,
          draft.sshOriginal ?? undefined,
        );
        if ("problem" in next) return next;
        patches.push({ environmentId: member.environmentId, patch: { deviceHosts: next.hosts } });
      }
      return { patches };
    }
    case "eas": {
      const patches: Array<EnvironmentPatch> = [];
      for (const member of members) {
        // Each environment keeps its own saved token unless the field changed it.
        const host = buildEas(
          draft,
          id,
          member.hosts.eas.find((candidate) => candidate.id === id),
        );
        if (Option.isNone(host)) return "invalid";
        patches.push({
          environmentId: member.environmentId,
          patch: { easDeviceHosts: replaceById(member.hosts.eas, host.value, false) },
        });
      }
      return { patches };
    }
    case "simlock": {
      const patches: Array<EnvironmentPatch> = [];
      const unlocked = simlockMembers(members);
      if (unlocked.length === 0) return "invalid";
      for (const member of unlocked) {
        const saved = member.hosts.simlock.find((candidate) => candidate.id === id)?.agentToken;
        const host = buildSimlock(
          draft,
          id,
          nextToken(tokenOf(draft, member.environmentId), saved),
        );
        if (Option.isNone(host)) return "invalid";
        patches.push({
          environmentId: member.environmentId,
          patch: { simlockDeviceHosts: replaceById(member.hosts.simlock, host.value, false) },
        });
      }
      return { patches };
    }
  }
}

/** Removing a row: each environment holding it drops its copy. */
function removalPatches(
  row: { readonly kind: HostKind; readonly id: string; readonly holders: ReadonlyArray<string> },
  members: ReadonlyArray<DeviceHostsMember>,
): { readonly patches: ReadonlyArray<EnvironmentPatch> } | { readonly problem: string } {
  const patches: Array<EnvironmentPatch> = [];
  for (const member of members) {
    if (!row.holders.includes(member.environmentId)) continue;
    if (row.kind === "ssh") {
      const host = member.hosts.ssh.find((candidate) => candidate.id === row.id);
      if (host === undefined) continue;
      const next = updateSshHosts(member.hosts.ssh, host, true);
      if ("problem" in next) return next;
      patches.push({ environmentId: member.environmentId, patch: { deviceHosts: next.hosts } });
    } else if (row.kind === "eas") {
      patches.push({
        environmentId: member.environmentId,
        patch: {
          easDeviceHosts: member.hosts.eas.filter((candidate) => candidate.id !== row.id),
        },
      });
    } else if (!member.hosts.simlockLocked) {
      patches.push({
        environmentId: member.environmentId,
        patch: {
          simlockDeviceHosts: member.hosts.simlock.filter((candidate) => candidate.id !== row.id),
        },
      });
    }
  }
  return { patches };
}

/** Another client or an agent removed the host being edited, and saving would add it back. */
function draftHostRemoved(draft: Draft, members: ReadonlyArray<DeviceHostsMember>): boolean {
  if (draft.originalId === null) return false;
  if (draft.kind === "ssh")
    return (
      draft.sshOriginal !== null &&
      sshHostRemoved(
        members.flatMap((member) =>
          draft.only === null || draft.only.includes(member.environmentId)
            ? [member.hosts.ssh]
            : [],
        ),
        draft.sshOriginal,
      )
    );
  return draft.kind === "eas"
    ? easHostRemoved(
        members.map((member) => member.hosts.eas),
        draft.originalId,
      )
    : false;
}

function draftFromHost(
  kind: HostKind,
  id: string,
  hosts: AgentsDeviceHosts,
  members: ReadonlyArray<DeviceHostsMember>,
): Draft | null {
  if (kind === "ssh") {
    const host = hosts.ssh.find((entry) => entry.id === id);
    return host
      ? {
          ...EMPTY_DRAFT,
          kind,
          originalId: id,
          sshOriginal: host,
          label: host.label,
          target: host.target,
          identityFile: host.identityFile ?? "",
          port: host.port === undefined ? "" : String(host.port),
        }
      : null;
  }
  if (kind === "eas") {
    const host = hosts.eas.find((entry) => entry.id === id);
    return host
      ? {
          ...EMPTY_DRAFT,
          kind,
          originalId: id,
          label: host.label,
          appId: host.appId ?? "",
          tokenSecret: savedSecret(host.accessToken),
          maxConcurrentSessions: String(host.maxConcurrentSessions),
          maxSessionMinutes: String(host.maxSessionMinutes),
          idleMinutes: String(host.idleMinutes),
        }
      : null;
  }
  const host = hosts.simlock.find((entry) => entry.id === id);
  return host
    ? {
        ...EMPTY_DRAFT,
        kind,
        originalId: id,
        label: host.label,
        gatewayUrl: host.gatewayUrl,
        tokens: Object.fromEntries(
          members.map((member) => [
            member.environmentId,
            {
              ...EMPTY_TOKEN,
              tokenSecret: savedSecret(
                member.hosts.simlock.find((candidate) => candidate.id === id)?.agentToken,
              ),
            },
          ]),
        ),
        maxLeases: String(host.maxLeases),
        maxLeaseMinutes: String(host.maxLeaseMinutes),
      }
    : null;
}

const membersOf = (queries: {
  readonly members: AsyncResult.AsyncResult<ReadonlyArray<DeviceHostsMember>, never>;
}) => (AsyncResult.isSuccess(queries.members) ? queries.members.value : []);

/**
 * The hosts every selected environment holds, one per row as apps/web merges them; the scoped
 * environment's capabilities. Before the environments answer, the scoped list alone.
 */
const mergeHosts = (
  scoped: AgentsDeviceHosts,
  members: ReadonlyArray<DeviceHostsMember>,
): AgentsDeviceHosts =>
  members.length === 0
    ? scoped
    : {
        ...scoped,
        ssh: sshRows(members).rows.map((row) => row.host),
        eas: hostsById(members, (member) => member.hosts.eas).map((row) => row.host),
        simlock: hostsById(members, (member) => member.hosts.simlock).map((row) => row.host),
      };

const hostsOf = (queries: {
  readonly hosts: AsyncResult.AsyncResult<AgentsDeviceHosts, SettingsAgentsApi.SettingsAgentsError>;
  readonly members: AsyncResult.AsyncResult<ReadonlyArray<DeviceHostsMember>, never>;
}) =>
  AsyncResult.isSuccess(queries.hosts) ? mergeHosts(queries.hosts.value, membersOf(queries)) : null;

// apps/web's editors label each field with a plain wrapping label, not a Field.
const DraftInput = (
  h: H,
  options: {
    readonly field: DraftField;
    readonly label: string;
    readonly value: string;
    readonly disabled: boolean;
    readonly placeholder?: string;
    readonly type?: string;
    readonly range?: readonly [number, number];
    readonly autofocus?: boolean;
  },
) =>
  h.label
    .key(options.field)
    .class("block space-y-1.5 text-sm")
    .children(
      h.span.children(options.label),
      Input(h, {
        value: options.value,
        disabled: options.disabled,
        onUpdate: (value) =>
          DeviceSourcesMessage.ChangedDraftField({ field: options.field, value }),
      })
        .attr("type", options.type ?? "text")
        // apps/web: an SSH target and identity file read left to right.
        .attr(
          "dir",
          options.field === "target" || options.field === "identityFile" ? "ltr" : undefined,
        )
        .attr("spellcheck", "false")
        .attr("placeholder", options.placeholder ?? "")
        .attr("min", options.range === undefined ? undefined : String(options.range[0]))
        .attr("max", options.range === undefined ? undefined : String(options.range[1]))
        .attr("autofocus", options.autofocus ? "" : undefined),
    );

/** apps/web's token field: SecretSourceInput, with a clear button while a token is set. */
const TokenField = (
  h: H,
  options: {
    readonly label: string;
    /** The field's own label, apps/web's "Agent token · <environment>" when there are several. */
    readonly fieldLabel?: string;
    readonly draft: TokenEntry;
    /** Null for the Expo editor's one field; an environment for its Simlock token. */
    readonly environmentId: EnvironmentId | null;
    /** The host's saved token: a literal arrives redacted, a reference as it is. */
    readonly saved: SettingsSecretValue | undefined;
    readonly environment: AgentsEnvironment | null;
    readonly placeholder: string;
    readonly disabled: boolean;
    readonly clearLabel: string;
  },
) => {
  const { draft, saved, environmentId } = options;
  const fieldId =
    environmentId === null ? "device-host-token" : `device-host-token-${environmentId}`;
  const typed = typedToken(draft);
  const savedLiteral = typeof saved === "string" && saved !== "";
  const set = typed !== null || draft.tokenSecret !== null || (savedLiteral && !draft.clearToken);
  return h.div
    .key(fieldId)
    .class("space-y-1.5 text-sm")
    .children(
      h.label
        .attr("for", fieldId)
        .class("block")
        .children(options.fieldLabel ?? options.label),
      h.div.class("flex items-center gap-2").children(
        h.div.class("min-w-0 flex-1").children(
          SecretSourceInput(h, {
            // Clearing starts the field over, as apps/web remounts it.
            key: draft.clearToken ? `${fieldId}-cleared` : fieldId,
            props: {
              id: fieldId,
              label: options.label,
              value: draft.tokenSecret ?? (typed === null ? "" : Redacted.value(typed)),
              sources: options.environment?.secretSources ?? [],
              canCheck: options.environment?.secretSourceCheck ?? false,
              configured:
                savedLiteral && !draft.clearToken && typed === null && draft.tokenSecret === null,
              placeholder: options.placeholder,
              disabled: options.disabled,
            },
            onEmit: {
              ChangedValue: ({ value }) =>
                DeviceSourcesMessage.ChangedDraftToken({
                  environmentId,
                  value: Redacted.make(value),
                }),
              CommittedValue: ({ value }) =>
                DeviceSourcesMessage.ChangedDraftToken({
                  environmentId,
                  value: Redacted.make(value),
                }),
              ChangedSecret: ({ secret }) =>
                DeviceSourcesMessage.ChangedDraftSecret({ environmentId, secret }),
              ChangedValidity: ({ valid }) =>
                DeviceSourcesMessage.ChangedTokenValidity({ environmentId, valid }),
            },
          }),
        ),
        set
          ? Button(h, {
              variant: "ghost-destructive",
              size: "icon-sm",
              disabled: options.disabled,
              onPress: DeviceSourcesMessage.PressedClearToken({ environmentId }),
            })
              .attr("aria-label", options.clearLabel)
              .children(LucideIcon(h, X, { size: 14 }))
          : null,
      ),
    );
};

/** The SSH draft as apps/web tests it: a blank name falls back to the target. */
const sshTestHost = (draft: Draft) =>
  buildSsh({ ...draft, label: draft.label.trim() || draft.target }, draft.originalId ?? "draft");

/** apps/web keys connection results by what they tested, so editing the target drops them. */
const sshCheckKey = (draft: Draft) =>
  `draft:${JSON.stringify([draft.target.trim(), draft.port.trim(), draft.identityFile.trim()])}`;

const platformName = (platform: string) => (platform === "ios" ? "iOS" : "Android");

/** apps/web's DeviceHostAvailability: each platform the host offers, with why one is missing. */
const PlatformAvailability = (
  h: H,
  scope: string,
  platforms: ReadonlyArray<DevicePlatformAvailability>,
  m: M,
) =>
  h.div.class("flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground").children(
    platforms.map((platform) => {
      const available = m(msg`${{ platform: platformName(platform.platform) }} available`);
      return Tooltip.Trigger(h, {
        key: `${scope}-${platform.platform}`,
        label: platform.reason ?? available,
        render: (trigger) =>
          trigger(
            // The kit's tooltip needs a button; apps/web's focusable span reads the same.
            h.button
              .attr("type", "button")
              .class(
                "inline-flex cursor-default items-center gap-1 outline-none focus-visible:underline",
              )
              .children(
                LucideIcon(h, platform.available ? CheckMark : Minus, { size: 12 }),
                platform.available
                  ? available
                  : m(msg`${{ platform: platformName(platform.platform) }} unavailable`),
              ),
          ),
      });
    }),
  );

const resultsFor = (
  model: DeviceSourcesModel,
  scope: string,
  targets: ReadonlyArray<DeviceCheckTarget>,
) =>
  targets.flatMap((target) => {
    const check = model.sshChecks[checkKey(scope, target.environmentId)];
    return check === undefined ? [] : [{ target, check }];
  });

/** apps/web's connection check box: a summary, Test connection, and each environment's result. */
const SshCheckPanel = (
  h: H,
  options: {
    readonly scope: string;
    readonly targets: ReadonlyArray<DeviceCheckTarget>;
    readonly model: DeviceSourcesModel;
    readonly testable: boolean;
    readonly m: M;
  },
) => {
  const { m, model, targets, scope } = options;
  const results = resultsFor(model, scope, targets);
  const checking = results.some(({ check }) => check.status === "pending");
  const failed = results.filter(({ check }) => check.status === "failed").length;
  const summary = checking
    ? m(msg("Checking environments…"))
    : results.length > 0
      ? failed > 0
        ? m(
            msg`${plural({ failed }, { other: gtPart`${{ failed }} of ${{ total: targets.length }} failed` })}`,
          )
        : m(msg("Connection checks passed"))
      : m(msg("Check access before saving"));
  const single = targets.length === 1;
  const open =
    single || (model.sshChecksOpen?.key === scope ? model.sshChecksOpen.open : failed > 0);
  return h.div.class("rounded-lg border border-border/60").children(
    h.div.class("flex items-center justify-between gap-3 px-3 py-2.5").children(
      single
        ? h.p.attr("role", "status").class("text-xs text-muted-foreground").children(summary)
        : h.div.class("min-w-0 text-xs").children(
            h.button
              .attr("type", "button")
              .attr("aria-expanded", open ? "true" : "false")
              .attr("aria-label", m(msg`${{ summary }}. Per-machine results`))
              .attr("disabled", results.length === 0 ? "" : undefined)
              .class(inlineButtonClass({ tone: "muted" }), "whitespace-normal")
              .on("click", DeviceSourcesMessage.ToggledSshChecks({ key: scope, open: !open }))
              .children(
                h.span.attr("role", "status").class("text-left").children(summary),
                results.length > 0
                  ? LucideIcon(h, ChevronDown, { size: 12 }).attr(
                      "class",
                      open ? "size-3 shrink-0 rotate-180" : "size-3 shrink-0",
                    )
                  : null,
              ),
          ),
      Button(h, {
        variant: "outline",
        size: "sm",
        disabled: model.busy || checking || !options.testable,
        onPress: DeviceSourcesMessage.PressedTestDraft(),
      }).children(
        checking ? Spinner(h, { size: 12, resolve: m }) : null,
        m(msg("Test connection")),
      ),
    ),
    results.length === 0 || !open
      ? null
      : h.ul.class("divide-y divide-border/40 border-t border-border/60").children(
          results.map(({ target, check }) =>
            h.li
              .key(target.environmentId)
              .class("px-3 py-2.5 text-xs")
              .children(
                h.div
                  .class("flex items-center justify-between gap-3")
                  .children(
                    h.span.attr("dir", "auto").class("truncate font-medium").children(target.label),
                    h.span
                      .class(
                        "flex shrink-0 items-center gap-1.5",
                        check.status === "failed" ? "text-destructive" : "text-muted-foreground",
                      )
                      .children(
                        check.status === "pending"
                          ? [Spinner(h, { size: 12, resolve: m }), m(msg("Checking…"))]
                          : check.status === "local"
                            ? [
                                LucideIcon(h, Monitor, { size: 12 }),
                                m(msg("Already available locally")),
                              ]
                            : check.status === "failed"
                              ? [
                                  LucideIcon(h, X, { size: 12 }),
                                  m(msg({ context: "connection check status" })`Failed`),
                                ]
                              : [LucideIcon(h, CheckMark, { size: 12 }), m(msg("Connected"))],
                      ),
                  ),
                check.status === "connected"
                  ? h.div
                      .class("mt-1.5")
                      .children(
                        PlatformAvailability(
                          h,
                          `${scope}-${target.environmentId}`,
                          check.platforms,
                          m,
                        ),
                      )
                  : null,
                check.status === "failed"
                  ? h.details
                      .class("mt-1.5 text-muted-foreground")
                      .children(
                        h.summary.class("cursor-pointer").children(m(msg("Show error"))),
                        h.p
                          .class("mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words")
                          .children(check.error ?? ""),
                      )
                  : null,
              ),
          ),
        ),
  );
};

/** apps/web's SimlockTokenField status: checking, who the gateway took the token for, or why not. */
const SimlockTokenStatus = (h: H, check: Check | undefined, blank: boolean, m: M) =>
  check === undefined
    ? null
    : h.p
        .attr("role", "status")
        .class(
          "text-xs [overflow-wrap:anywhere]",
          check.pending || check.ok || blank ? "text-muted-foreground" : "text-destructive",
        )
        .children(check.pending ? m(msg("Checking…")) : check.ok ? m(check.message) : check.detail);

/** apps/web's Expo account box: who the check signed in as, or why it couldn't. */
const EasAccountPanel = (h: H, check: Check | undefined, busy: boolean, m: M) =>
  h.div
    .class("flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5")
    .children(
      h.p
        .attr("role", "status")
        .class("min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]")
        .children(
          check === undefined
            ? m(msg("Check the Expo account before choosing a project."))
            : [check.message === "" ? null : m(check.message), check.detail]
                .filter((part) => part !== null && part !== "")
                .join(" · "),
        ),
      Button(h, {
        variant: "outline",
        size: "sm",
        disabled: busy || check?.pending === true,
        onPress: DeviceSourcesMessage.PressedCheckEasAccount(),
      }).children(
        check?.pending === true ? Spinner(h, { size: 12, resolve: m }) : null,
        m(msg("Check account")),
      ),
    );

const DraftEditor = (
  h: H,
  draft: Draft,
  hosts: AgentsDeviceHosts,
  members: ReadonlyArray<DeviceHostsMember>,
  model: DeviceSourcesModel,
  targets: ReadonlyArray<DeviceCheckTarget>,
  environment: AgentsEnvironment | null,
  m: M,
) => {
  const isNew = draft.originalId === null;
  const busy = model.busy;
  const title = m(
    draft.kind === "ssh"
      ? isNew
        ? msg("Add device host")
        : msg("Edit device host")
      : draft.kind === "eas"
        ? isNew
          ? msg("Add Expo host")
          : msg("Edit Expo host")
        : isNew
          ? msg("Add Simlock host")
          : msg("Edit Simlock host"),
  );
  const description =
    draft.kind === "ssh"
      ? `${
          targets.length === 1
            ? m(msg`Connect from ${{ environment: targets[0]?.label }}.`)
            : m(
                msg`${plural(
                  { count: targets.length },
                  {
                    other: gtPart`Connect from ${{ count: targets.length }} selected environments.`,
                  },
                )}`,
              )
        } ${m(msg("Hosts on the same machine are skipped."))}`
      : draft.kind === "eas"
        ? m(
            msg(
              "The environment's server signs in to Expo and starts the sessions. Without a token here it uses EXPO_TOKEN, then its eas login.",
            ),
          )
        : members.length > 1
          ? m(
              msg(
                "Each selected environment's server leases devices from your Simlock gateway with its own agent token, and releases them when they close.",
              ),
            )
          : m(
              msg(
                "The environment's server leases devices from your Simlock gateway and releases them when they close.",
              ),
            );
  const plan = draftPatches(draft, members);
  const removed = draftHostRemoved(draft, members);
  const valid = tokensValid(draft) && plan !== "invalid";
  const checking =
    draft.kind === "ssh" &&
    resultsFor(model, sshCheckKey(draft), targets).some(({ check }) => check.status === "pending");
  // apps/web: Expo names what is wrong whenever Save is off; Simlock once a gateway is typed.
  const problem =
    valid || draft.kind === "ssh" || (draft.kind === "simlock" && draft.gatewayUrl.trim() === "")
      ? null
      : tokensValid(draft)
        ? draftProblem(draft)
        : msg("Enter a valid secret reference.");
  const savedEas =
    draft.kind === "eas" ? hosts.eas.find((host) => host.id === draft.originalId) : undefined;
  const several = members.length > 1;
  const nameInput = (placeholder?: string) =>
    DraftInput(h, {
      field: "label",
      label: m(msg("Name")),
      value: draft.label,
      disabled: busy,
      autofocus: true,
      ...(placeholder === undefined ? {} : { placeholder }),
    });
  const fields =
    draft.kind === "ssh"
      ? [
          nameInput("Mac mini"),
          DraftInput(h, {
            field: "target",
            label: m(msg("SSH target")),
            value: draft.target,
            disabled: busy,
            placeholder: m(msg("user@host or SSH alias")),
          }),
          h.details
            .attr("open", savedHasSshOptions(hosts, draft.originalId) ? "" : undefined)
            .class("text-sm")
            .children(
              h.summary
                .class("cursor-pointer text-muted-foreground")
                .children(m(msg("SSH options"))),
              h.div.class("mt-3 grid grid-cols-[minmax(0,1fr)_7rem] gap-3").children(
                DraftInput(h, {
                  field: "identityFile",
                  label: m(msg("Identity file")),
                  value: draft.identityFile,
                  disabled: busy,
                  placeholder: m(msg("SSH config default")),
                }),
                DraftInput(h, {
                  field: "port",
                  label: m(msg("Port")),
                  value: draft.port,
                  disabled: busy,
                  placeholder: m(msg({ context: "uses the default SSH port" })`Default`),
                  type: "number",
                  range: [1, 65535],
                }),
              ),
              h.p
                .class("mt-2 text-xs text-muted-foreground")
                .children(m(msg("Optional. Resolved separately on each environment."))),
            ),
          SshCheckPanel(h, {
            scope: sshCheckKey(draft),
            targets,
            model,
            testable: Option.isSome(sshTestHost(draft)),
            m,
          }),
        ]
      : draft.kind === "eas"
        ? [
            nameInput(),
            TokenField(h, {
              label: m(msg("Expo access token")),
              draft,
              environmentId: null,
              saved: savedEas?.accessToken,
              environment,
              placeholder: m(msg("Optional")),
              disabled: busy,
              clearLabel: m(msg("Clear access token")),
            }),
            EasAccountPanel(h, model.checks["draft"], busy, m),
            h.div.class("space-y-1.5 text-sm").children(
              h.span.children(m(msg("Expo project"))),
              SettingsSelect(h, {
                key: "eas-app",
                label: m(msg("Expo project")),
                width: "w-full",
                disabled: busy,
                value: draft.appId === "" ? FROM_THREAD_PROJECT : draft.appId,
                options: [
                  { value: FROM_THREAD_PROJECT, label: m(msg("From the thread's project")) },
                  ...(draft.appId !== "" &&
                  !model.easApps?.apps.some((app) => app.id === draft.appId)
                    ? [{ value: draft.appId, label: draft.appId }]
                    : []),
                  ...(model.easApps?.apps ?? []).map((app) => ({
                    value: app.id,
                    label: app.fullName,
                  })),
                ],
                onChange: (value) =>
                  DeviceSourcesMessage.ChangedDraftField({
                    field: "appId",
                    value: value === FROM_THREAD_PROJECT ? "" : value,
                  }),
              }),
              h.p
                // The select before it is display:contents, so the group's spacing skips it.
                .class("mt-1.5 text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Sessions bill the project's Expo account. \"From the thread's project\" reads extra.eas.projectId from the project's app config.",
                    ),
                  ),
                ),
            ),
            h.div.class("grid grid-cols-3 gap-3").children(
              DraftInput(h, {
                field: "maxConcurrentSessions",
                label: m(msg("Sessions at once")),
                value: draft.maxConcurrentSessions,
                disabled: busy,
                type: "number",
                range: [1, 20],
              }),
              DraftInput(h, {
                field: "maxSessionMinutes",
                label: m(msg("Session minutes")),
                value: draft.maxSessionMinutes,
                disabled: busy,
                type: "number",
                range: [1, 115],
              }),
              DraftInput(h, {
                field: "idleMinutes",
                label: m(msg("Idle minutes")),
                value: draft.idleMinutes,
                disabled: busy,
                type: "number",
                range: [1, 60],
              }),
            ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg(
                    "Expo Simulators needs a paid Expo account. A session runs for up to 115 minutes and stops early when it is idle for the idle minutes, so idle minutes must be less than session minutes.",
                  ),
                ),
                isNew
                  ? ""
                  : ` ${m(msg("Saving restarts this host and stops its running sessions."))}`,
              ),
          ]
        : [
            nameInput(),
            DraftInput(h, {
              field: "gatewayUrl",
              label: m(msg("Gateway URL")),
              value: draft.gatewayUrl,
              disabled: busy,
              placeholder: "https://gateway.example.ts.net:4700",
              type: "url",
            }),
            h.div.class("space-y-3").children(
              ...simlockMembers(members).map((member) => {
                const entry = tokenOf(draft, member.environmentId);
                const saved = member.hosts.simlock.find(
                  (host) => host.id === draft.originalId,
                )?.agentToken;
                return h.div
                  .key(member.environmentId)
                  .class("space-y-1.5")
                  .children(
                    TokenField(h, {
                      label: m(msg("Agent token")),
                      ...(several
                        ? { fieldLabel: m(msg`Agent token · ${{ label: member.label }}`) }
                        : {}),
                      draft: entry,
                      environmentId: member.environmentId,
                      saved,
                      environment,
                      placeholder: m(msg("Optional")),
                      disabled: busy,
                      clearLabel: m(msg("Clear agent token")),
                    }),
                    SimlockTokenStatus(
                      h,
                      model.simlockChecks[member.environmentId]?.check,
                      // A failed check without any token is what the field falls back to, not an error.
                      draftCredential(entry) === null &&
                        (entry.clearToken || saved === undefined || saved === ""),
                      m,
                    ),
                  );
              }),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  several
                    ? m(
                        msg(
                          "Leases, drives, and streams devices. Create one per environment with simlock --gateway token create --role agent, or leave it blank to add it later. A blank token uses the machine's AGENT_DEVICE_DAEMON_AUTH_TOKEN when its AGENT_DEVICE_DAEMON_BASE_URL is this gateway.",
                        ),
                      )
                    : m(
                        msg(
                          "Leases, drives, and streams devices. Create one with simlock --gateway token create --role agent, or leave it blank to add it later. A blank token uses the machine's AGENT_DEVICE_DAEMON_AUTH_TOKEN when its AGENT_DEVICE_DAEMON_BASE_URL is this gateway.",
                        ),
                      ),
                ),
            ),
            h.div.class("grid grid-cols-2 gap-3").children(
              DraftInput(h, {
                field: "maxLeases",
                label: m(msg("Devices at once")),
                value: draft.maxLeases,
                disabled: busy,
                type: "number",
                range: [1, 20],
              }),
              DraftInput(h, {
                field: "maxLeaseMinutes",
                label: m(msg("Lease minutes")),
                value: draft.maxLeaseMinutes,
                disabled: busy,
                type: "number",
                range: [5, 240],
              }),
            ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                isNew
                  ? m(msg("A lease ends after the lease minutes even while in use."))
                  : m(
                      msg(
                        "A lease ends after the lease minutes even while in use. Saving restarts this host, which releases its devices.",
                      ),
                    ),
              ),
          ];
  return Dialog.Root(h, {
    key: "device-host-editor",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (busy ? undefined : DeviceSourcesMessage.PressedCancelDraft()),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        showClose: !busy,
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(title),
            Dialog.Description(h, dialog).children(description),
          ),
          Dialog.Panel(h).children(
            ...fields,
            problem === null
              ? null
              : h.p.attr("role", "alert").class("text-xs text-destructive").children(m(problem)),
            removed
              ? h.p
                  .attr("role", "alert")
                  .class("text-xs text-destructive")
                  .children(m(msg("This device host no longer exists.")))
              : null,
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "ghost",
              disabled: busy,
              onPress: DeviceSourcesMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: busy || checking || !valid || removed,
              onPress: DeviceSourcesMessage.PressedSaveDraft(),
            }).children(busy ? Spinner(h, { size: 12, resolve: m }) : null, m(msg("Save host"))),
          ),
        ],
      }),
  });
};

/** apps/web opens "SSH options" when the saved host already sets one. */
const savedHasSshOptions = (hosts: AgentsDeviceHosts, id: string | null) => {
  const host = id === null ? undefined : hosts.ssh.find((entry) => entry.id === id);
  return host !== undefined && (host.port !== undefined || host.identityFile !== undefined);
};

/** apps/web's SourceStatus: something on one environment in progress or needing a fix. */
interface SourceStatus {
  readonly tone: "pending" | "warning" | "error";
  readonly label: string;
  readonly detail: string | null;
  readonly action: { readonly label: string; readonly message: Msg } | null;
}

/** apps/web's SourceEnvironment: a source on one environment whose devices are on. */
interface SourceEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly added: boolean;
  readonly status: SourceStatus | null;
  /** Unknown until the environment's hub has reached the source. */
  readonly platforms: ReadonlyArray<DevicePlatformAvailability> | null;
}

interface SourceRow {
  readonly key: string;
  readonly kind: HostKind | "local";
  /** The small uppercase tag after the title, as apps/web's rows. */
  readonly tag: string | null;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** An SSH row that couldn't be matched across environments edits only these. */
  readonly only: ReadonlyArray<EnvironmentId> | null;
  /**
   * One machine or account every environment reaches the same way (an SSH host, Expo, a Simlock
   * pool), so its platforms are the same for all of them. Local simulators differ per machine.
   */
  readonly shared: boolean;
  readonly environments: ReadonlyArray<SourceEnvironment>;
  /** False when every environment holding it is locked by a managed policy: no actions. */
  readonly editable: boolean;
}

/** A row's menu key: its kind and id, and the environments of an unmatched SSH row. */
const rowKey = (kind: HostKind, id: string, only: ReadonlyArray<string> | null) =>
  only === null ? `${kind}:${id}` : `${kind}:${id}|${only.join(",")}`;

/** The row a menu key names, with the environments holding it. */
function rowOfKey(
  key: string,
  members: ReadonlyArray<DeviceHostsMember>,
): {
  readonly kind: HostKind;
  readonly id: string;
  readonly holders: ReadonlyArray<string>;
  readonly only: ReadonlyArray<EnvironmentId> | null;
} | null {
  const [head = "", onlyText] = key.split("|");
  const [kindText, ...idParts] = head.split(":");
  const kind = HostKind.literals.find((candidate) => candidate === kindText);
  if (kind === undefined) return null;
  const id = idParts.join(":");
  const only =
    onlyText === undefined
      ? null
      : members
          .map((member) => member.environmentId)
          .filter((environmentId) => onlyText.split(",").includes(environmentId));
  const holders = members
    .filter((member) =>
      (kind === "ssh"
        ? member.hosts.ssh
        : kind === "eas"
          ? member.hosts.eas
          : member.hosts.simlock
      ).some((host) => host.id === id),
    )
    .map((member) => member.environmentId)
    .filter((environmentId) => only === null || only.includes(environmentId));
  return { kind, id, holders, only };
}

/** apps/web's hostStatus: what a configured host is doing on one environment, when not working. */
function hostStatus(
  state: MemberDeviceState | undefined,
  hostId: string,
  m: M,
): SourceStatus | null {
  if (state === undefined)
    return { tone: "pending", label: m(msg("Loading")), detail: null, action: null };
  const status = state.hostStatuses[hostId];
  switch (status?.status) {
    case "ready":
      return status.incomplete.length === 0
        ? null
        : {
            tone: "warning",
            label:
              status.incomplete.length > 1
                ? m(msg("Device list may be incomplete"))
                : status.incomplete[0] === "ios"
                  ? m(msg("iOS list may be incomplete"))
                  : m(msg("Android list may be incomplete")),
            detail: status.detail,
            action: null,
          };
    case "installing":
    case "starting":
      return { tone: "pending", label: m(msg("Starting")), detail: status.detail, action: null };
    case "failed":
      return {
        tone: "error",
        label: m(msg({ context: "device host status" })`Failed`),
        detail: status.detail,
        action: null,
      };
    default:
      return null;
  }
}

const hostPlatforms = (state: MemberDeviceState | undefined, hostId: string) =>
  state?.hosts.find((host) => host.id === hostId)?.platforms ?? null;

/** apps/web's rows: every source the selected environments can open, with each one's state. */
function sourceRows(
  members: ReadonlyArray<DeviceHostsMember>,
  states: ReadonlyArray<MemberDeviceState>,
  hosts: AgentsDeviceHosts,
  model: DeviceSourcesModel,
  m: M,
): ReadonlyArray<SourceRow> {
  // Environments with devices off are left out: the switch above already says so.
  const active = members.filter((member) => member.devicesEnabled);
  const stateOf = (environmentId: string) =>
    states.find((state) => state.environmentId === environmentId);
  const held = <
    A extends { readonly id: string },
    R extends { readonly host: A; readonly ids: Readonly<Record<string, string>> },
  >(
    rows: ReadonlyArray<R>,
    status: (member: DeviceHostsMember, hostId: string, host: A) => SourceStatus | null,
  ) =>
    rows.map((row) => ({
      row,
      environments: active.map((member): SourceEnvironment => {
        const hostId = row.ids[member.environmentId];
        if (hostId === undefined)
          return {
            environmentId: member.environmentId,
            label: member.label,
            added: false,
            status: null,
            platforms: null,
          };
        return {
          environmentId: member.environmentId,
          label: member.label,
          added: true,
          status: status(member, hostId, row.host),
          platforms: hostPlatforms(stateOf(member.environmentId), hostId),
        };
      }),
    }));
  const ssh = sshRows(members);
  const sshEntries = held(ssh.rows, (member, hostId, host) => {
    const state = stateOf(member.environmentId);
    const testing = Object.entries(model.sshChecks).some(
      ([key, check]) => key.startsWith(`row:${host.id}\u0000`) && check.status === "pending",
    );
    const status: SourceStatus | null = testing
      ? { tone: "pending", label: m(msg("Testing connection")), detail: null, action: null }
      : hostStatus(state, hostId, m);
    return status?.tone === "error" && state?.supportsHostRetry === true
      ? {
          ...status,
          label: m(msg("Can't connect")),
          action: {
            label: m(msg("Retry")),
            message: DeviceSourcesMessage.PressedRetryHost({
              environmentId: member.environmentId,
              id: hostId,
            }),
          },
        }
      : status;
  });
  const byId = (list: (member: DeviceHostsMember) => ReadonlyArray<{ readonly id: string }>) =>
    hostsById(members, list);
  const easIds = new Map(byId((member) => member.hosts.eas).map((row) => [row.host.id, row.ids]));
  const simlockIds = new Map(
    byId((member) => member.hosts.simlock).map((row) => [row.host.id, row.ids]),
  );
  const plainStatus = (member: DeviceHostsMember, hostId: string) =>
    hostStatus(stateOf(member.environmentId), hostId, m);
  return [
    {
      key: "local",
      kind: "local",
      tag: null,
      id: "local",
      title: m(msg("Local simulators")),
      description:
        members.length > 1
          ? m(msg("Simulators and emulators installed on each environment's own machine."))
          : m(msg("Simulators and emulators installed on this environment's machine.")),
      only: null,
      shared: false,
      editable: true,
      environments: active.map((member): SourceEnvironment => {
        const state = stateOf(member.environmentId);
        const local = state?.hosts.find((host) => host.kind === "local");
        const status = hostStatus(state, local?.id ?? "", m);
        return {
          environmentId: member.environmentId,
          label: member.label,
          added: true,
          platforms: local?.platforms ?? null,
          status:
            status?.tone === "error"
              ? {
                  ...status,
                  action: {
                    label: m(msg("Refresh")),
                    message: DeviceSourcesMessage.PressedRetryHost({
                      environmentId: member.environmentId,
                      id: local?.id ?? null,
                    }),
                  },
                }
              : status,
        };
      }),
    },
    ...sshEntries.map(({ row, environments }) => {
      const only = ssh.grouped ? null : row.holders;
      return {
        key: rowKey("ssh", row.host.id, only),
        kind: "ssh" as const,
        tag: "SSH",
        id: row.host.id,
        title: row.host.label,
        description: row.host.target,
        only,
        shared: true,
        editable: true,
        environments,
      };
    }),
    ...held(
      hosts.eas.map((host) => ({ host, ids: easIds.get(host.id) ?? {} })),
      plainStatus,
    ).map(({ row: { host }, environments }) => ({
      key: rowKey("eas", host.id, null),
      kind: "eas" as const,
      tag: "Expo",
      id: host.id,
      title: host.label,
      description: m(
        msg`Up to ${plural({ sessions: host.maxConcurrentSessions }, { one: gtPart`${{ sessions: host.maxConcurrentSessions }} session`, other: gtPart`${{ sessions: host.maxConcurrentSessions }} sessions` })} at once, each stopped after ${{ maxMinutes: host.maxSessionMinutes }} min or ${{ idleMinutes: host.idleMinutes }} idle min`,
      ),
      only: null,
      shared: true,
      editable: true,
      environments,
    })),
    ...held(
      hosts.simlock.map((host) => ({ host, ids: simlockIds.get(host.id) ?? {} })),
      plainStatus,
    ).map(({ row: { host }, environments }) => ({
      key: rowKey("simlock", host.id, null),
      kind: "simlock" as const,
      tag: "Simlock",
      id: host.id,
      title: host.label,
      description: `${host.gatewayUrl.replace(/^https?:\/\//, "")} · ${m(
        msg`${plural({ count: host.maxLeases }, { one: gtPart`Up to ${{ count: host.maxLeases }} device at once, each released after ${{ minutes: host.maxLeaseMinutes }} min`, other: gtPart`Up to ${{ count: host.maxLeases }} devices at once, each released after ${{ minutes: host.maxLeaseMinutes }} min` })}`,
      )}`,
      only: null,
      shared: true,
      environments,
      editable: simlockMembers(members).some((member) =>
        member.hosts.simlock.some((candidate) => candidate.id === host.id),
      ),
    })),
  ];
}

// apps/web's AppleIcon and AndroidIcon (components/Icons.tsx), filled glyphs lucide lacks.
const PLATFORM_ICONS = [
  {
    platform: "ios",
    label: "iOS",
    paths: [
      "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701",
    ],
  },
  {
    platform: "android",
    label: "Android",
    paths: [
      "M5 10a7 7 0 0 1 14 0H5Zm4-4a.8.8 0 1 0 0 1.6A.8.8 0 0 0 9 6Zm6 0a.8.8 0 1 0 0 1.6A.8.8 0 0 0 15 6Z",
      "M5 11h14v7a2 2 0 0 1-2 2v2a1.5 1.5 0 0 1-3 0v-2h-4v2a1.5 1.5 0 0 1-3 0v-2a2 2 0 0 1-2-2v-7Z",
      "M1 12.5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0Z",
      "M20 12.5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0Z",
    ],
  },
] as const;

/**
 * apps/web's PlatformIcon: solid where the platform is available, muted where not, a dot when
 * only some environments have it, and a hover card saying where it stands on each environment.
 */
const PlatformIcon = (
  h: H,
  row: SourceRow,
  entry: (typeof PLATFORM_ICONS)[number],
  known: ReadonlyArray<SourceEnvironment>,
  model: DeviceSourcesModel,
  m: M,
) => {
  const key = `${row.key}#${entry.platform}`;
  const availability = (environment: SourceEnvironment) =>
    environment.platforms?.find((candidate) => candidate.platform === entry.platform);
  const availableOn = known.filter((environment) => availability(environment)?.available === true);
  const several = row.environments.length > 1;
  const available = availableOn.length > 0;
  const partial = available && availableOn.length < known.length;
  // A shared source usually answers the same everywhere, so its answer is given once. Each
  // environment still signs in to it on its own, which is where they can differ.
  const sharedAnswer = known.map(availability).find((answer) => answer !== undefined);
  const uniform = known.every(
    (environment) =>
      availability(environment)?.available === sharedAnswer?.available &&
      availability(environment)?.reason === sharedAnswer?.reason,
  );
  const unavailableOn = known.filter(
    (environment) => availability(environment)?.available !== true,
  );
  const connected = row.environments.filter((environment) => environment.added);
  const notAdded = row.environments.filter((environment) => !environment.added);
  const platformLabel = entry.label;
  const groups: ReadonlyArray<readonly [string, ReadonlyArray<SourceEnvironment>, boolean]> = [
    ...(uniform
      ? [[m(msg("Connected")), connected, false] as const]
      : [
          [m(msg({ context: "device platform status" })`Available`), availableOn, false] as const,
          [m(msg("Not available")), unavailableOn, true] as const,
        ]),
    [m(msg("Not added")), notAdded, false] as const,
  ];
  const details = row.shared
    ? [
        uniform && !available && sharedAnswer?.reason
          ? h.p.class("mt-1 text-xs text-muted-foreground").children(sharedAnswer.reason)
          : null,
        several
          ? h.dl.class("mt-2 space-y-1.5 text-xs").children(
              groups.map(([heading, environments, withReason]) =>
                environments.length === 0
                  ? null
                  : h.div.key(heading).children(
                      h.dt.class("text-muted-foreground").children(heading),
                      environments.map((environment) => {
                        const reason = withReason ? availability(environment)?.reason : undefined;
                        return h.dd
                          .key(environment.environmentId)
                          .children(
                            h.span
                              .attr("dir", "auto")
                              .class("block truncate")
                              .children(environment.label),
                            reason
                              ? h.span.class("block text-muted-foreground").children(reason)
                              : null,
                          );
                      }),
                    ),
              ),
            )
          : null,
      ]
    : [
        several
          ? h.dl.class("mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs").children(
              known.flatMap((environment) => {
                const answer = availability(environment);
                return [
                  h.dt
                    .key(`${environment.environmentId}-label`)
                    .class("text-muted-foreground")
                    .children(environment.label),
                  h.dd
                    .key(`${environment.environmentId}-value`)
                    .class(answer?.available ? "" : "text-muted-foreground")
                    .children(
                      answer?.available
                        ? m(msg({ context: "device platform status" })`Available`)
                        : (answer?.reason ?? m(msg("Not available"))),
                    ),
                ];
              }),
            )
          : !available
            ? h.p
                .class("mt-1 text-xs text-muted-foreground")
                .children(
                  (known[0] && availability(known[0])?.reason) ??
                    m(msg("Not set up on this machine.")),
                )
            : null,
      ];
  return Popover.Root(h, {
    key: `platform-${key}`,
    props: { open: model.platformOpen === key, side: "top", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => DeviceSourcesMessage.RequestedOpenPlatform({ key }),
      onClose: () => DeviceSourcesMessage.RequestedClosePlatform(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: h.button, openOnHover: true, delay: 150, closeDelay: 100 })
          .attr("type", "button")
          .attr(
            "aria-label",
            available
              ? m(msg`${{ source: row.title }}: ${{ platform: platformLabel }} available`)
              : m(msg`${{ source: row.title }}: ${{ platform: platformLabel }} not available`),
          )
          .class(
            "relative grid size-6 shrink-0 place-items-center rounded-md focus-visible:outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            available ? "text-foreground" : "text-muted-foreground/45",
          )
          .children(
            h
              .el("svg")
              .attrs({ viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" })
              .attr("class", entry.platform === "ios" ? "size-3.5 -translate-y-px" : "size-3.5")
              .children(
                entry.paths.map((d, index) => h.el("path").key(String(index)).attrs({ d })),
              ),
            partial
              ? h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute top-0.5 right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-background",
                  )
              : null,
          ),
        Popover.Content(h, popover, {
          popupClass: "w-64 max-w-[calc(100vw-2rem)]",
          children: [
            h.p
              .class("text-sm font-medium")
              .children(
                available
                  ? partial
                    ? m(msg`${{ platform: platformLabel }} available on some`)
                    : m(msg`${{ platform: platformLabel }} available`)
                  : m(msg`${{ platform: platformLabel }} not available`),
              ),
            ...details,
          ],
        }),
      ),
  });
};

/** apps/web's SourcePlatforms: one icon per platform any environment's hub has reported. */
const SourcePlatforms = (h: H, row: SourceRow, model: DeviceSourcesModel, m: M) => {
  const known = row.environments.filter(
    (environment) => environment.added && environment.platforms !== null,
  );
  return PLATFORM_ICONS.filter((entry) =>
    known.some((environment) =>
      environment.platforms?.some((candidate) => candidate.platform === entry.platform),
    ),
  ).map((entry) => PlatformIcon(h, row, entry, known, model, m));
};

const RowActions = (h: H, row: SourceRow, model: DeviceSourcesModel, m: M) => {
  const disabled = model.busy || model.draft !== null;
  const items = [
    ...(row.kind === "ssh" ? [{ value: "test", label: m(msg("Test connection")) }] : []),
    { value: "remove", label: m(msg({ context: "verb, removes a device source" })`Remove`) },
  ];
  return h.div.class("flex shrink-0 items-center gap-1").children(
    Button(h, {
      variant: "outline",
      size: "sm",
      disabled,
      onPress:
        row.kind === "local"
          ? undefined
          : DeviceSourcesMessage.PressedEditHost({ kind: row.kind, id: row.id, only: row.only }),
    })
      .attr("aria-label", m(msg`Edit ${{ name: row.title }}`))
      .children(m(msg("Edit"))),
    Menu.Root(h, {
      key: `row-menu-${row.key}`,
      props: { open: model.menu === row.key, items, side: "bottom", align: "end" },
      onEmit: Menu.events(h, {
        onOpen: () => DeviceSourcesMessage.RequestedOpenMenu({ menu: row.key }),
        onClose: () => DeviceSourcesMessage.RequestedCloseMenu(),
        onPick: (value) => DeviceSourcesMessage.PickedMenuItem({ menu: row.key, value }),
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Button(h, {
            variant: "ghost-muted",
            size: "icon-sm",
            disabled,
            element: menu.trigger({ element: h.button }),
          })
            .attr("aria-label", m(msg("More")))
            .children(LucideIcon(h, EllipsisVertical)),
          Menu.Popup(h, menu).children(
            items.map((item) =>
              Menu.Item(h, menu, {
                value: item.value,
                variant: item.value === "remove" ? "destructive" : "default",
              })
                .key(item.value)
                .children(item.label),
            ),
          ),
        ),
    }),
  );
};

/** apps/web's DeviceSourceRow: per-environment problems, a pending status, platforms, actions. */
const HostRow = (h: H, row: SourceRow, model: DeviceSourcesModel, m: M) => {
  const several = row.environments.length > 1;
  const issues = row.environments.flatMap((environment) =>
    environment.status === null ? [] : [{ environment, status: environment.status }],
  );
  const problems = issues.filter(({ status }) => status.tone !== "pending");
  const pending = issues.find(({ status }) => status.tone === "pending");
  return h.div
    .key(row.key)
    .class("flex items-center gap-3 border-t border-border/60 px-3 py-3 first:border-t-0 sm:px-4")
    .children(
      h.div.class("min-w-0 flex-1").children(
        h.div
          .class("flex min-w-0 items-center gap-1.5")
          .children(
            h.p.class("truncate text-sm font-medium").children(row.title),
            row.tag
              ? h.span
                  .class(
                    "shrink-0 rounded border border-border px-1 text-3xs uppercase tracking-wide text-muted-foreground",
                  )
                  .children(row.tag)
              : null,
          ),
        h.p.class("break-words text-xs text-muted-foreground").children(row.description),
        problems.map(({ environment, status }) => {
          const detailsKey = `${row.key}@details:${environment.environmentId}`;
          return h.p
            .key(environment.environmentId)
            .attr("role", "status")
            .class(
              "mt-1 flex flex-wrap items-center gap-1.5 text-xs",
              status.tone === "error" ? "text-destructive" : "text-warning",
            )
            .children(
              h.span
                .class("min-w-0 break-words")
                .children(
                  several ? `${environment.label}: ` : "",
                  status.tone === "error" && !several && status.detail
                    ? status.detail
                    : status.label,
                ),
              status.detail && (several || status.tone === "warning")
                ? Popover.Root(h, {
                    key: detailsKey,
                    props: {
                      open: model.platformOpen === detailsKey,
                      side: "bottom",
                      align: "start",
                    },
                    onEmit: Popover.events(h, {
                      onOpen: () => DeviceSourcesMessage.RequestedOpenPlatform({ key: detailsKey }),
                      onClose: () => DeviceSourcesMessage.RequestedClosePlatform(),
                    }),
                    view: (popover) =>
                      h.span.class("contents").children(
                        popover
                          .trigger({ element: h.button })
                          .attr("type", "button")
                          .class(inlineButtonClass())
                          .children(m(msg("Details"))),
                        Popover.Content(h, popover, {
                          popupClass: "w-96 max-w-[calc(100vw-2rem)] py-2",
                          children: [
                            h.p
                              .class(
                                "whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground",
                              )
                              .children(status.detail),
                          ],
                        }),
                      ),
                  })
                : null,
              status.action === null
                ? null
                : h.button
                    .attr("type", "button")
                    .class(inlineButtonClass())
                    .on("click", status.action.message)
                    .children(status.action.label),
            );
        }),
      ),
      pending === undefined
        ? h.div
            .class("flex shrink-0 items-center gap-0.5")
            .children(SourcePlatforms(h, row, model, m))
        : h.span
            .attr("role", "status")
            .class("flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground")
            .children(Spinner(h, { size: 12, resolve: m }), pending.status.label),
      row.kind === "local" || !row.editable ? null : RowActions(h, row, model, m),
    );
};

const save = (patches: ReadonlyArray<EnvironmentPatch>, title: string) =>
  SaveDeviceHosts.make({ patches }).pipe(
    Command.map((results) => DeviceSourcesMessage.CompletedSaveHosts({ title, results })),
  );

/** apps/web's "… not saved everywhere" / "… not removed everywhere" titles. */
const saveTitle = (kind: HostKind, remove: boolean) =>
  kind === "ssh"
    ? remove
      ? msg("Device host not removed everywhere")
      : msg("Device host not saved everywhere")
    : kind === "eas"
      ? remove
        ? msg("Expo host not removed everywhere")
        : msg("Expo host not saved everywhere")
      : remove
        ? msg("Simlock host not removed everywhere")
        : msg("Simlock host not saved everywhere");

const withoutDraftCheck = (checks: { readonly [key: string]: Check }) =>
  Object.fromEntries(Object.entries(checks).filter(([key]) => !key.startsWith("draft")));

/**
 * Starts a connection test from every target, as apps/web's useHostConnectionChecks does: a
 * disconnected environment fails at once, the rest are pending until they answer.
 */
const startSshChecks = (
  scope: string,
  host: SshDeviceHostConfig,
  targets: ReadonlyArray<DeviceCheckTarget>,
  m: M,
) => ({
  checks: (checks: DeviceSourcesModel["sshChecks"]) => ({
    ...Object.fromEntries(
      Object.entries(checks).filter(([key]) => !key.startsWith(`${scope}\u0000`)),
    ),
    ...Object.fromEntries(
      targets.map((target): [string, SshTargetCheck] => [
        checkKey(scope, target.environmentId),
        target.connected
          ? { status: "pending", platforms: [], error: null }
          : { status: "failed", platforms: [], error: m(msg("Environment disconnected")) },
      ]),
    ),
  }),
  commands: targets
    .filter((target) => target.connected)
    .map((target) =>
      TestSshDeviceHost.make({ host, environmentId: target.environmentId }).pipe(
        sshCheckResult(scope, target.environmentId),
      ),
    ),
});

const targetsOf = (queries: {
  readonly targets: AsyncResult.AsyncResult<ReadonlyArray<DeviceCheckTarget>, never>;
}) => (AsyncResult.isSuccess(queries.targets) ? queries.targets.value : []);

// Sorted, so a reconnect in another order keys the same query.
const connectedTargetIds = (queries: Parameters<typeof targetsOf>[0]) =>
  targetsOf(queries)
    .filter((target) => target.connected)
    .map((target) => target.environmentId)
    .toSorted();

const SIMLOCK_CHECKING: Check = {
  ok: false,
  pending: true,
  message: msg("Checking…"),
  detail: null,
};

/**
 * apps/web checks each environment's agent token on that environment as soon as the shared
 * fields are valid, and again whenever the gateway or that token changes: a typed token, else
 * the saved one, else the machine's own.
 */
const simlockCheck = (draft: Draft, member: DeviceHostsMember) => {
  const shared = buildSimlock(draft, draft.originalId ?? "draft", "token");
  if (Option.isNone(shared)) return null;
  const entry = tokenOf(draft, member.environmentId);
  const credential = draftCredential(entry);
  const saved = member.hosts.simlock.find((host) => host.id === draft.originalId)?.agentToken;
  const hostId =
    credential === null && !entry.clearToken && saved !== undefined && saved !== ""
      ? draft.originalId
      : null;
  const gatewayUrl = shared.value.gatewayUrl;
  const environmentId = member.environmentId;
  const key = JSON.stringify([
    gatewayUrl,
    credential === null || !Redacted.isRedacted(credential)
      ? credential
      : Redacted.value(credential),
    hostId,
  ]);
  return {
    key,
    command: CheckSimlockIdentity.make({
      environmentId,
      gatewayUrl,
      hostId,
      agentToken: credential,
    }).pipe(
      Command.match({
        onSuccess: (identity) =>
          DeviceSourcesMessage.CompletedCheckSimlockToken({
            environmentId,
            key,
            ok: true,
            detail: null,
            message:
              identity.tokenSource === "env"
                ? asText(
                    msg`Using this machine's agent-device token (${{ signedInAs: identity.signedInAs }}).`,
                  )
                : asText(msg`Accepted as ${{ signedInAs: identity.signedInAs }}.`),
          }),
        onFailure: (error) =>
          DeviceSourcesMessage.CompletedCheckSimlockToken({
            environmentId,
            key,
            ok: false,
            message: "",
            detail: SettingsAgentsApi.settingsAgentsErrorText(error),
          }),
      }),
    ),
  };
};

/** The model fields and commands that keep each environment's token check in step with `draft`. */
const followSimlockCheck = (
  model: DeviceSourcesModel,
  draft: Draft | null,
  members: ReadonlyArray<DeviceHostsMember>,
) => {
  if (draft === null || draft.kind !== "simlock")
    return { fields: {}, commands: [] as ReadonlyArray<SimlockCheckCommand> };
  const simlockChecks: Record<string, { key: string; check: Check }> = {};
  const commands: Array<SimlockCheckCommand> = [];
  for (const member of members) {
    const next = simlockCheck(draft, member);
    if (next === null) continue;
    const current = model.simlockChecks[member.environmentId];
    if (current !== undefined && current.key === next.key) {
      simlockChecks[member.environmentId] = current;
      continue;
    }
    simlockChecks[member.environmentId] = { key: next.key, check: SIMLOCK_CHECKING };
    commands.push(next.command);
  }
  return { fields: { simlockChecks }, commands };
};
type SimlockCheckCommand = NonNullable<ReturnType<typeof simlockCheck>>["command"];

/** Asks each machine which gateway its agent-device uses, to start a new host there. */
const detectSimlockGateway = (environmentId: EnvironmentId) =>
  CheckSimlockIdentity.make({
    environmentId,
    gatewayUrl: null,
    hostId: null,
    agentToken: null,
  }).pipe(
    Command.match({
      onSuccess: (identity) =>
        DeviceSourcesMessage.DetectedSimlockGateway({ gatewayUrl: identity.gatewayUrl ?? null }),
      onFailure: () => DeviceSourcesMessage.DetectedSimlockGateway({ gatewayUrl: null }),
    }),
  );

const evolveDraft = (draft: Draft | null, update: Partial<Draft>) =>
  draft === null ? null : { ...draft, ...update };

/** Changes the Expo field (null) or one environment's Simlock token field. */
const evolveToken = (
  draft: Draft | null,
  environmentId: EnvironmentId | null,
  update: (entry: TokenEntry) => Partial<TokenEntry>,
): Draft | null => {
  if (draft === null) return null;
  if (environmentId === null) return { ...draft, ...update(draft) };
  const entry = tokenOf(draft, environmentId);
  return { ...draft, tokens: { ...draft.tokens, [environmentId]: { ...entry, ...update(entry) } } };
};

/** A token edit drops the checks that answered for the old token and asks again. */
const afterTokenChange = (
  model: DeviceSourcesModel,
  draft: Draft | null,
  members: ReadonlyArray<DeviceHostsMember>,
) => {
  const checks = withoutDraftCheck(model.checks);
  const follow = followSimlockCheck({ ...model, checks }, draft, members);
  return {
    fields: { draft, checks, easApps: null, ...follow.fields },
    commands: follow.commands,
  };
};

/** Every token field holds something that can be saved. */
const tokensValid = (draft: Draft) =>
  draft.kind === "simlock"
    ? Object.values(draft.tokens).every((entry) => entry.tokenValid)
    : draft.tokenValid;

const NEW_DRAFT = (kind: HostKind): Draft => ({
  ...EMPTY_DRAFT,
  kind,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the product name seeds the host name
  label: kind === "eas" ? "Expo Simulators" : kind === "simlock" ? "Simlock" : "",
});

// An empty select value draws as a placeholder, so "From the thread's project" gets a stand-in.
const FROM_THREAD_PROJECT = "__thread-project__";

const EAS_CHECKING: Check = {
  ok: false,
  pending: true,
  message: msg("Checking the Expo account…"),
  detail: null,
};

/**
 * Checks the credential the draft would save, as apps/web does: a typed token, else the saved
 * one, else none at all (sent empty, so the server doesn't fall back to a token Save drops).
 */
const checkEasAccount = (draft: Draft, hosts: AgentsDeviceHosts | null) => {
  const credential = draftCredential(draft);
  const saved = hosts?.eas.find((host) => host.id === draft.originalId)?.accessToken;
  const useSaved = credential === null && !draft.clearToken && saved !== undefined && saved !== "";
  return CheckEasAccount.make({
    hostId: useSaved ? draft.originalId : null,
    accessToken: credential ?? (useSaved ? null : emptyToken),
  }).pipe(
    Command.match({
      onSuccess: (account) =>
        DeviceSourcesMessage.CompletedCheckEasAccount({ account, error: null }),
      onFailure: (error) =>
        DeviceSourcesMessage.CompletedCheckEasAccount({
          account: null,
          error: SettingsAgentsApi.settingsAgentsErrorText(error),
        }),
    }),
  );
};

/** The SSH, Expo and Simlock host lists from apps/web's DeviceSourcesSettings. */
export const AgentsDeviceSources = Html.component({
  name: "AgentsDeviceSources",
  props: Schema.Struct({
    environmentId: Schema.NullOr(EnvironmentId),
    devicesEnabled: Schema.Boolean,
    /** A project is in scope: sources are environment-wide, so they show read-only. */
    locked: Schema.optional(Schema.Boolean),
  }),
  model: DeviceSourcesModel,
  message: DeviceSourcesMessage,
  reads: { i18n: I18n },
  queries: {
    hosts: {
      query: GetAgentsDeviceHosts,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    targets: {
      query: LiveDeviceCheckTargets,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // Keyed on the machines the checks can reach, so one that connects later is read too.
    members: {
      query: GetDeviceHostsAcrossEnvironments,
      args: ({ props, queries }) => ({
        environmentId: props.environmentId,
        connected: connectedTargetIds(queries),
      }),
    },
    states: {
      query: LiveDeviceStatesAcrossEnvironments,
      args: ({ props, queries }) => ({
        environmentId: props.environmentId,
        connected: connectedTargetIds(queries),
      }),
    },
  },
})
  .make({
    init: () => ({
      menu: null,
      draft: null,
      removing: null,
      checks: {},
      sshChecks: {},
      sshChecksOpen: null,
      simlockChecks: {},
      easApps: null,
      platformOpen: null,
      busy: false,
      error: null,
    }),
    update: {
      RequestedOpenMenu: ($, { menu }) => $.evolve({ menu }),
      RequestedCloseMenu: ($) => $.evolve({ menu: null }),
      PickedMenuItem: ($, { menu, value }) => {
        const closed = $.evolve({ menu: null });
        if (menu === "add") {
          const kind = HostKind.literals.find((candidate) => candidate === value);
          if (kind === undefined) return closed;
          const draft = NEW_DRAFT(kind);
          const opened = closed.evolve({
            draft,
            removing: null,
            easApps: null,
            checks: (checks) =>
              kind === "eas"
                ? { ...withoutDraftCheck(checks), draft: EAS_CHECKING }
                : withoutDraftCheck(checks),
          });
          // apps/web checks the Expo account as the editor opens, and starts a Simlock host at
          // the gateway this machine already uses.
          return kind === "eas"
            ? opened.run(checkEasAccount(draft, hostsOf($.queries)))
            : kind === "simlock"
              ? opened
                  .evolve({ simlockChecks: {} })
                  .run(
                    ...membersOf($.queries).map((member) =>
                      detectSimlockGateway(member.environmentId),
                    ),
                  )
              : opened;
        }
        const hosts = hostsOf($.queries);
        const row = rowOfKey(menu, membersOf($.queries));
        if (hosts === null || row === null) return closed;
        const { kind, id } = row;
        if (value === "test") {
          const host = hosts.ssh.find((entry) => entry.id === id);
          if (host === undefined) return closed;
          const started = startSshChecks(
            `row:${id}`,
            host,
            targetsOf($.queries),
            messagesFor($.reads.i18n.locale),
          );
          return closed.evolve({ sshChecks: started.checks }).run(...started.commands);
        }
        const removal = removalPatches(row, membersOf($.queries));
        const m = messagesFor($.reads.i18n.locale);
        return "problem" in removal
          ? closed.send(
              Toast.Owner,
              Toast.add({
                id: "device-host-save",
                variant: "error",
                title: m(msg("Device host not saved")),
                description: m(removal.problem),
              }),
            )
          : closed
              .evolve({ busy: true, error: null })
              .run(save(removal.patches, m(saveTitle(kind, true))));
      },
      PressedAddHost: ($, { kind }) => {
        const draft = NEW_DRAFT(kind);
        const opened = $.evolve({
          draft,
          removing: null,
          easApps: null,
          checks: (checks) =>
            kind === "eas"
              ? { ...withoutDraftCheck(checks), draft: EAS_CHECKING }
              : withoutDraftCheck(checks),
        });
        return kind === "eas"
          ? opened.run(checkEasAccount(draft, hostsOf($.queries)))
          : kind === "simlock"
            ? opened
                .evolve({ simlockChecks: {} })
                .run(
                  ...membersOf($.queries).map((member) =>
                    detectSimlockGateway(member.environmentId),
                  ),
                )
            : opened;
      },
      PressedEditHost: ($, { kind, id, only }) => {
        const hosts = hostsOf($.queries);
        const members = membersOf($.queries);
        const opening = hosts ? draftFromHost(kind, id, hosts, members) : null;
        if (opening === null) return $.model;
        const draft = { ...opening, only };
        const opened = $.evolve({
          draft,
          removing: null,
          easApps: null,
          checks: (checks) =>
            kind === "eas"
              ? { ...withoutDraftCheck(checks), draft: EAS_CHECKING }
              : withoutDraftCheck(checks),
        });
        if (kind === "eas") return opened.run(checkEasAccount(draft, hosts));
        const follow = followSimlockCheck({ ...$.model, simlockChecks: {} }, draft, members);
        return opened.evolve({ simlockChecks: {}, ...follow.fields }).run(...follow.commands);
      },
      ChangedDraftField: ($, { field, value }) => {
        const draft = evolveDraft($.model.draft, {
          [field]: value,
          ...(field === "gatewayUrl" ? { gatewayEdited: true } : {}),
        });
        const follow = followSimlockCheck($.model, draft, membersOf($.queries));
        return $.evolve({ draft, ...follow.fields }).run(...follow.commands);
      },
      // A check answers for the token it was asked about, so editing the token drops it.
      ChangedDraftToken: ($, { environmentId, value }) => {
        const next = afterTokenChange(
          $.model,
          evolveToken($.model.draft, environmentId, () => ({ token: value })),
          membersOf($.queries),
        );
        return $.evolve(next.fields).run(...next.commands);
      },
      PressedClearToken: ($, { environmentId }) => {
        const next = afterTokenChange(
          $.model,
          evolveToken($.model.draft, environmentId, () => ({
            clearToken: true,
            token: emptyToken,
            tokenSecret: null,
            tokenValid: true,
          })),
          membersOf($.queries),
        );
        return $.evolve(next.fields).run(...next.commands);
      },
      // Leaving a saved reference clears it; a saved literal comes back, as apps/web does.
      ChangedDraftSecret: ($, { environmentId, secret }) => {
        const current = $.model.draft;
        if (current === null) return $.model;
        const members = membersOf($.queries);
        const hosts = hostsOf($.queries);
        const saved =
          current.kind === "eas"
            ? hosts?.eas.find((host) => host.id === current.originalId)?.accessToken
            : members
                .find((member) => member.environmentId === environmentId)
                ?.hosts.simlock.find((host) => host.id === current.originalId)?.agentToken;
        const next = afterTokenChange(
          $.model,
          evolveToken(current, environmentId, (entry) => ({
            tokenSecret: secret,
            clearToken: secret === null ? savedSecret(saved) !== null || entry.clearToken : false,
          })),
          members,
        );
        return $.evolve(next.fields).run(...next.commands);
      },
      ChangedTokenValidity: ($, { environmentId, valid }) =>
        $.evolve({
          draft: (draft) => evolveToken(draft, environmentId, () => ({ tokenValid: valid })),
        }),
      DetectedSimlockGateway: ($, { gatewayUrl }) => {
        const current = $.model.draft;
        if (
          gatewayUrl === null ||
          current === null ||
          current.kind !== "simlock" ||
          current.gatewayEdited ||
          current.gatewayUrl !== ""
        )
          return $.model;
        const draft = { ...current, gatewayUrl };
        const follow = followSimlockCheck($.model, draft, membersOf($.queries));
        return $.evolve({ draft, ...follow.fields }).run(...follow.commands);
      },
      PressedCancelDraft: ($) => $.evolve({ draft: null }),
      PressedSaveDraft: ($) => {
        const draft = $.model.draft;
        if (draft === null || $.model.busy || !tokensValid(draft)) return $.model;
        if (draftHostRemoved(draft, membersOf($.queries))) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        const plan = draftPatches(draft, membersOf($.queries));
        if (plan === "invalid") return $.model;
        if ("problem" in plan)
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "device-host-save",
              variant: "error",
              title: m(msg("Device host not saved")),
              description: m(plan.problem),
            }),
          );
        return $.evolve({ busy: true, error: null }).run(
          save(plan.patches, m(saveTitle(draft.kind, false))),
        );
      },
      // apps/web closes the editor only when every environment took the change.
      CompletedSaveHosts: ($, { title, results }) => {
        const failed = results.filter((result) => result.error !== null);
        if (failed.length === 0) return $.evolve({ busy: false, draft: null, removing: null });
        const members = membersOf($.queries);
        const name = (environmentId: string) =>
          members.find((member) => member.environmentId === environmentId)?.label ?? environmentId;
        return $.evolve({ busy: false }).send(
          Toast.Owner,
          Toast.add({
            id: "device-host-save",
            variant: "error",
            title,
            description: failed
              .map((result) => `${name(result.environmentId)}: ${result.error ?? ""}`)
              .join("\n"),
          }),
        );
      },
      PressedRemoveHost: ($, { kind, id }) => $.evolve({ removing: { kind, id } }),
      PressedCancelRemove: ($) => $.evolve({ removing: null }),
      PressedConfirmRemove: ($) => {
        const removing = $.model.removing;
        if (removing === null) return $.model;
        const members = membersOf($.queries);
        const row = rowOfKey(rowKey(removing.kind, removing.id, null), members);
        if (row === null) return $.model;
        const removal = removalPatches(row, members);
        const m = messagesFor($.reads.i18n.locale);
        return "problem" in removal
          ? $.send(
              Toast.Owner,
              Toast.add({
                id: "device-host-save",
                variant: "error",
                title: m(msg("Device host not saved")),
                description: m(removal.problem),
              }),
            )
          : $.evolve({ busy: true, error: null }).run(
              save(removal.patches, m(saveTitle(removing.kind, true))),
            );
      },
      PressedTestDraft: ($) => {
        const draft = $.model.draft;
        if (draft === null) return $.model;
        const host = sshTestHost(draft);
        const scope = sshCheckKey(draft);
        const targets = targetsOf($.queries);
        if (
          Option.isNone(host) ||
          resultsFor($.model, scope, targets).some(({ check }) => check.status === "pending")
        )
          return $.model;
        const started = startSshChecks(
          scope,
          host.value,
          targets,
          messagesFor($.reads.i18n.locale),
        );
        return $.evolve({ sshChecks: started.checks }).run(...started.commands);
      },
      PressedTestHost: ($, { id }) => {
        const host = hostsOf($.queries)?.ssh.find((entry) => entry.id === id);
        if (host === undefined) return $.model;
        const started = startSshChecks(
          `row:${id}`,
          host,
          targetsOf($.queries),
          messagesFor($.reads.i18n.locale),
        );
        return $.evolve({ sshChecks: started.checks }).run(...started.commands);
      },
      ToggledSshChecks: ($, { key, open }) => $.evolve({ sshChecksOpen: { key, open } }),
      CompletedSshCheck: ($, { scope, environmentId, check }) => {
        const key = checkKey(scope, environmentId);
        // A newer test of the same scope replaced this one's pending entry.
        if ($.model.sshChecks[key]?.status !== "pending") return $.model;
        const sshChecks = { ...$.model.sshChecks, [key]: check };
        const next = $.evolve({ sshChecks });
        if (!scope.startsWith("row:")) return next;
        // apps/web reports a row's test as one toast once every environment answered.
        const targets = targetsOf($.queries);
        const results = targets.map((target) => ({
          target,
          check: sshChecks[checkKey(scope, target.environmentId)],
        }));
        if (results.some((result) => result.check?.status === "pending")) return next;
        const m = messagesFor($.reads.i18n.locale);
        const hostId = scope.slice("row:".length);
        const label = hostsOf($.queries)?.ssh.find((host) => host.id === hostId)?.label ?? hostId;
        const failed = results.filter((result) => result.check?.status === "failed");
        return next
          .evolve({
            sshChecks: Object.fromEntries(
              Object.entries(sshChecks).filter(([entry]) => !entry.startsWith(`${scope}\u0000`)),
            ),
          })
          .send(
            Toast.Owner,
            Toast.add({
              id: `device-host-test-${hostId}`,
              variant: failed.length > 0 ? "error" : "success",
              title:
                failed.length > 0
                  ? m(
                      msg`${plural(
                        { count: failed.length },
                        {
                          one: gtPart`${{ host: label }}: ${{ count: failed.length }} of ${{ total: targets.length }} environments failed`,
                          other: gtPart`${{ host: label }}: ${{ count: failed.length }} of ${{ total: targets.length }} environments failed`,
                        },
                      )}`,
                    )
                  : m(msg`${{ host: label }}: connection checks passed`),
              description:
                failed.length > 0
                  ? failed
                      .map(
                        ({ target, check }) =>
                          `${target.label}: ${check?.error ?? m(msg({ context: "connection check result" })`failed`)}`,
                      )
                      .join("\n")
                  : m(msg("Connected or already available locally on each selected environment.")),
            }),
          );
      },
      PressedCheckEasAccount: ($) => {
        const draft = $.model.draft;
        if (draft === null) return $.model;
        return $.evolve({ checks: (checks) => ({ ...checks, draft: EAS_CHECKING }) }).run(
          checkEasAccount(draft, hostsOf($.queries)),
        );
      },
      // A token edit since the check started dropped its pending line; its answer is stale.
      CompletedCheckEasAccount: ($, { account, error }) =>
        $.model.checks["draft"]?.pending !== true
          ? $.model
          : $.evolve({
              easApps: account,
              checks: (checks) => ({
                ...checks,
                draft:
                  account === null
                    ? error === null
                      ? {
                          ok: false,
                          pending: false,
                          message: msg("Could not check the Expo account"),
                          detail: null,
                        }
                      : { ok: false, pending: false, message: "", detail: error }
                    : {
                        ok: true,
                        pending: false,
                        message: asText(
                          account.credentialSource === "env"
                            ? msg`Signed in as ${{ account: account.signedInAs }} with EXPO_TOKEN on the server.`
                            : account.credentialSource === "eas-login"
                              ? msg`Signed in as ${{ account: account.signedInAs }} with the server's eas login.`
                              : msg`Signed in as ${{ account: account.signedInAs }} with the access token saved here.`,
                        ),
                        detail: null,
                      },
              }),
            }),
      CompletedCheckSimlockToken: ($, { environmentId, key, ok, message, detail }) =>
        $.model.simlockChecks[environmentId]?.key !== key
          ? $.model
          : $.evolve({
              simlockChecks: (checks) => ({
                ...checks,
                [environmentId]: { key, check: { ok, pending: false, message, detail } },
              }),
            }),
      PressedRetryHost: ($, { environmentId, id }) =>
        $.run(
          RetryDeviceHost.make({ environmentId, hostId: id ?? "local" }).pipe(
            agentsResult((error) => DeviceSourcesMessage.CompletedRetryHost({ error })),
          ),
        ),
      RequestedOpenPlatform: ($, { key }) => $.evolve({ platformOpen: key }),
      RequestedClosePlatform: ($) => $.evolve({ platformOpen: null }),
      CompletedRetryHost: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, state) => {
      const m = messagesFor(h.reads.i18n.locale);
      const locked = h.props.locked === true;
      // Every source control already waits while busy, so a locked list reads as busy too.
      const model = locked ? { ...state, busy: true } : state;
      return AsyncResult.match(h.queries.hosts, {
        onInitial: () =>
          Settings.Section(h, {
            id: "device-sources",
            title: m(msg("Device sources")),
            children: [
              Settings.SkeletonRows(h, {
                label: m(msg("Loading device sources…")),
                controls: ["button"],
              }),
            ],
          }),
        onFailure: () =>
          Settings.Section(h, {
            id: "device-sources",
            title: m(msg("Device sources")),
            children: [
              Settings.Note(h).children(m(msg("Connect an environment to manage device sources."))),
            ],
          }),
        onSuccess: ({ value: scoped }) => {
          const members = membersOf(h.queries);
          const hosts = mergeHosts(scoped, members);
          const addItems = [
            { value: "ssh", label: m(msg("Machine over SSH")) },
            ...(hosts.supportsEas ? [{ value: "eas", label: m(msg("Expo Simulators")) }] : []),
            ...(hosts.supportsSimlock &&
            (members.length === 0 ? !scoped.simlockLocked : simlockMembers(members).length > 0)
              ? [{ value: "simlock", label: m(msg("Simlock pool")) }]
              : []),
          ];
          const addMenu = Menu.Root(h, {
            key: "add-source",
            props: { open: model.menu === "add", items: addItems, side: "bottom", align: "end" },
            onEmit: Menu.events(h, {
              onOpen: () => DeviceSourcesMessage.RequestedOpenMenu({ menu: "add" }),
              onClose: () => DeviceSourcesMessage.RequestedCloseMenu(),
              onPick: (value) => DeviceSourcesMessage.PickedMenuItem({ menu: "add", value }),
            }),
            view: (menu) =>
              h.div.class("contents").children(
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  // As apps/web: nothing to add to until an environment's hosts are read.
                  disabled: model.busy || model.draft !== null || members.length === 0,
                  element: menu.trigger({ element: h.button }),
                }).children(
                  LucideIcon(h, Plus, { size: 14 }),
                  m(msg("Add source")),
                  LucideIcon(h, ChevronDown, { size: 14 }),
                ),
                Menu.Popup(h, menu).children(
                  addItems.map((item) =>
                    Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
                  ),
                ),
              ),
          });
          return h.div.class("space-y-2").children(
            Settings.Section(h, {
              id: "device-sources",
              title: m(msg("Device sources")),
              headerAction: addMenu,
              children: [
                locked
                  ? h.p
                      .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
                      .children(
                        m(msg("Environment-wide setting. Select All projects to change it.")),
                      )
                  : null,
                ...sourceRows(
                  members,
                  AsyncResult.isSuccess(h.queries.states) ? h.queries.states.value : [],
                  hosts,
                  model,
                  m,
                ).map((row) => HostRow(h, row, model, m)),
              ],
            }),
            model.draft === null
              ? null
              : DraftEditor(
                  h,
                  model.draft,
                  hosts,
                  members,
                  model,
                  targetsOf(h.queries),
                  AsyncResult.isSuccess(h.queries.environment) ? h.queries.environment.value : null,
                  m,
                ),
            model.error === null
              ? null
              : AgentsBanner(h, {
                  tone: "error",
                  text: model.error,
                  onDismiss: DeviceSourcesMessage.DismissedError(),
                }),
          );
        },
      });
    },
  })
  .pipe(
    Component.provide([
      GetAgentsDeviceHosts.layer,
      SaveDeviceHosts.layer,
      TestSshDeviceHost.layer,
      CheckEasAccount.layer,
      CheckSimlockIdentity.layer,
      RetryDeviceHost.layer,
      LiveDeviceCheckTargets.layer,
      GetAgentsEnvironment.layer,
      GetDeviceHostsAcrossEnvironments.layer,
      LiveDeviceStatesAcrossEnvironments.layer,
    ]),
  );
