import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
  SshDeviceHostConfig,
  isSecretReference,
  type SettingsSecretValue,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg, plural, part as gtPart } from "gt-i18n";
import { asText } from "../../i18n/messages.ts";
import type { M } from "gt-i18n";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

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
import type { AgentsDeviceState } from "../../domain/settings/AgentsModel.ts";
import { GetAgentsDevices } from "../../queries/settings/GetAgentsDevices.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { Check as CheckMark, ChevronDown, EllipsisVertical, Plus, X } from "lucide";

import {
  Button,
  Dialog,
  Input,
  inlineButtonClass,
  LucideIcon,
  Menu,
  Settings,
  Spinner,
} from "../../ui/index.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsDevicesTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

const HostKind = Schema.Literals(["ssh", "eas", "simlock"]);
type HostKind = typeof HostKind.Type;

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
  clearToken: Schema.Boolean,
  gatewayUrl: Schema.String,
  maxConcurrentSessions: Schema.String,
  maxSessionMinutes: Schema.String,
  idleMinutes: Schema.String,
  maxLeases: Schema.String,
  maxLeaseMinutes: Schema.String,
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

class SaveDeviceHosts extends Command.Service<SaveDeviceHosts>()(
  "settings/AgentsDevicesSources/SaveDeviceHosts",
  {
    args: { patch: AgentsDeviceHostsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsDeviceHostsTag, AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveDeviceHosts(patch).pipe(Effect.asVoid);
    }),
  );
}

class RetryDeviceHost extends Command.Service<RetryDeviceHost>()(
  "settings/AgentsDevicesSources/RetryDeviceHost",
  {
    args: { hostId: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ hostId }) => api.retryDeviceHost(hostId).pipe(Effect.asVoid);
    }),
  );
}

const SshHostCheck = Schema.Struct({
  hubInstalled: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
});

class TestSshDeviceHost extends Command.Service<TestSshDeviceHost>()(
  "settings/AgentsDevicesSources/TestSshDeviceHost",
  {
    args: { host: SshDeviceHostConfig },
    success: SshHostCheck,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ host }) =>
        api
          .testSshDeviceHost(host)
          .pipe(Effect.map(({ hubInstalled, detail }) => ({ hubInstalled, detail })));
    }),
  );
}

class CheckEasAccount extends Command.Service<CheckEasAccount>()(
  "settings/AgentsDevicesSources/CheckEasAccount",
  {
    args: {
      hostId: Schema.NullOr(Schema.String),
      accessToken: Schema.NullOr(Schema.Redacted(Schema.String)),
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
      gatewayUrl: Schema.String,
      hostId: Schema.NullOr(Schema.String),
      agentToken: Schema.NullOr(Schema.Redacted(Schema.String)),
    },
    success: AgentsSimlockIdentity,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ gatewayUrl, hostId, agentToken }) =>
        api.checkSimlockIdentity({
          gatewayUrl,
          ...(hostId === null ? {} : { hostId }),
          ...(agentToken === null ? {} : { agentToken }),
        });
    }),
  );
}

const DeviceSourcesMessage = UiSchema.TaggedEnum({
  PressedAddHost: { kind: HostKind },
  PressedEditHost: { kind: HostKind, id: Schema.String },
  ChangedDraftField: { field: DraftField, value: Schema.String },
  ChangedDraftToken: { value: Schema.Redacted(Schema.String) },
  PressedClearToken: {},
  PressedCancelDraft: {},
  PressedSaveDraft: {},
  CompletedSaveHosts: { error: Schema.NullOr(Schema.String) },
  PressedRemoveHost: { kind: HostKind, id: Schema.String },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  PressedTestDraft: {},
  PressedTestHost: { id: Schema.String },
  CompletedTest: {
    key: Schema.String,
    ok: Schema.Boolean,
    hubInstalled: Schema.Boolean,
    detail: Schema.NullOr(Schema.String),
  },
  PressedCheckEasAccount: {},
  CompletedCheckEasAccount: {
    account: Schema.NullOr(AgentsEasAccount),
    error: Schema.NullOr(Schema.String),
  },
  PressedCheckSimlockToken: {},
  CompletedCheckSimlockToken: {
    ok: Schema.Boolean,
    message: Schema.String,
    detail: Schema.NullOr(Schema.String),
  },
  RequestedOpenMenu: { menu: Schema.String },
  RequestedCloseMenu: {},
  PickedMenuItem: { menu: Schema.String, value: Schema.String },
  PressedRetryHost: { id: Schema.String },
  CompletedRetryHost: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});

