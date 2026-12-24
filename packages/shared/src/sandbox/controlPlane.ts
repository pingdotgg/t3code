/**
 * An sbxctl control plane (`sbx serve`) runs each `sbx` command as the signed-in person and prints
 * what the local `sbx --json` would. Plain promises over an injected `fetch`, so the server and
 * the mobile app send the very same requests.
 */
import {
  type SandboxControlPlane,
  type SandboxEnsureMode,
  type SandboxEntry,
  SandboxOperationError,
  type SandboxProfileInfo,
  type SandboxProfileProvider,
  type SandboxProfileSetting,
  type SandboxProfileSettingChange,
  type SandboxPublishedUrl,
  SandboxSleepThreadSnapshot,
  type SandboxTeamMember,
  type SandboxTeamProgram,
  type SandboxTeamResult,
} from "@t3tools/contracts/sandbox";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeJsonResult } from "../schemaJson.ts";
import { parseUrl } from "../url.ts";

/** What one command printed, and how it ended. */
export interface ControlPlaneResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ControlPlaneFetch = (url: string, init: RequestInit) => Promise<Response>;

const failure = (message: string) => new SandboxOperationError({ message });

/** A signal that aborts after `ms`, where the runtime has no `AbortSignal.timeout` (Hermes). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  // oxlint-disable-next-line effecttsgo/global-timers -- Plain promises, called outside an Effect runtime.
  setTimeout(() => controller.abort(new Error("The control plane did not answer in time.")), ms);
  return controller.signal;
}

/** The control plane's address as it is used: https, no slash at the end. */
export function controlPlaneBase(url: string): string {
  const base = url.trim().replace(/\/+$/, "");
  if (
    !/^https:\/\/[^\s/]+(\/\S*)?$/.test(base) &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)
  ) {
    throw failure(`The control plane's address must be https://…, not "${url}".`);
  }
  return base;
}

/** The last line of what a failed command said, without its `sbx: ` prefix. */
export function controlPlaneError(result: ControlPlaneResult, fallback: string): string {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = [...lines].reverse().find((line) => /^sbx(ctl)?:/.test(line)) ?? lines.at(-1);
  return last ? last.replace(/^sbx(ctl)?:\s*/, "") : fallback;
}

/** Who a request is from: the sign-in's token, and the access token beside an ID token. */
export function controlPlaneSignInHeaders(
  controlPlane: SandboxControlPlane,
): Record<string, string> {
  return {
    ...(controlPlane.token ? { authorization: `Bearer ${controlPlane.token}` } : {}),
    ...(controlPlane.accessToken ? { "x-sbx-access-token": controlPlane.accessToken } : {}),
  };
}

