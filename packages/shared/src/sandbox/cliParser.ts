import type {
  SandboxEnsureMode,
  SandboxEntry,
  SandboxProfileInfo,
  SandboxState,
  SandboxUntrustedRepoConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeJsonResult } from "../schemaJson.ts";
import { parseUrl } from "../url.ts";

const SANDBOX_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const PROFILE_NAME_RE = /^[a-z][a-z0-9-]{0,19}$/;

const JsonUntrustedRepoConfigSchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    file: Schema.String,
    changed: Schema.Boolean,
  }),
]);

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
  base: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  shared: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  providers: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
  ),
});

const JsonProfileListSchema = Schema.Struct({
  defaultProfile: Schema.NullOr(Schema.String),
  repoConfig: Schema.optional(Schema.NullOr(Schema.String)),
  untrusted: Schema.optional(Schema.NullOr(JsonUntrustedRepoConfigSchema)),
  profiles: Schema.Array(JsonProfileEntrySchema),
});

const JsonSandboxEntrySchema = Schema.Struct({
  name: Schema.String,
  profile: Schema.String,
  status: Schema.String,
  since: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  wokeAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  sleptAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  workdir: Schema.optional(Schema.NullOr(Schema.String)),
  owner: Schema.optional(Schema.NullOr(Schema.String)),
  repo: Schema.optional(Schema.NullOr(Schema.String)),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  provider: Schema.optional(Schema.NullOr(Schema.String)),
  s3EnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const JsonSandboxListSchema = Schema.Union([
  Schema.Array(JsonSandboxEntrySchema),
  Schema.Struct({
    sandboxes: Schema.Array(JsonSandboxEntrySchema),
  }),
]);

const decodeProfileListJson = decodeJsonResult(JsonProfileListSchema);
const decodeSandboxListJson = decodeJsonResult(JsonSandboxListSchema);

export function validateSandboxName(name: string): string | null {
  const trimmed = name.trim();
  return SANDBOX_NAME_RE.test(trimmed) ? trimmed : null;
}

export function validateProfileName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "defaults") return null;
  return PROFILE_NAME_RE.test(trimmed) ? trimmed : null;
}

export function generateSandboxName(
  projectTitleOrRepo?: string | null,
  randomHex = "a1b2",
): string {
  const repoPart = inferRepoDirname(projectTitleOrRepo) ?? projectTitleOrRepo ?? "sbx";
  const slug = repoPart
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const suffix = randomHex
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 4)
    .padEnd(4, "0");
  const prefix = (slug || "sbx").slice(0, 31 - 1 - suffix.length).replace(/-+$/g, "") || "sbx";
  return `${prefix}-${suffix}`;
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