/** Reports a host test as the row's check: passed with what it found, or why it failed. */
const testResult = (key: string) =>
  Command.match({
    onSuccess: ({ hubInstalled, detail }: typeof SshHostCheck.Type) =>
      DeviceSourcesMessage.CompletedTest({ key, ok: true, hubInstalled, detail }),
    onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
      DeviceSourcesMessage.CompletedTest({
        key,
        ok: false,
        hubInstalled: false,
        detail: SettingsAgentsApi.settingsAgentsErrorText(error),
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
  easApps: Schema.NullOr(AgentsEasAccount),
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type DeviceSourcesModel = typeof DeviceSourcesModel.Type;

const emptyToken = Redacted.make("");

/** The typed token, trimmed, or null when nothing is typed. */
function typedToken(draft: Draft): Redacted.Redacted<string> | null {
  const token = Redacted.value(draft.token).trim();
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
  clearToken: false,
  gatewayUrl: "",
  maxConcurrentSessions: "2",
  maxSessionMinutes: "30",
  idleMinutes: "10",
  maxLeases: "2",
  maxLeaseMinutes: "60",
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

/** The token to save: a new literal, a cleared one, or the value the host already holds. */
function nextToken(draft: Draft, existing: SettingsSecretValue | undefined): SettingsSecretValue {
  const typed = typedToken(draft);
  if (typed !== null) return Redacted.value(typed);
  if (draft.clearToken) return "";
  return existing ?? "";
}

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

function buildSimlock(draft: Draft, id: string, existing: SimlockDeviceHostConfig | undefined) {
  return decodeSimlock({
    kind: "simlock",
    id,
    label: draft.label,
    gatewayUrl: draft.gatewayUrl,
    agentToken: nextToken(draft, existing?.agentToken),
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
        buildSimlock(
          { ...draft, token: Redacted.make("token"), maxLeases: "1", maxLeaseMinutes: "60" },
          "draft",
          undefined,
        ),
      )
        ? msg("Enter the gateway's origin, such as https://gateway.example.ts.net:4700.")
        : msg("Keep the limits within the ranges shown.");
  }
}

/** Builds the settings patch that saves the draft, or null when the draft does not decode. */
function draftPatch(draft: Draft, hosts: AgentsDeviceHosts): Option.Option<AgentsDeviceHostsPatch> {
  const id = draft.originalId ?? newHostId(draft.kind, draft.label, allIds(hosts));
  const replace = <T extends { readonly id: string }>(list: ReadonlyArray<T>, next: T) =>
    list.some((host) => host.id === id)
      ? list.map((host) => (host.id === id ? next : host))
      : [...list, next];
  switch (draft.kind) {
    case "ssh":
      return Option.map(buildSsh(draft, id), (host) => ({
        deviceHosts: replace(hosts.ssh, host),
      }));
    case "eas":
      return Option.map(
        buildEas(
          draft,
          id,
          hosts.eas.find((host) => host.id === id),
        ),
        (host) => ({ easDeviceHosts: replace(hosts.eas, host) }),
      );
    case "simlock":
      return Option.map(
        buildSimlock(
          draft,
          id,
          hosts.simlock.find((host) => host.id === id),
        ),
        (host) => ({ simlockDeviceHosts: replace(hosts.simlock, host) }),
      );
  }
}

function draftFromHost(kind: HostKind, id: string, hosts: AgentsDeviceHosts): Draft | null {
  if (kind === "ssh") {
    const host = hosts.ssh.find((entry) => entry.id === id);
    return host
      ? {
          ...EMPTY_DRAFT,
          kind,
          originalId: id,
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
        maxLeases: String(host.maxLeases),
        maxLeaseMinutes: String(host.maxLeaseMinutes),
      }
    : null;
}

const hostsOf = (model: {
  readonly hosts: AsyncResult.AsyncResult<AgentsDeviceHosts, SettingsAgentsApi.SettingsAgentsError>;
}) => (AsyncResult.isSuccess(model.hosts) ? model.hosts.value : null);

/** What the saved token is; apps/web shows nothing when there is none. */
function tokenDescription(value: SettingsSecretValue | undefined, m: M): string | null {
  if (value === undefined || value === "") return null;
  if (isSecretReference(value)) {
    return m(msg`Reads from secret provider ${{ provider: value.provider }}.`);
  }
  return m(msg("A token is saved. Leave this blank to keep it."));
}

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
        .attr("spellcheck", "false")
        .attr("placeholder", options.placeholder ?? "")
        .attr("min", options.range === undefined ? undefined : String(options.range[0]))
        .attr("max", options.range === undefined ? undefined : String(options.range[1]))
        .attr("autofocus", options.autofocus ? "" : undefined),
    );

const TokenField = (
  h: H,
  options: {
    readonly label: string;
    readonly value: Redacted.Redacted<string>;
    readonly placeholder: string;
    readonly disabled: boolean;
    /** apps/web's clear button beside the field, shown while a token is saved. */
    readonly clearLabel: string | null;
  },
) =>
  h.div
    .key("token")
    .class("space-y-1.5 text-sm")
    .children(
      h.span.attr("aria-hidden", "true").children(options.label),
      h.div.class("flex items-center gap-2").children(
        Input(h, {
          value: Redacted.value(options.value),
          disabled: options.disabled,
          onUpdate: (value) =>
            DeviceSourcesMessage.ChangedDraftToken({ value: Redacted.make(value) }),
        })
          .attr("type", "password")
          .attr("spellcheck", "false")
          .attr("aria-label", options.label)
          .attr("placeholder", options.placeholder)
          .class("min-w-0 flex-1"),
        options.clearLabel === null
          ? null
          : Button(h, {
              variant: "ghost-destructive",
              size: "icon-sm",
              disabled: options.disabled,
              onPress: DeviceSourcesMessage.PressedClearToken(),
            })
              .attr("aria-label", options.clearLabel)
              .children(LucideIcon(h, X, { size: 14 })),
      ),
    );

const CheckLine = (h: H, check: Check | undefined, m: M) =>
  check === undefined
    ? null
    : h.p
        .attr("role", check.ok || check.pending ? "status" : "alert")
        .class(
          "text-xs [overflow-wrap:anywhere]",
          check.pending
            ? "text-muted-foreground"
            : check.ok
              ? "text-success-foreground"
              : "text-destructive",
        )
        .children(
          [check.message === "" ? null : m(check.message), check.detail]
            .filter((part) => part !== null && part !== "")
            .join(" · "),
        );

/** The SSH draft as apps/web tests it: a blank name falls back to the target. */
const sshTestHost = (draft: Draft) =>
  buildSsh({ ...draft, label: draft.label.trim() || draft.target }, draft.originalId ?? "draft");

/** apps/web keys connection results by what they tested, so editing the target drops them. */
const sshCheckKey = (draft: Draft) =>
  `draft:${JSON.stringify([draft.target.trim(), draft.port.trim(), draft.identityFile.trim()])}`;

/** apps/web's connection check box: a summary, Test connection, and this environment's result. */
const SshCheckPanel = (
  h: H,
  options: {
    readonly check: Check | undefined;
    readonly environment: string | null;
    readonly busy: boolean;
    readonly testable: boolean;
    readonly m: M;
  },
) => {
  const { check, m } = options;
  const summary =
    check === undefined
      ? m(msg("Check access before saving"))
      : check.pending
        ? m(msg("Checking environments…"))
        : check.ok
          ? m(msg("Connection checks passed"))
          : m(msg`${{ failed: 1 }} of ${{ total: 1 }} failed`);
  return h.div.class("rounded-lg border border-border/60").children(
    h.div.class("flex items-center justify-between gap-3 px-3 py-2.5").children(
      h.p.attr("role", "status").class("text-xs text-muted-foreground").children(summary),
      Button(h, {
        variant: "outline",
        size: "sm",
        disabled: options.busy || check?.pending === true || !options.testable,
        onPress: DeviceSourcesMessage.PressedTestDraft(),
      }).children(
        check?.pending === true ? Spinner(h, { size: 12, resolve: m }) : null,
        m(msg("Test connection")),
      ),
    ),
    check === undefined
      ? null
      : h.ul
          .class("divide-y divide-border/40 border-t border-border/60")
          .children(
            h.li
              .class("px-3 py-2.5 text-xs")
              .children(
                h.div
                  .class("flex items-center justify-between gap-3")
                  .children(
                    h.span.class("truncate font-medium").children(options.environment ?? ""),
                    h.span
                      .class(
                        "flex shrink-0 items-center gap-1.5",
                        !check.pending && !check.ok ? "text-destructive" : "text-muted-foreground",
                      )
                      .children(
                        check.pending
                          ? [Spinner(h, { size: 12, resolve: m }), m(msg("Checking…"))]
                          : check.ok
                            ? [LucideIcon(h, CheckMark, { size: 12 }), m(msg("Connected"))]
                            : [
                                LucideIcon(h, X, { size: 12 }),
                                m(msg({ context: "connection check status" })`Failed`),
                              ],
                      ),
                  ),
                !check.pending && !check.ok
                  ? h.details
                      .class("mt-1.5 text-muted-foreground")
                      .children(
                        h.summary.class("cursor-pointer").children(m(msg("Show error"))),
                        h.p
                          .class("mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words")
                          .children(check.detail ?? m(msg("Can't connect"))),
                      )
                  : check.ok && check.detail !== null
                    ? h.p.class("mt-1.5 text-muted-foreground").children(check.detail)
                    : null,
              ),
          ),
  );
};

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
  model: DeviceSourcesModel,
  environmentLabel: string | null,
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
      ? environmentLabel === null
        ? m(msg("Connect from this environment. Hosts on the same machine are skipped."))
        : `${m(msg`Connect from ${{ environment: environmentLabel }}.`)} ${m(msg("Hosts on the same machine are skipped."))}`
      : draft.kind === "eas"
        ? m(
            msg(
              "The environment's server signs in to Expo and starts the sessions. Without a token here it uses EXPO_TOKEN, then its eas login.",
            ),
          )
        : m(
            msg(
              "The environment's server leases devices from your Simlock gateway and releases them when they close.",
            ),
          );
  const valid = Option.isSome(draftPatch(draft, hosts));
  const sshCheck = draft.kind === "ssh" ? model.checks[sshCheckKey(draft)] : undefined;
  const checking = sshCheck?.pending === true;
  // apps/web: Expo names what is wrong whenever Save is off; Simlock once a gateway is typed.
  const problem =
    valid || draft.kind === "ssh" || (draft.kind === "simlock" && draft.gatewayUrl.trim() === "")
      ? null
      : draftProblem(draft);
  const savedEas =
    draft.kind === "eas" ? hosts.eas.find((host) => host.id === draft.originalId) : undefined;
  const savedSimlock =
    draft.kind === "simlock"
      ? hosts.simlock.find((host) => host.id === draft.originalId)
      : undefined;
  const tokenState = (saved: SettingsSecretValue | undefined) =>
    draft.clearToken ? m(msg("The saved token will be cleared.")) : tokenDescription(saved, m);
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
            check: sshCheck,
            environment: environmentLabel,
            busy,
            testable: Option.isSome(sshTestHost(draft)),
            m,
          }),
        ]
      : draft.kind === "eas"
        ? [
            nameInput(),
            TokenField(h, {
              label: m(msg("Expo access token")),
              value: draft.token,
              placeholder: m(msg("Optional")),
              disabled: busy,
              clearLabel:
                savedEas && savedEas.accessToken !== "" && !draft.clearToken
                  ? m(msg("Clear access token"))
                  : null,
            }),
            tokenState(savedEas?.accessToken) === null
              ? null
              : h.p
                  .class("text-xs text-muted-foreground")
                  .children(tokenState(savedEas?.accessToken)),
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
              TokenField(h, {
                label: m(msg("Agent token")),
                value: draft.token,
                placeholder: m(msg("Optional")),
                disabled: busy,
                clearLabel:
                  savedSimlock && savedSimlock.agentToken !== "" && !draft.clearToken
                    ? m(msg("Clear agent token"))
                    : null,
              }),
              h.div
                .class("flex flex-wrap items-center gap-2 text-xs text-muted-foreground")
                .children(
                  h.span
                    .class("min-w-0 flex-1")
                    .children(tokenState(savedSimlock?.agentToken) ?? ""),
                  Button(h, {
                    variant: "outline",
                    size: "sm",
                    disabled:
                      busy ||
                      model.checks["draft"]?.pending === true ||
                      draft.gatewayUrl.trim() === "",
                    onPress: DeviceSourcesMessage.PressedCheckSimlockToken(),
                  }).children(m(msg("Check token"))),
                ),
              CheckLine(h, model.checks["draft"], m),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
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
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "ghost",
              disabled: busy,
              onPress: DeviceSourcesMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: busy || checking || !valid,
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

interface SourceRow {
  readonly key: string;
  readonly kind: HostKind | "local";
  /** The small uppercase tag after the title, as apps/web's rows. */
  readonly tag: string | null;
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

function sourceRows(
  hosts: AgentsDeviceHosts,
  state: AgentsDeviceState | null,
  m: M,
): ReadonlyArray<SourceRow> {
  const local = state?.hosts.find((host) => host.kind === "local");
  return [
    {
      key: "local",
      kind: "local",
      tag: null,
      id: local?.id ?? "local",
      title: m(msg("Local simulators")),
      description: m(msg("Simulators and emulators installed on this environment's machine.")),
    },
    ...hosts.ssh.map((host) => ({
      key: `ssh:${host.id}`,
      kind: "ssh" as const,
      tag: "SSH",
      id: host.id,
      title: host.label,
      description: host.target,
    })),
    ...hosts.eas.map((host) => ({
      key: `eas:${host.id}`,
      kind: "eas" as const,
      tag: "Expo",
      id: host.id,
      title: host.label,
      description: m(
        msg`Up to ${plural({ sessions: host.maxConcurrentSessions }, { one: gtPart`${{ sessions: host.maxConcurrentSessions }} session`, other: gtPart`${{ sessions: host.maxConcurrentSessions }} sessions` })} at once, each stopped after ${{ maxMinutes: host.maxSessionMinutes }} min or ${{ idleMinutes: host.idleMinutes }} idle min`,
      ),
    })),
    ...hosts.simlock.map((host) => ({
      key: `simlock:${host.id}`,
      kind: "simlock" as const,
      tag: "Simlock",
      id: host.id,
      title: host.label,
      description: `${host.gatewayUrl.replace(/^https?:\/\//, "")} · ${m(
        msg`${plural({ count: host.maxLeases }, { one: gtPart`Up to ${{ count: host.maxLeases }} device at once, each released after ${{ minutes: host.maxLeaseMinutes }} min`, other: gtPart`Up to ${{ count: host.maxLeases }} devices at once, each released after ${{ minutes: host.maxLeaseMinutes }} min` })}`,
      )}`,
    })),
  ];
}

// apps/web's AppleIcon and AndroidIcon (components/Icons.tsx), filled glyphs lucide lacks.
const PLATFORM_ICONS: Record<
  string,
  { readonly label: string; readonly paths: ReadonlyArray<string> }
> = {
  ios: {
    label: "iOS",
    paths: [
      "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701",
    ],
  },
  android: {
    label: "Android",
    paths: [
      "M5 10a7 7 0 0 1 14 0H5Zm4-4a.8.8 0 1 0 0 1.6A.8.8 0 0 0 9 6Zm6 0a.8.8 0 1 0 0 1.6A.8.8 0 0 0 15 6Z",
      "M5 11h14v7a2 2 0 0 1-2 2v2a1.5 1.5 0 0 1-3 0v-2h-4v2a1.5 1.5 0 0 1-3 0v-2a2 2 0 0 1-2-2v-7Z",
      "M1 12.5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0Z",
      "M20 12.5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0Z",
    ],
  },
};

const PlatformIcon = (h: H, platform: string, source: string, m: M) => {
  const icon = PLATFORM_ICONS[platform];
  if (icon === undefined) return null;
  return h.span
    .key(platform)
    .attr("role", "img")
    .attr("aria-label", m(msg`${{ source }}: ${{ platform: icon.label }} available`))
    .class("relative grid size-6 shrink-0 place-items-center rounded-md text-foreground")
    .children(
      h
        .el("svg")
        .attrs({ viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" })
        .attr("class", platform === "ios" ? "size-3.5 -translate-y-px" : "size-3.5")
        .children(icon.paths.map((d, index) => h.el("path").key(String(index)).attrs({ d }))),
    );
};

/** apps/web's hostStatus: nothing while ready, a spinner while starting, the failure otherwise. */
function rowStatus(
  status: AgentsDeviceState["hosts"][number] | undefined,
  state: AgentsDeviceState | null,
  m: M,
): {
  readonly tone: "pending" | "error";
  readonly label: string;
  readonly detail: string | null;
} | null {
  if (state === null) return { tone: "pending", label: m(msg("Loading")), detail: null };
  switch (status?.status) {
    case "installing":
    case "starting":
      return { tone: "pending", label: m(msg("Starting")), detail: status.detail };
    case "failed":
      return {
        tone: "error",
        label: m(msg({ context: "device host status" })`Failed`),
        detail: status.detail,
      };
    default:
      return null;
  }
}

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
      onPress: DeviceSourcesMessage.PressedEditHost({ kind: row.kind as HostKind, id: row.id }),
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

/** apps/web's DeviceSourceRow. */
const HostRow = (
  h: H,
  row: SourceRow,
  state: AgentsDeviceState | null,
  model: DeviceSourcesModel,
  devicesEnabled: boolean,
  m: M,
) => {
  const host = state?.hosts.find((entry) => entry.id === row.id);
  const status = devicesEnabled ? rowStatus(host, state, m) : null;
  const check = model.checks[row.id];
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
        h.p.class("truncate text-xs text-muted-foreground").children(row.description),
        status?.tone === "error"
          ? h.p
              .attr("role", "status")
              .class("mt-1 flex flex-wrap items-center gap-1.5 text-xs text-destructive")
              .children(
                h.span.class("min-w-0 break-words").children(status.detail ?? status.label),
                row.kind === "local"
                  ? h.button
                      .attr("type", "button")
                      .class(inlineButtonClass())
                      .on("click", DeviceSourcesMessage.PressedRetryHost({ id: row.id }))
                      .children(m(msg("Refresh")))
                  : h.button
                      .attr("type", "button")
                      .class(inlineButtonClass())
                      .on("click", DeviceSourcesMessage.PressedRetryHost({ id: row.id }))
                      .children(m(msg("Retry"))),
              )
          : null,
        check === undefined
          ? null
          : h.p
              .attr("role", check.ok || check.pending ? "status" : "alert")
              .class(
                "mt-1 text-xs [overflow-wrap:anywhere]",
                check.pending
                  ? "text-muted-foreground"
                  : check.ok
                    ? "text-success-foreground"
                    : "text-destructive",
              )
              .children(
                [check.message === "" ? null : m(check.message), check.detail]
                  .filter((part) => part !== null && part !== "")
                  .join(" · "),
              ),
      ),
      status?.tone === "pending"
        ? h.span
            .attr("role", "status")
            .class("flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground")
            .children(Spinner(h, { size: 12, resolve: m }), status.label)
        : h.div
            .class("flex shrink-0 items-center gap-0.5")
            .children(
              devicesEnabled && host
                ? host.platforms.map((platform) => PlatformIcon(h, platform, row.title, m))
                : [],
            ),
      row.kind === "local" ? null : RowActions(h, row, model, m),
    );
};

const save = (patch: Parameters<typeof SaveDeviceHosts.make>[0]["patch"]) =>
  SaveDeviceHosts.make({ patch }).pipe(
    agentsResult((error) => DeviceSourcesMessage.CompletedSaveHosts({ error })),
  );

const withoutDraftCheck = (checks: { readonly [key: string]: Check }) =>
  Object.fromEntries(Object.entries(checks).filter(([key]) => !key.startsWith("draft")));

const evolveDraft = (draft: Draft | null, update: Partial<Draft>) =>
  draft === null ? null : { ...draft, ...update };

const NEW_DRAFT = (kind: HostKind): Draft => ({
  ...EMPTY_DRAFT,
  kind,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the product name seeds the host name
  label: kind === "eas" ? "Expo Simulators" : "",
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
  const typed = typedToken(draft);
  const saved = hosts?.eas.find((host) => host.id === draft.originalId)?.accessToken;
  const useSaved = typed === null && !draft.clearToken && saved !== undefined && saved !== "";
  return CheckEasAccount.make({
    hostId: useSaved ? draft.originalId : null,
    accessToken: typed ?? (useSaved ? null : emptyToken),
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
    /** The environment the SSH test runs from, named as apps/web's editor names it. */
    environmentLabel: Schema.NullOr(Schema.String),
    devicesEnabled: Schema.Boolean,
  }),
  model: DeviceSourcesModel,
  message: DeviceSourcesMessage,
  reads: { i18n: I18n },
  queries: {
    hosts: {
      query: GetAgentsDeviceHosts,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    devices: {
      query: GetAgentsDevices,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({
      menu: null,
      draft: null,
      removing: null,
      checks: {},
      easApps: null,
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
          // apps/web checks the Expo account as the editor opens.
          return kind === "eas" ? opened.run(checkEasAccount(draft, hostsOf($.queries))) : opened;
        }
        const hosts = hostsOf($.queries);
        const [kindText, ...idParts] = menu.split(":");
        const kind = HostKind.literals.find((candidate) => candidate === kindText);
        const id = idParts.join(":");
        if (hosts === null || kind === undefined) return closed;
        if (value === "test") {
          const host = hosts.ssh.find((entry) => entry.id === id);
          return host
            ? closed
                .evolve({
                  checks: (checks) => ({
                    ...checks,
                    [id]: {
                      ok: false,
                      pending: true,
                      message: msg("Testing connection"),
                      detail: null,
                    },
                  }),
                })
                .run(TestSshDeviceHost.make({ host }).pipe(testResult(id)))
            : closed;
        }
        const keep = <T extends { readonly id: string }>(list: ReadonlyArray<T>) =>
          list.filter((host) => host.id !== id);
        return closed
          .evolve({ busy: true, error: null })
          .run(
            save(
              kind === "ssh"
                ? { deviceHosts: keep(hosts.ssh) }
                : kind === "eas"
                  ? { easDeviceHosts: keep(hosts.eas) }
                  : { simlockDeviceHosts: keep(hosts.simlock) },
            ),
          );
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
        return kind === "eas" ? opened.run(checkEasAccount(draft, hostsOf($.queries))) : opened;
      },
      PressedEditHost: ($, { kind, id }) => {
        const hosts = hostsOf($.queries);
        const draft = hosts ? draftFromHost(kind, id, hosts) : null;
        if (draft === null) return $.model;
        const opened = $.evolve({
          draft,
          removing: null,
          easApps: null,
          checks: (checks) =>
            kind === "eas"
              ? { ...withoutDraftCheck(checks), draft: EAS_CHECKING }
              : withoutDraftCheck(checks),
        });
        return kind === "eas" ? opened.run(checkEasAccount(draft, hosts)) : opened;
      },
      ChangedDraftField: ($, { field, value }) =>
        $.evolve({ draft: (draft) => evolveDraft(draft, { [field]: value }) }),
      // A check answers for the token it was asked about, so editing the token drops it.
      ChangedDraftToken: ($, { value }) =>
        $.evolve({
          draft: (draft) => evolveDraft(draft, { token: value }),
          checks: withoutDraftCheck,
          easApps: null,
        }),
      PressedClearToken: ($) =>
        $.evolve({
          draft: (draft) => evolveDraft(draft, { clearToken: true, token: emptyToken }),
          checks: withoutDraftCheck,
          easApps: null,
        }),
      PressedCancelDraft: ($) => $.evolve({ draft: null }),
      PressedSaveDraft: ($) => {
        const draft = $.model.draft;
        const hosts = hostsOf($.queries);
        if (draft === null || hosts === null || $.model.busy) return $.model;
        const patch = draftPatch(draft, hosts);
        return Option.isNone(patch)
          ? $.model
          : $.evolve({ busy: true, error: null }).run(save(patch.value));
      },
      CompletedSaveHosts: ($, { error }) =>
        error === null
          ? $.evolve({ busy: false, draft: null, removing: null })
          : $.evolve({ busy: false, error }),
      PressedRemoveHost: ($, { kind, id }) => $.evolve({ removing: { kind, id } }),
      PressedCancelRemove: ($) => $.evolve({ removing: null }),
      PressedConfirmRemove: ($) => {
        const removing = $.model.removing;
        const hosts = hostsOf($.queries);
        if (removing === null || hosts === null) return $.model;
        const keep = <T extends { readonly id: string }>(list: ReadonlyArray<T>) =>
          list.filter((host) => host.id !== removing.id);
        return $.evolve({ busy: true, error: null }).run(
          save(
            removing.kind === "ssh"
              ? { deviceHosts: keep(hosts.ssh) }
              : removing.kind === "eas"
                ? { easDeviceHosts: keep(hosts.eas) }
                : { simlockDeviceHosts: keep(hosts.simlock) },
          ),
        );
      },
      PressedTestDraft: ($) => {
        const draft = $.model.draft;
        if (draft === null) return $.model;
        const host = sshTestHost(draft);
        const key = sshCheckKey(draft);
        return Option.isNone(host) || $.model.checks[key]?.pending === true
          ? $.model
          : $.evolve({
              checks: (checks) => ({
                ...checks,
                [key]: { ok: false, pending: true, message: msg("Checking…"), detail: null },
              }),
            }).run(TestSshDeviceHost.make({ host: host.value }).pipe(testResult(key)));
      },
      PressedTestHost: ($, { id }) => {
        const host = hostsOf($.queries)?.ssh.find((entry) => entry.id === id);
        return host
          ? $.evolve({
              checks: (checks) => ({
                ...checks,
                [id]: {
                  ok: false,
                  pending: true,
                  message: msg("Testing connection"),
                  detail: null,
                },
              }),
            }).run(TestSshDeviceHost.make({ host }).pipe(testResult(id)))
          : $.model;
      },
      CompletedTest: ($, { key, ok, hubInstalled, detail }) =>
        $.evolve({
          checks: (checks) => ({
            ...checks,
            [key]: {
              ok,
              pending: false,
              message: !ok
                ? detail === null
                  ? msg("Can't connect")
                  : ""
                : hubInstalled || detail !== null
                  ? msg("Connected")
                  : msg("Connected · the device hub installs on first use"),
              detail,
            },
          }),
        }),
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
      PressedCheckSimlockToken: ($) => {
        const draft = $.model.draft;
        if (draft === null) return $.model;
        const token = typedToken(draft);
        return $.evolve({
          checks: (checks) => ({
            ...checks,
            draft: { ok: false, pending: true, message: msg("Checking…"), detail: null },
          }),
        }).run(
          CheckSimlockIdentity.make({
            gatewayUrl: draft.gatewayUrl.trim(),
            hostId: token === null && !draft.clearToken ? draft.originalId : null,
            agentToken: token,
          }).pipe(
            Command.match({
              onSuccess: (identity) =>
                DeviceSourcesMessage.CompletedCheckSimlockToken({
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
                  ok: false,
                  message: "",
                  detail: SettingsAgentsApi.settingsAgentsErrorText(error),
                }),
            }),
          ),
        );
      },
      CompletedCheckSimlockToken: ($, { ok, message, detail }) =>
        $.evolve({
          checks: (checks) => ({ ...checks, draft: { ok, pending: false, message, detail } }),
        }),
      PressedRetryHost: ($, { id }) =>
        $.run(
          RetryDeviceHost.make({ hostId: id }).pipe(
            agentsResult((error) => DeviceSourcesMessage.CompletedRetryHost({ error })),
          ),
        ),
      CompletedRetryHost: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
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
        onSuccess: ({ value: hosts }) => {
          const state = AsyncResult.isSuccess(h.queries.devices) ? h.queries.devices.value : null;
          const addItems = [
            { value: "ssh", label: m(msg("Machine over SSH")) },
            ...(hosts.supportsEas ? [{ value: "eas", label: m(msg("Expo Simulators")) }] : []),
            ...(hosts.supportsSimlock && hosts.simlockEnabled
              ? [{ value: "simlock", label: m(msg("Simlock pool (alpha)")) }]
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
                  disabled: model.busy || model.draft !== null,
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
              children: sourceRows(hosts, state, m).map((row) =>
                HostRow(h, row, state, model, h.props.devicesEnabled, m),
              ),
            }),
            model.draft === null
              ? null
              : DraftEditor(h, model.draft, hosts, model, h.props.environmentLabel, m),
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
      GetAgentsDevices.layer,
      SaveDeviceHosts.layer,
      TestSshDeviceHost.layer,
      CheckEasAccount.layer,
      CheckSimlockIdentity.layer,
      RetryDeviceHost.layer,
    ]),
  );