const send = async (
  controlPlane: SandboxControlPlane,
  path: string,
  body: unknown,
  get: ControlPlaneFetch,
  signal?: AbortSignal,
): Promise<Response> => {
  const base = controlPlaneBase(controlPlane.url);
  let response: Response;
  try {
    response = await get(`${base}${path}`, {
      method: "POST",
      headers: {
        ...controlPlaneSignInHeaders(controlPlane),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    throw failure(
      `Could not reach the control plane at ${base}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (!response.ok) {
    let said = "";
    try {
      said = String(((await response.json()) as { error?: unknown }).error ?? "");
    } catch {
      // Not the control plane's own answer (a proxy in front of it).
    }
    throw failure(
      response.status === 401
        ? controlPlane.token
          ? `The control plane at ${base} did not take your sign-in${said ? `: ${said}` : ""}. Sign in again.`
          : `Sign in to the control plane at ${base} to manage sandboxes.`
        : said || `The control plane at ${base} answered HTTP ${response.status}.`,
    );
  }
  return response;
};

/** One `sbx` command on the control plane, answered at the end. */
export async function callControlPlane(
  controlPlane: SandboxControlPlane,
  request: {
    readonly profile?: string | undefined;
    readonly argv: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  },
  get: ControlPlaneFetch = fetch,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/call",
    {
      ...(request.profile ? { profile: request.profile } : {}),
      argv: request.argv,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    },
    get,
    timeoutSignal(120_000),
  );
  const answer = (await response.json()) as Partial<ControlPlaneResult>;
  return {
    exit: typeof answer.exit === "number" ? answer.exit : 1,
    stdout: typeof answer.stdout === "string" ? answer.stdout : "",
    stderr: typeof answer.stderr === "string" ? answer.stderr : "",
  };
}

/**
 * One `sbx` command on the control plane, with each line it writes to stderr handed to `onLine`
 * as it comes (what a person reads while it works). Resolves to everything, once it has ended.
 */
export async function runControlPlane(
  controlPlane: SandboxControlPlane,
  request: {
    readonly profile?: string | undefined;
    readonly argv: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  },
  onLine: (line: string) => void,
  get: ControlPlaneFetch = fetch,
  signal?: AbortSignal,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/run",
    {
      ...(request.profile ? { profile: request.profile } : {}),
      argv: request.argv,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    },
    get,
    signal,
  );
  if (!response.body) throw failure("The control plane answered with nothing.");
  let stdout = "";
  let stderr = "";
  let partial = "";
  let exit: number | undefined;
  const take = (line: string) => {
    if (!line.trim()) return;
    let event: { out?: unknown; err?: unknown; exit?: unknown; error?: unknown };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      return;
    }
    if (typeof event.out === "string") stdout += event.out;
    if (typeof event.err === "string") {
      stderr += event.err;
      partial += event.err;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const one of lines) if (one.trim()) onLine(one);
    }
    if (typeof event.error === "string") throw failure(event.error);
    if (typeof event.exit === "number") exit = event.exit;
  };
  // Split on the newline byte before decoding: each line is whole UTF-8, and no streaming
  // decoder is needed (Hermes's TextDecoder has no `stream` option).
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  const takeBytes = (bytes: Uint8Array) => take(decoder.decode(bytes));
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const joined = new Uint8Array(pending.length + value.length);
      joined.set(pending);
      joined.set(value, pending.length);
      let start = 0;
      for (let at = joined.indexOf(10, start); at >= 0; at = joined.indexOf(10, start)) {
        takeBytes(joined.subarray(start, at));
        start = at + 1;
      }
      pending = joined.slice(start);
    }
  } catch (cause) {
    // As a `for await` would: stop reading what is left.
    void reader.cancel().catch(() => {});
    throw cause;
  }
  takeBytes(pending);
  if (partial.trim()) onLine(partial);
  if (exit === undefined) {
    throw failure(
      "The connection to the control plane ended before the command did; what it did is not known.",
    );
  }
  return { exit, stdout, stderr };
}

/** What `sbx up --json` printed about the sandbox. */
export function parseUpResult(stdout: string): {
  readonly workdir: string | null;
  readonly s3EnvironmentId: string | null;
} {
  try {
    const document = JSON.parse(stdout.trim()) as {
      sandbox?: { workdir?: unknown; s3EnvironmentId?: unknown };
    };
    return {
      workdir: typeof document.sandbox?.workdir === "string" ? document.sandbox.workdir : null,
      s3EnvironmentId:
        typeof document.sandbox?.s3EnvironmentId === "string"
          ? document.sandbox.s3EnvironmentId
          : null,
    };
  } catch {
    return { workdir: null, s3EnvironmentId: null };
  }
}

/**
 * `sbx t3-link ticket NAME --json`: what a T3 server needs to link a sandbox's (sbxctl's
 * `[t3_link]`). The pairing code is a credential: one use, within five minutes.
 */
export interface SandboxLinkTicket {
  readonly environmentId: string;
  readonly label: string | null;
  /** Where any machine reaches the sandbox's T3 server, in the order to try (S3 Connect first). */
  readonly urls: ReadonlyArray<string>;
  readonly pairingCode: string;
  readonly access: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";
}

const LINK_ACCESS = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

/** The ticket, or null when what was printed is not one. */
export function parseLinkTicket(stdout: string): SandboxLinkTicket | null {
  try {
    const document = JSON.parse(stdout.trim()) as Record<string, unknown>;
    const urls = Array.isArray(document.urls)
      ? document.urls.filter(
          (url): url is string => typeof url === "string" && /^https?:\/\//.test(url),
        )
      : [];
    const access = LINK_ACCESS.find((value) => value === document.access) ?? "full-access";
    if (typeof document.environmentId !== "string" || typeof document.pairingCode !== "string")
      return null;
    return {
      environmentId: document.environmentId,
      label: typeof document.label === "string" ? document.label : null,
      urls,
      pairingCode: document.pairingCode,
      access,
    };
  } catch {
    return null;
  }
}

/** sbx's exit for a command that does not exist: here, a profile without `[t3_link]`. */
export const SBX_UNKNOWN_COMMAND_EXIT = 2;

/** `sbx profile settings NAME --json`: one entry for each setting, and whether the person is an admin. */
export function parseProfileSettingsDocument(stdout: string): {
  readonly settings: ReadonlyArray<SandboxProfileSetting>;
  readonly admin?: boolean;
  readonly stored?: boolean;
  readonly source?: string;
} {
  let document: {
    admin?: unknown;
    source?: unknown;
    sections?: ReadonlyArray<{
      name?: unknown;
      entries?: ReadonlyArray<{
        setting?: unknown;
        key?: unknown;
        value?: unknown;
        from?: unknown;
        changeable?: unknown;
        scope?: unknown;
        about?: unknown;
      }>;
    }>;
  };
  try {
    document = JSON.parse(stdout.trim()) as typeof document;
  } catch {
    throw failure("The control plane's profile settings could not be read.");
  }
  const source = typeof document.source === "string" ? document.source : undefined;
  const settings = (document.sections ?? []).flatMap((section) =>
    (section.entries ?? []).map((entry) => {
      const changeable = entry.changeable === true;
      // On profiles made on the control plane (`sbx profile add --control`), `changeable` can be
      // true for the maker or an admin while `scope` is null (settingLayer only checks team files);
      // those writes change the profile itself for everyone.
      const scope: "yours" | "team" | null | undefined =
        entry.scope === "yours" || entry.scope === "team"
          ? entry.scope
          : entry.scope === null
            ? changeable
              ? "team"
              : null
            : undefined;
      return {
        setting:
          typeof entry.setting === "string"
            ? entry.setting
            : `${String(section.name ?? "")}.${String(entry.key ?? "")}`,
        value: entry.value,
        from: String(entry.from ?? ""),
        changeable,
        ...(scope !== undefined ? { scope } : {}),
        ...(typeof entry.about === "string" ? { about: entry.about } : {}),
      };
    }),
  );
  const stored =
    (source !== undefined && source.includes("(made on its control plane")) ||
    settings.some((entry) => entry.from.startsWith("profile ("));
  return {
    settings,
    ...(typeof document.admin === "boolean" ? { admin: document.admin } : {}),
    ...(stored ? { stored: true } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

/** `sbx profile settings NAME --json`, one entry for each setting. */
export function parseProfileSettings(stdout: string): ReadonlyArray<SandboxProfileSetting> {
  return parseProfileSettingsDocument(stdout).settings;
}

/** `sbx team ls --json`: who may sign in to the control plane, and whether the caller is an admin. */
export function parseTeamDocument(stdout: string): SandboxTeamResult {
  let document: {
    members?: unknown;
    allowDomain?: unknown;
    programs?: unknown;
    you?: unknown;
    admin?: unknown;
  };
  try {
    document = JSON.parse(stdout.trim()) as typeof document;
  } catch {
    throw failure("The control plane's team list could not be read.");
  }
  const members: SandboxTeamMember[] = Array.isArray(document.members)
    ? document.members.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const raw = entry as Record<string, unknown>;
        if (typeof raw.email !== "string") return [];
        return [
          {
            email: raw.email,
            name: typeof raw.name === "string" ? raw.name : null,
            admin: raw.admin === true,
            from: typeof raw.from === "string" ? raw.from : "control plane",
            ...(typeof raw.by === "string" ? { by: raw.by } : {}),
            ...(typeof raw.at === "string" ? { at: raw.at } : {}),
          },
        ];
      })
    : [];
  const programs: SandboxTeamProgram[] = Array.isArray(document.programs)
    ? document.programs.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const raw = entry as Record<string, unknown>;
        if (typeof raw.name !== "string") return [];
        return [{ name: raw.name, issuer: typeof raw.issuer === "string" ? raw.issuer : "" }];
      })
    : [];
  return {
    members,
    ...(typeof document.allowDomain === "string" ? { allowDomain: document.allowDomain } : {}),
    programs,
    you: typeof document.you === "string" ? document.you : "",
    admin: document.admin === true,
  };
}

/** `sbx profile history NAME --json`: the team's settings' changes, newest first; [] if unreadable. */
export function parseProfileHistory(stdout: string): ReadonlyArray<SandboxProfileSettingChange> {
  try {
    const document = JSON.parse(stdout.trim()) as { changes?: unknown };
    if (!Array.isArray(document.changes)) return [];
    return document.changes.flatMap((change: unknown) => {
      if (typeof change !== "object" || change === null) return [];
      const { person, setting, before, after, at } = change as Record<string, unknown>;
      if (typeof person !== "string" || typeof setting !== "string" || typeof at !== "string") {
        return [];
      }
      return [{ person, setting, before: before ?? null, after: after ?? null, at }];
    });
  } catch {
    return [];
  }
}

const SANDBOX_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const PROFILE_NAME_RE = /^[a-z][a-z0-9-]{0,19}$/;
const SANDBOX_PROVIDER_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;

export function validateSandboxName(name: string): string | null {
  const trimmed = name.trim();
  return SANDBOX_NAME_RE.test(trimmed) ? trimmed : null;
}

export function validateProfileName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "defaults") return null;
  return PROFILE_NAME_RE.test(trimmed) ? trimmed : null;
}

export function validateSandboxProviderName(provider: string): string | null {
  const trimmed = provider.trim();
  return SANDBOX_PROVIDER_NAME_RE.test(trimmed) ? trimmed : null;
}

export function mergeSandboxProviders(
  ...groups: ReadonlyArray<ReadonlyArray<SandboxProfileProvider>>
): ReadonlyArray<SandboxProfileProvider> {
  const byName = new Map<string, SandboxProfileProvider>();
  for (const group of groups) {
    for (const candidate of group) {
      const name = candidate.name.trim();
      if (!name) continue;
      const description = candidate.description.trim() || name;
      const existing = byName.get(name);
      if (!existing || (existing.description === existing.name && description !== name)) {
        byName.set(name, { name, description });
      }
    }
  }
  return Array.from(byName.values());
}

export function inferRepoDirname(repoUrl?: string | null): string | null {
  if (!repoUrl) return null;
  const trimmed = repoUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!trimmed) return null;
  const normalized =
    trimmed.includes(":") && !trimmed.includes("://")
      ? trimmed.slice(trimmed.lastIndexOf(":") + 1)
      : trimmed;
  const last = normalized.split("/").findLast((segment) => segment.length > 0) ?? "";
  if (!last || last === "." || last === "..") return null;
  return last;
}

const JsonProviderEntrySchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    name: Schema.String,
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);

function normalizeProviderEntries(
  entries: ReadonlyArray<typeof JsonProviderEntrySchema.Type> | undefined,
): ReadonlyArray<SandboxProfileProvider> {
  if (!entries) return [];
  const normalized: Array<SandboxProfileProvider> = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (name) normalized.push({ name, description: name });
      continue;
    }
    const name = entry.name.trim();
    if (!name) continue;
    normalized.push({ name, description: entry.description?.trim() || name });
  }
  return normalized;
}

const JsonProfileEntrySchema = Schema.Struct({
  name: Schema.String,
  provider: Schema.optional(Schema.NullOr(Schema.String)),
  sandboxCount: Schema.optional(Schema.Number),
  sandboxes: Schema.optional(Schema.Number),
  plugins: Schema.optional(Schema.Array(Schema.String)),
  isDefault: Schema.optional(Schema.Boolean),
  source: Schema.optional(Schema.NullOr(Schema.String)),
  fromRepo: Schema.optional(Schema.NullOr(Schema.String)),
  defaultRepo: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  shared: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  providers: Schema.optional(Schema.Array(JsonProviderEntrySchema)),
});

const decodeProfileListJson = decodeJsonResult(
  Schema.Struct({
    defaultProfile: Schema.NullOr(Schema.String),
    profiles: Schema.Array(JsonProfileEntrySchema),
    providers: Schema.optional(Schema.Array(JsonProviderEntrySchema)),
  }),
);

/** `sbx profile ls --json`: the profiles, and which is the default. */
export function parseProfileListOutput(stdout: string): {
  readonly defaultProfile: string | null;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
  readonly providers: ReadonlyArray<SandboxProfileProvider>;
} {
  const decoded = decodeProfileListJson(stdout.trim());
  if (Result.isFailure(decoded)) return { defaultProfile: null, profiles: [], providers: [] };
  const value = decoded.success;
  const providerGroups: Array<ReadonlyArray<SandboxProfileProvider>> = [];
  const topLevelProviders = normalizeProviderEntries(value.providers);
  if (topLevelProviders.length > 0) {
    providerGroups.push(topLevelProviders);
  }
  const profiles = value.profiles.map((profile) => {
    const plugins = (profile.plugins ?? []).map((plugin) => plugin.trim()).filter(Boolean);
    const normalizedProfileProviders = normalizeProviderEntries(profile.providers);
    if (normalizedProfileProviders.length > 0) {
      providerGroups.push(normalizedProfileProviders);
    } else {
      const bareProvider = validateSandboxProviderName(profile.provider ?? "");
      if (bareProvider) {
        providerGroups.push([{ name: bareProvider, description: bareProvider }]);
      }
    }
    return {
      name: profile.name,
      provider: profile.provider ?? "",
      sandboxCount: Math.max(0, Math.trunc(profile.sandboxCount ?? profile.sandboxes ?? 0)),
      plugins,
      isDefault:
        profile.isDefault ??
        (value.defaultProfile !== null && profile.name === value.defaultProfile),
      source: profile.source ?? profile.fromRepo ?? null,
      shared: profile.shared ?? Boolean(profile.state),
      hasT3Plugin: plugins.includes("t3"),
      hasSshPlugin: plugins.includes("ssh"),
      hasTailscalePlugin: plugins.includes("tailscale"),
      ...(plugins.includes("s3") ? { hasS3Plugin: true } : {}),
      ...(profile.defaultRepo !== undefined ? { defaultRepo: profile.defaultRepo } : {}),
      ...(normalizedProfileProviders.length > 1 ? { providers: normalizedProfileProviders } : {}),
      ...(profile.error !== undefined ? { error: profile.error } : {}),
    };
  });
  return {
    defaultProfile: value.defaultProfile,
    profiles,
    providers: mergeSandboxProviders(...providerGroups),
  };
}

const JsonSandboxUrlSchema = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
});

const JsonSandboxEntrySchema = Schema.Struct({
  name: Schema.String,
  profile: Schema.String,
  status: Schema.String,
  since: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  wokeAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  sleptAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  owner: Schema.optional(Schema.NullOr(Schema.String)),
  repo: Schema.optional(Schema.NullOr(Schema.String)),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  provider: Schema.optional(Schema.NullOr(Schema.String)),
  s3EnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  gateway: Schema.optional(Schema.NullOr(Schema.Array(JsonSandboxUrlSchema))),
  urls: Schema.optional(Schema.NullOr(Schema.Array(JsonSandboxUrlSchema))),
  sleepThreads: Schema.optional(Schema.NullOr(Schema.Array(SandboxSleepThreadSnapshot))),
});

const decodeSandboxListJson = decodeJsonResult(
  Schema.Union([
    Schema.Array(JsonSandboxEntrySchema),
    Schema.Struct({ sandboxes: Schema.Array(JsonSandboxEntrySchema) }),
  ]),
);

function formatSinceTimestamp(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = DateTime.make(typeof value === "number" ? value * 1000 : value);
  if (Option.isNone(parsed)) {
    return typeof value === "string" ? value : null;
  }
  const parts = DateTime.toParts(DateTime.setZone(parsed.value, DateTime.zoneMakeLocal()));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(parts.month)}-${two(parts.day)} ${two(parts.hour)}:${two(parts.minute)}`;
}

const present = (value: string | null | undefined) => (value && value !== "-" ? value : null);

/** Keeps only valid `http:` / `https:` sandbox URLs, merged and deduplicated by normalized URL. */
export function normalizeSandboxPublishedUrls(
  ...lists: ReadonlyArray<
    | ReadonlyArray<{
        readonly name?: string | null | undefined;
        readonly url?: string | null | undefined;
      }>
    | null
    | undefined
  >
): ReadonlyArray<SandboxPublishedUrl> {
  const seen = new Set<string>();
  const urls: SandboxPublishedUrl[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!item.url) continue;
      const parsed = parseUrl(item.url.trim());
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) continue;
      if (seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      const url =
        parsed.pathname === "/" &&
        !parsed.search &&
        !parsed.hash &&
        !parsed.username &&
        !parsed.password
          ? parsed.origin
          : parsed.href;
      urls.push({
        name: item.name?.trim() || parsed.hostname,
        url,
      });
    }
  }
  return urls;
}

/** Strips the scheme and trailing slash from a published sandbox URL for compact UI labels. */
export function formatSandboxUrlDisplayHost(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

/** `sbx ls --json`: the sandboxes, with what their profiles say about them. */
export function parseSandboxListOutput(
  stdout: string,
  profiles: ReadonlyArray<SandboxProfileInfo>,
): ReadonlyArray<SandboxEntry> {
  const decoded = decodeSandboxListJson(stdout.trim());
  if (Result.isFailure(decoded)) return [];
  const entries = "sandboxes" in decoded.success ? decoded.success.sandboxes : decoded.success;
  return entries.map((entry) => {
    const awake = entry.status.trim().toLowerCase() === "awake";
    const profileInfo = profiles.find((profile) => profile.name === entry.profile);
    const hasSshPlugin = profileInfo?.hasSshPlugin ?? false;
    const hasS3Plugin = Boolean(profileInfo?.hasS3Plugin || entry.s3EnvironmentId);
    const urls = normalizeSandboxPublishedUrls(entry.gateway, entry.urls);
    const provider = present(entry.provider);
    const sleepThreads =
      !awake && entry.sleepThreads && entry.sleepThreads.length > 0
        ? entry.sleepThreads.map((t) => ({
            threadId: t.threadId,
            status: t.status,
            ...(t.updatedAt != null ? { updatedAt: t.updatedAt } : {}),
          }))
        : null;
    return {
      name: entry.name,
      profile: entry.profile,
      status: awake ? "awake" : "asleep",
      since: present(
        entry.since ??
          formatSinceTimestamp(awake ? entry.wokeAt : (entry.sleptAt ?? entry.createdAt)),
      ),
      owner: present(entry.owner),
      repo: present(entry.repo),
      branch: entry.branch ?? null,
      kind: entry.kind ?? null,
      sshHost: hasSshPlugin ? `sbx-${entry.name}` : null,
      hasT3Plugin: profileInfo?.hasT3Plugin ?? false,
      hasSshPlugin,
      ...(hasS3Plugin ? { hasS3Plugin: true } : {}),
      ...(provider ? { provider } : {}),
      ...(entry.s3EnvironmentId ? { s3EnvironmentId: entry.s3EnvironmentId } : {}),
      ...(entry.tags && Object.keys(entry.tags).length > 0 ? { tags: { ...entry.tags } } : {}),
      ...(urls.length > 0 ? { urls } : {}),
      ...(sleepThreads !== null ? { sleepThreads } : {}),
    };
  });
}

/** What a line `sbx up` writes while it works says about how far it is. */
export function classifyEnsureLogLine(
  line: string,
  mode: SandboxEnsureMode,
): {
  readonly stage: "creating" | "waking" | "booting" | "connecting";
  readonly message: string;
} | null {
  const lower = line.toLowerCase();
  if (lower.includes("pairing") || lower.includes("forwarding") || lower.includes("t3:ready")) {
    return { stage: "connecting", message: "Connecting to sandbox…" };
  }
  if (
    lower.includes("boot") ||
    lower.includes("setup") ||
    lower.includes("starting-t3") ||
    lower.includes("installing") ||
    lower.includes("clon")
  ) {
    return { stage: "booting", message: "Booting sandbox & running setup…" };
  }
  if (lower.includes("waking") || lower.includes("resuming")) {
    return { stage: "waking", message: "Waking sandbox…" };
  }
  if (
    lower.includes("creat") ||
    lower.includes("building") ||
    lower.includes("image") ||
    lower.includes("provision") ||
    lower.includes("schedul")
  ) {
    return { stage: "creating", message: "Creating sandbox…" };
  }
  if (mode === "new" && lower.includes("starting")) {
    return { stage: "creating", message: "Starting new sandbox…" };
  }
  return null;
}

/** Extracts a pairing link and its HTTP origin from `sbx up --pair` or `sbx pair` output. */
export function extractPairingUrl(
  output: string,
): { readonly pairingUrl: string; readonly httpBaseUrl: string } | null {
  const lineMatch = /^Pairing URL:\s*(\S+)/m.exec(output);
  let pairingUrl = lineMatch?.[1]?.trim() ?? null;
  if (!pairingUrl) {
    const appLinkMatch = /t3code:\/\/pair\?[^\s"'<>]*\bpairingUrl=([^\s"'<>&]+)/.exec(output);
    if (appLinkMatch?.[1]) {
      try {
        pairingUrl = decodeURIComponent(appLinkMatch[1]);
      } catch {
        pairingUrl = appLinkMatch[1];
      }
    }
  }
  if (!pairingUrl) {
    const urlMatch = /(https?:\/\/[^\s"'<>]+\/pair(?:#|\?)[^\s"'<>]+)/.exec(output);
    if (urlMatch?.[1]) {
      pairingUrl = urlMatch[1];
    }
  }
  if (!pairingUrl) return null;

  const parsed = parseUrl(pairingUrl);
  if (!parsed) return null;
  return {
    pairingUrl,
    httpBaseUrl: `${parsed.origin}/`,
  };
}

/** Extracts the sandbox working directory printed in `sbx up` output (e.g. `(branch → /work/repo)`). */
export function extractWorkdirFromUpOutput(output: string): string | null {
  const match = /\((?:[^→\n]+)\s*→\s*(\/[^\s)]+)\)/.exec(output);
  return match?.[1]?.trim() || null;
}

/** Recognizes untrusted or changed `.sbxctl` repo config errors emitted by local `sbx`. */
export function parseUntrustedRepoConfig(
  output: string,
): { readonly file: string; readonly changed: boolean } | null {
  const changedMatch =
    /this repo has a sandbox config,\s*([^,\n]+),\s*that changed since you trusted it/i.exec(
      output,
    );
  if (changedMatch?.[1]) {
    return { file: changedMatch[1].trim(), changed: true };
  }
  const untrustedMatch =
    /this repo has a sandbox config,\s*([^,\n]+),\s*that this machine has not been told to trust/i.exec(
      output,
    );
  if (untrustedMatch?.[1]) {
    return { file: untrustedMatch[1].trim(), changed: false };
  }
  const noteMatch =
    /this repo's sandbox config\s*\(([^)]+)\)\s*is not trusted on this machine/i.exec(output);
  if (noteMatch?.[1]) {
    return { file: noteMatch[1].trim(), changed: false };
  }
  return null;
}