export function parseUntrustedRepoConfig(output: string): SandboxUntrustedRepoConfig | null {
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

function buildProfileInfo(input: {
  readonly name: string;
  readonly provider: string;
  readonly sandboxCount: number;
  readonly plugins: ReadonlyArray<string>;
  readonly isDefault: boolean;
  readonly source: string | null;
  readonly shared: boolean;
  readonly defaultRepo?: string | null;
  readonly error?: string | null;
  readonly providers?: ReadonlyArray<{ readonly name: string; readonly description: string }>;
}): SandboxProfileInfo {
  const plugins = input.plugins.map((plugin) => plugin.trim()).filter(Boolean);
  return {
    name: input.name,
    provider: input.provider,
    sandboxCount: input.sandboxCount,
    plugins,
    isDefault: input.isDefault,
    source: input.source,
    shared: input.shared,
    hasT3Plugin: plugins.includes("t3"),
    hasSshPlugin: plugins.includes("ssh"),
    hasTailscalePlugin: plugins.includes("tailscale"),
    ...(plugins.includes("s3") ? { hasS3Plugin: true } : {}),
    ...(input.defaultRepo !== undefined ? { defaultRepo: input.defaultRepo } : {}),
    ...(input.providers
      ? { providers: input.providers.map(({ name, description }) => ({ name, description })) }
      : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  };
}

export function parseProfileListOutput(stdout: string): {
  readonly defaultProfile: string | null;
  readonly untrustedRepoConfig: SandboxUntrustedRepoConfig | null;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
} {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    const decoded = decodeProfileListJson(trimmed);
    if (Result.isSuccess(decoded)) {
      const value = decoded.success;
      const untrustedRepoConfig =
        typeof value.untrusted === "string"
          ? { file: value.untrusted, changed: false }
          : (value.untrusted ?? null);
      return {
        defaultProfile: value.defaultProfile,
        untrustedRepoConfig,
        profiles: value.profiles.map((profile) =>
          buildProfileInfo({
            name: profile.name,
            provider: profile.provider ?? "",
            sandboxCount: Math.max(0, Math.trunc(profile.sandboxCount ?? profile.sandboxes ?? 0)),
            plugins: profile.plugins ?? [],
            isDefault:
              profile.isDefault ??
              (value.defaultProfile !== null && profile.name === value.defaultProfile),
            source: profile.source ?? profile.fromRepo ?? null,
            shared: profile.shared ?? Boolean(profile.state),
            ...(profile.defaultRepo !== undefined ? { defaultRepo: profile.defaultRepo } : {}),
            ...(profile.error !== undefined ? { error: profile.error } : {}),
            ...(profile.providers && profile.providers.length > 1
              ? { providers: profile.providers }
              : {}),
          }),
        ),
      };
    }
  }

  const lines = stdout.split(/\r?\n/);
  const profiles: SandboxProfileInfo[] = [];
  const metaByName = new Map<string, { source: string; shared: boolean }>();
  let defaultProfile: string | null = null;
  let inTable = false;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!inTable) {
      if (/^PROFILE\s+PROVIDER\s+SANDBOXES\s+PLUGINS/.test(line.trim())) {
        inTable = true;
      }
      continue;
    }
    if (!line.trim()) {
      inTable = false;
      continue;
    }
    const rowMatch = /^([ *])(\S+)\s+(.+?)\s{2,}(\d+)\s+(.*)$/.exec(line);
    if (rowMatch) {
      const isDefault = rowMatch[1] === "*";
      const name = rowMatch[2]!;
      const provider = rowMatch[3]!.trim();
      const sandboxCount = Number.parseInt(rowMatch[4]!, 10) || 0;
      const plugins = rowMatch[5]!
        .split(",")
        .map((plugin) => plugin.trim())
        .filter(Boolean);
      if (isDefault) defaultProfile = name;
      profiles.push(
        buildProfileInfo({
          name,
          provider,
          sandboxCount,
          plugins,
          isDefault,
          source: null,
          shared: false,
        }),
      );
      continue;
    }
    const errMatch = /^([ *])(\S+)\s+(.+)$/.exec(line);
    if (errMatch) {
      const isDefault = errMatch[1] === "*";
      const name = errMatch[2]!;
      if (isDefault) defaultProfile = name;
      profiles.push(
        buildProfileInfo({
          name,
          provider: "",
          sandboxCount: 0,
          plugins: [],
          isDefault,
          source: null,
          shared: false,
          error: errMatch[3]!.trim(),
        }),
      );
    }
  }

  for (const rawLine of lines) {
    const repoMeta = /^\s{2}(\S+):\s+from\s+(.+)$/.exec(rawLine);
    if (!repoMeta) continue;
    const name = repoMeta[1]!;
    const detail = repoMeta[2]!;
    const shared = /\bshared\b/.test(detail);
    const source = detail.split(",")[0]?.trim() ?? detail.trim();
    metaByName.set(name, { source, shared });
  }

  return {
    defaultProfile,
    untrustedRepoConfig: parseUntrustedRepoConfig(stdout),
    profiles: profiles.map((profile) => {
      const meta = metaByName.get(profile.name);
      return meta ? { ...profile, source: meta.source, shared: meta.shared } : profile;
    }),
  };
}

function normalizeSandboxState(status: string): SandboxState {
  return status.trim().toLowerCase() === "awake" ? "awake" : "asleep";
}

function enrichSandboxEntry(
  raw: {
    readonly name: string;
    readonly profile: string;
    readonly status: string;
    readonly since: string | null;
    readonly owner: string | null;
    readonly repo: string | null;
    readonly branch: string | null;
    readonly kind: string | null;
    readonly provider?: string | null;
    readonly s3EnvironmentId?: string | null;
    readonly tags?: Readonly<Record<string, string>>;
  },
  profiles: ReadonlyArray<SandboxProfileInfo>,
): SandboxEntry {
  const profileInfo = profiles.find((profile) => profile.name === raw.profile);
  const hasT3Plugin = profileInfo?.hasT3Plugin ?? false;
  const hasSshPlugin = profileInfo?.hasSshPlugin ?? false;
  const hasS3Plugin = Boolean(profileInfo?.hasS3Plugin || raw.s3EnvironmentId);
  return {
    name: raw.name,
    profile: raw.profile,
    status: normalizeSandboxState(raw.status),
    since: raw.since && raw.since !== "-" ? raw.since : null,
    owner: raw.owner && raw.owner !== "-" ? raw.owner : null,
    repo: raw.repo && raw.repo !== "-" ? raw.repo : null,
    branch: raw.branch,
    kind: raw.kind,
    sshHost: hasSshPlugin ? `sbx-${raw.name}` : null,
    hasT3Plugin,
    hasSshPlugin,
    ...(hasS3Plugin ? { hasS3Plugin: true } : {}),
    ...(raw.provider ? { provider: raw.provider } : {}),
    ...(raw.s3EnvironmentId ? { s3EnvironmentId: raw.s3EnvironmentId } : {}),
    ...(raw.tags && Object.keys(raw.tags).length > 0 ? { tags: { ...raw.tags } } : {}),
  };
}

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

export function parseSandboxListOutput(
  stdout: string,
  profiles: ReadonlyArray<SandboxProfileInfo>,
): ReadonlyArray<SandboxEntry> {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const decoded = decodeSandboxListJson(trimmed);
    if (Result.isSuccess(decoded)) {
      const entries = "sandboxes" in decoded.success ? decoded.success.sandboxes : decoded.success;
      return entries.map((entry) => {
        const since =
          entry.since ??
          formatSinceTimestamp(
            entry.status.trim().toLowerCase() === "awake"
              ? entry.wokeAt
              : (entry.sleptAt ?? entry.createdAt),
          );
        return enrichSandboxEntry(
          {
            name: entry.name,
            profile: entry.profile,
            status: entry.status,
            since,
            owner: entry.owner ?? null,
            repo: entry.repo ?? null,
            branch: entry.branch ?? null,
            kind: entry.kind ?? null,
            ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
            ...(entry.s3EnvironmentId !== undefined
              ? { s3EnvironmentId: entry.s3EnvironmentId }
              : {}),
            ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
          },
          profiles,
        );
      });
    }
  }

  const lines = stdout.split(/\r?\n/);
  const entries: SandboxEntry[] = [];
  let inTable = false;

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!inTable) {
      if (/^NAME\s+PROFILE\s+(?:ON\s+)?STATUS\s+SINCE\s+BY\s+REPO/.test(trimmedLine)) {
        inTable = true;
      }
      continue;
    }
    if (!trimmedLine) continue;
    const match =
      /^(\S+)\s+(\S+)\s+(?:(\S+)\s+)?(awake|asleep|new|crashed)\s+(-|\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.+)$/.exec(
        trimmedLine,
      );
    if (!match) continue;
    const name = match[1]!;
    const profile = match[2]!;
    const provider = match[3] && match[3] !== "-" ? match[3] : null;
    const status = match[4]!;
    const since = match[5]!;
    const owner = match[6]!;
    const what = match[7]!.trim();

    let repo: string | null = what === "-" ? null : what;
    let branch: string | null = null;
    let kind: string | null = "dev";
    const previewMatch = /^(.*?)\s+\(preview of ([^)]+)\)$/.exec(what);
    if (previewMatch) {
      const repoPart = previewMatch[1]!.trim();
      repo = repoPart === "-" || !repoPart ? null : repoPart;
      branch = previewMatch[2]!.trim();
      kind = "preview";
    }

    entries.push(
      enrichSandboxEntry(
        {
          name,
          profile,
          status,
          since,
          owner,
          repo,
          branch,
          kind,
          ...(provider ? { provider } : {}),
        },
        profiles,
      ),
    );
  }

  return entries;
}

export function extractPairingUrl(
  output: string,
): { readonly pairingUrl: string; readonly httpBaseUrl: string } | null {
  const lineMatch = /^Pairing URL:\s*(\S+)/m.exec(output);
  const directCandidate = lineMatch?.[1]?.trim();

  let pairingUrl = directCandidate ?? null;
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

export function extractWorkdirFromUpOutput(output: string): string | null {
  const match = /\((?:[^→\n]+)\s*→\s*(\/[^\s)]+)\)/.exec(output);
  return match?.[1]?.trim() || null;
}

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
  if (lower.includes("creat") || lower.includes("building") || lower.includes("image")) {
    return { stage: "creating", message: "Creating sandbox…" };
  }
  if (mode === "new" && lower.includes("starting")) {
    return { stage: "creating", message: "Starting new sandbox…" };
  }
  return null;
}
