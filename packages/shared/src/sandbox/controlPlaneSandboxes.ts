/**
 * Sandboxes through an sbxctl control plane, as plain promises: what the server's SandboxService
 * does when a request carries a control plane, and what the mobile app does on its own when it
 * has no S3 Code server to ask. Failures are `SandboxOperationError`s.
 */
import {
  SANDBOX_CREATED_BY_TAG_KEY,
  SANDBOX_CREATED_BY_TAG_VALUE,
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxCreateProfileInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEnsureStage,
  SandboxOperationError,
  type SandboxProfileSetting,
  type SandboxProfileSettingsResult,
  type SandboxStatusResult,
  type SandboxTeamResult,
} from "@t3tools/contracts/sandbox";

import {
  callControlPlane,
  classifyEnsureLogLine,
  type ControlPlaneFetch,
  controlPlaneError,
  inferRepoDirname,
  parseProfileHistory,
  parseProfileListOutput,
  parseProfileSettingsDocument,
  parseSandboxListOutput,
  parseTeamDocument,
  parseLinkTicket,
  parseUpResult,
  SBX_UNKNOWN_COMMAND_EXIT,
  type SandboxLinkTicket,
  runControlPlane,
  validateProfileName,
  validateSandboxName,
  validateSandboxProviderName,
} from "./controlPlane.ts";
import { generateSandboxName } from "./sandboxNames.ts";

/** What every operation can be handed: the `fetch` to send with (the runtime's own otherwise). */
export interface ControlPlaneSandboxOptions {
  readonly fetch?: ControlPlaneFetch | undefined;
}

const failure = (message: string) => new SandboxOperationError({ message });

/** The last few lines of what a command said, without blank ones. */
export function lastMeaningfulLines(output: string, maxLines = 6): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.slice(-maxLines).join("\n");
}

export function optionalSandboxProfile(profile: string | undefined): string | undefined {
  const trimmed = profile?.trim() ?? "";
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw failure(`Invalid sandbox profile "${profile}".`);
  }
  return trimmed;
}

/** The provider asked for a new sandbox, if any, as `sbx up --provider` takes it. */
export function requestedSandboxProvider(
  input: Pick<SandboxEnsureInput, "provider">,
): string | undefined {
  const provider = input.provider?.trim() ?? "";
  if (!provider) return undefined;
  if (!validateSandboxProviderName(provider)) throw failure(`"${provider}" is not a provider.`);
  return provider;
}

/** Why a profile setting's name cannot be one, or null: SECTION.KEY, or a top-level key. */
export function profileSettingNameProblem(setting: string): string | null {
  return /^[\w-]+(\.[\w.-]+)?$/.test(setting)
    ? null
    : `"${setting}" is not a setting (SECTION.KEY).`;
}

const fetchOf = (options: ControlPlaneSandboxOptions | undefined) => options?.fetch ?? fetch;

/** The person's profiles and sandboxes on the control plane. */
export async function status(
  controlPlane: SandboxControlPlane,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxStatusResult> {
  const get = fetchOf(options);
  const profileRes = await callControlPlane(
    controlPlane,
    { argv: ["profile", "ls", "--json"] },
    get,
  );
  const parsedProfiles = parseProfileListOutput(profileRes.stdout);
  if (profileRes.exit !== 0 && parsedProfiles.profiles.length === 0) {
    return {
      available: true,
      sbxPath: controlPlane.url,
      defaultProfile: null,
      profiles: [],
      sandboxes: [],
      error: controlPlaneError(profileRes, "Failed to list the control plane's profiles."),
    };
  }
  // A control plane answers `ls` for the profile it is asked about only (its default without
  // one), so each of its healthy profiles is asked, all at once.
  const queryableProfiles = parsedProfiles.profiles.filter((profile) => !profile.error);
  const listed = await Promise.all(
    queryableProfiles.map((profile) =>
      callControlPlane(controlPlane, { profile: profile.name, argv: ["ls", "--json"] }, get).catch(
        (cause: unknown) => ({
          exit: 1,
          stdout: "",
          stderr: cause instanceof Error ? cause.message : String(cause),
        }),
      ),
    ),
  );
  const seen = new Set<string>();
  const sandboxes = listed
    .flatMap((lsRes) => parseSandboxListOutput(lsRes.stdout, parsedProfiles.profiles))
    .filter((sandbox) => {
      if (seen.has(sandbox.name)) return false;
      seen.add(sandbox.name);
      return true;
    });
  const failed = listed.find((lsRes) => lsRes.exit !== 0);
  return {
    available: true,
    sbxPath: controlPlane.url,
    defaultProfile: parsedProfiles.defaultProfile,
    profiles: parsedProfiles.profiles,
    ...(parsedProfiles.providers.length > 0 ? { providers: parsedProfiles.providers } : {}),
    sandboxes,
    error:
      failed && sandboxes.length === 0
        ? controlPlaneError(failed, "Failed to list the control plane's sandboxes.")
        : null,
  };
}

async function readDefaultProfile(
  controlPlane: SandboxControlPlane,
  get: ControlPlaneFetch,
): Promise<string | null> {
  const profileRes = await callControlPlane(
    controlPlane,
    { argv: ["profile", "ls", "--json"] },
    get,
  );
  return parseProfileListOutput(profileRes.stdout).defaultProfile;
}

export interface EnsureOptions extends ControlPlaneSandboxOptions {
  /** Each step, as it happens; the last is `ready`, with how to reach the sandbox. */
  readonly onEvent: (event: SandboxEnsureEvent) => void;
  /** Stops waiting for `sbx up` (the control plane may finish it anyway). */
  readonly signal?: AbortSignal | undefined;
  /** A random UUID, for a name made up for a new sandbox. */
  readonly uuid: () => string;
}

/**
 * Makes a sandbox, or wakes one, on the control plane, and says how to reach it: through S3
 * Connect, as the sandbox is linked to the person's S3 account. Starts with `checking`.
 */
export async function ensure(
  controlPlane: SandboxControlPlane,
  input: SandboxEnsureInput,
  options: EnsureOptions,
): Promise<SandboxEnsureEvent & { readonly connection: SandboxConnectionInfo }> {
  const get = fetchOf(options);
  const emit = options.onEvent;
  let profile = optionalSandboxProfile(input.profile);
  let knownRepo: string | null = input.repo?.trim() || null;
  const provider = input.mode === "new" ? requestedSandboxProvider(input) : undefined;

  let sandboxName: string;
  if (input.mode === "new") {
    const requested = input.name?.trim() ?? "";
    if (requested.length > 0) {
      const validated = validateSandboxName(requested);
      if (!validated) {
        throw failure(
          "Sandbox name must start with a letter or digit and contain only lowercase letters, digits, and hyphens (max 31 characters).",
        );
      }
      sandboxName = validated;
    } else {
      const existing = await status(controlPlane, { fetch: get });
      profile ??= existing.defaultProfile ?? undefined;
      sandboxName = generateSandboxName(
        input.nameSeed ?? options.uuid(),
        new Set(existing.sandboxes.map((entry) => entry.name)),
        input.nameStyle,
      );
    }
  } else {
    const validated = validateSandboxName(input.name?.trim() ?? "");
    if (!validated) throw failure("Select an existing sandbox to connect.");
    sandboxName = validated;
  }

  emit({ stage: "checking", message: "Checking sbxctl configuration…" });
  if (input.mode === "new") {
    if (profile === undefined) {
      profile = (await readDefaultProfile(controlPlane, get)) ?? undefined;
    }
  } else if (profile === undefined) {
    const initialStatus = await status(controlPlane, { fetch: get });
    const existing = initialStatus.sandboxes.find((entry) => entry.name === sandboxName);
    profile = existing?.profile ?? (initialStatus.defaultProfile || undefined);
    knownRepo = knownRepo ?? existing?.repo ?? null;
  }

  let stage: SandboxEnsureStage = input.mode === "new" ? "creating" : "waking";
  let message =
    input.mode === "new"
      ? `Creating sandbox "${sandboxName}"…`
      : `Waking sandbox "${sandboxName}"…`;
  const where = { sandboxName, ...(profile ? { profile } : {}) };
  emit({ stage, message, ...where });

  const argv = ["up", sandboxName];
  if (input.mode === "new") {
    if (knownRepo) argv.push("--repo", knownRepo);
    const branch = input.branch?.trim();
    if (branch) argv.push("--branch", branch);
    if (provider) argv.push("--provider", provider);
    if (input.waitSetup) argv.push("--wait-setup");
    if (input.skipStart) argv.push("--no-start");
    argv.push("--tag", `${SANDBOX_CREATED_BY_TAG_KEY}=${SANDBOX_CREATED_BY_TAG_VALUE}`);
  }
  argv.push("--no-open", "--json");

  // What it says while it works, as it comes.
  const result = await runControlPlane(
    controlPlane,
    { profile, argv },
    (line) => {
      const classified = classifyEnsureLogLine(line, input.mode);
      if (classified) {
        stage = classified.stage;
        message = classified.message;
      }
      emit({ stage, message, logLine: line, ...where });
    },
    get,
    options.signal,
  );
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `sbx up exited with code ${result.exit}.`));
  }
  const made = parseUpResult(result.stdout);
  if (!made.s3EnvironmentId) {
    throw failure(
      `"${sandboxName}" is up, but it is not linked to your S3 Connect account: the profile needs [s3], and the control plane an S3 account for you.`,
    );
  }
  if (made.workdir === null && knownRepo === null && input.mode === "existing") {
    const lsRes = await callControlPlane(
      controlPlane,
      { profile, argv: ["ls", "--json"] },
      get,
    ).catch(() => null);
    if (lsRes && lsRes.exit === 0) {
      knownRepo =
        parseSandboxListOutput(lsRes.stdout, []).find((entry) => entry.name === sandboxName)
          ?.repo ?? null;
    }
  }
  const repoDir = inferRepoDirname(knownRepo);
  const connection: SandboxConnectionInfo = {
    kind: "relay",
    environmentId: made.s3EnvironmentId,
    sandboxWorkdir: made.workdir ?? (repoDir ? `/work/${repoDir}` : "/work"),
  };
  emit({
    stage: "connecting",
    message: `Connecting to "${sandboxName}" through S3 Connect…`,
    ...where,
  });
  const ready = {
    stage: "ready" as const,
    message: `Sandbox "${sandboxName}" ready`,
    ...where,
    connection,
  };
  emit(ready);
  return ready;
}

/** sleep and rm: long enough that only the streamed request outlasts the proxies in front. */
async function act(
  controlPlane: SandboxControlPlane,
  profile: string | undefined,
  argv: ReadonlyArray<string>,
  done: string,
  failed: string,
  options: ControlPlaneSandboxOptions | undefined,
  signal: AbortSignal | undefined,
): Promise<SandboxActionResult> {
  const result = await runControlPlane(
    controlPlane,
    { ...(profile ? { profile } : {}), argv },
    () => {},
    fetchOf(options),
    signal,
  );
  if (result.exit !== 0) throw failure(controlPlaneError(result, failed));
  return {
    ok: true,
    message: lastMeaningfulLines(result.stderr, 2).replace(/^sbx:\s*/gm, "") || done,
  };
}

const sandboxNameOrFail = (name: string): string => {
  const validated = validateSandboxName(name);
  if (!validated) throw failure(`Invalid sandbox name "${name}".`);
  return validated;
};

/**
 * A ticket for linking a T3 server to the awake sandbox `name`'s (`sbx t3-link ticket`), or null
 * when its profile does not link sandboxes (no `[t3_link]` for this person).
 */
export async function linkTicket(
  controlPlane: SandboxControlPlane,
  name: string,
  options?: ControlPlaneSandboxOptions & { readonly profile?: string | undefined },
): Promise<SandboxLinkTicket | null> {
  const validated = sandboxNameOrFail(name);
  const profile = optionalSandboxProfile(options?.profile);
  const result = await callControlPlane(
    controlPlane,
    { profile, argv: ["t3-link", "ticket", validated, "--json"] },
    fetchOf(options),
  );
  if (result.exit === SBX_UNKNOWN_COMMAND_EXIT) return null;
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not get a link ticket for "${validated}".`));
  }
  const ticket = parseLinkTicket(result.stdout);
  if (!ticket) throw failure(`The control plane's link ticket for "${validated}" was not one.`);
  return ticket;
}

/** Puts a sandbox to sleep; its files stay. */
export async function sleep(
  controlPlane: SandboxControlPlane,
  name: string,
  options?: ControlPlaneSandboxOptions & {
    readonly profile?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<SandboxActionResult> {
  const validated = sandboxNameOrFail(name);
  const profile = optionalSandboxProfile(options?.profile);
  return act(
    controlPlane,
    profile,
    ["sleep", validated, "--json"],
    `Put "${validated}" to sleep.`,
    `Failed to sleep sandbox "${validated}".`,
    options,
    options?.signal,
  );
}

/**
 * Removes a sandbox. The control plane cannot ask whether to, so a caller that already asked
 * passes `force` (the server always has).
 */
const PLUGIN_COMMAND_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validatePluginCommandName(raw: string): string {
  const command = raw.trim();
  if (!PLUGIN_COMMAND_RE.test(command)) {
    throw failure(`Invalid plugin command "${raw}".`);
  }
  return command;
}

export async function remove(
  controlPlane: SandboxControlPlane,
  name: string,
  force: boolean,
  options?: ControlPlaneSandboxOptions & {
    readonly profile?: string | undefined;
    readonly tree?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<SandboxActionResult> {
  const validated = sandboxNameOrFail(name);
  const profile = optionalSandboxProfile(options?.profile);
  return act(
    controlPlane,
    profile,
    [
      "rm",
      validated,
      ...(force ? ["--force"] : []),
      ...(options?.tree ? ["--tree"] : []),
      "--json",
    ],
    `Removed sandbox "${validated}".`,
    `Failed to remove sandbox "${validated}".`,
    options,
    options?.signal,
  );
}

/** Runs a plugin-declared remote command targeting a sandbox on the control plane. */
export async function runPluginAction(
  controlPlane: SandboxControlPlane,
  input: {
    readonly name: string;
    readonly command: string;
    readonly profile?: string | undefined;
    readonly tree?: boolean | undefined;
  },
  options?: ControlPlaneSandboxOptions & {
    readonly signal?: AbortSignal | undefined;
  },
): Promise<SandboxActionResult> {
  const validated = sandboxNameOrFail(input.name);
  const command = validatePluginCommandName(input.command);
  const profile = optionalSandboxProfile(input.profile);
  return act(
    controlPlane,
    profile,
    [command, validated, ...(input.tree ? ["--tree"] : []), "--json"],
    `Completed ${command} on "${validated}".`,
    `Failed to run ${command} on "${validated}".`,
    options,
    options?.signal,
  );
}

/** A profile's settings as the control plane has them, its team's changes, and whether the person is an admin. */
export async function profileSettings(
  controlPlane: SandboxControlPlane,
  profile: string,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxProfileSettingsResult> {
  const get = fetchOf(options);
  const [result, history] = await Promise.all([
    callControlPlane(
      controlPlane,
      { profile, argv: ["profile", "settings", profile, "--json"] },
      get,
    ),
    // Older control planes have no history: that is no history, not a failure.
    callControlPlane(
      controlPlane,
      { profile, argv: ["profile", "history", profile, "--json"] },
      get,
    ).catch(() => null),
  ]);
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not read ${profile}'s settings.`));
  }
  const parsed = parseProfileSettingsDocument(result.stdout);
  return {
    profile,
    settings: parsed.settings,
    ...(parsed.admin !== undefined ? { admin: parsed.admin } : {}),
    ...(parsed.stored !== undefined ? { stored: parsed.stored } : {}),
    ...(parsed.source !== undefined ? { source: parsed.source } : {}),
    history: history && history.exit === 0 ? parseProfileHistory(history.stdout) : [],
  };
}

/** Sets one of a profile's settings (the person's own, or the team's for an admin); null resets it. */
export async function setProfileSetting(
  controlPlane: SandboxControlPlane,
  input: {
    readonly profile: string;
    readonly setting: string;
    readonly value: string | null;
    readonly team?: boolean | undefined;
  },
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxActionResult> {
  const problem = profileSettingNameProblem(input.setting);
  if (problem) throw failure(problem);
  const teamFlag = input.team ? ["--team"] : [];
  const argv =
    input.value === null
      ? ["profile", "unset", input.profile, input.setting, ...teamFlag, "--json"]
      : ["profile", "set", input.profile, input.setting, ...teamFlag, "--json", "--", input.value];
  const result = await callControlPlane(
    controlPlane,
    { profile: input.profile, argv },
    fetchOf(options),
  );
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not change ${input.setting}.`));
  }
  const told = lastMeaningfulLines(result.stderr, 1).replace(/^sbx:\s*/gm, "");
  return {
    ok: true,
    message:
      told ||
      (input.value === null
        ? `${input.setting} is the team's again.`
        : `${input.setting} is now yours.`),
  };
}

/** Makes a profile on the control plane (`sbx profile add NAME --control`). */
export async function createProfile(
  controlPlane: SandboxControlPlane,
  input: Omit<SandboxCreateProfileInput, "controlPlane">,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxActionResult> {
  const name = validateProfileName(input.name);
  if (!name) {
    throw failure(
      `"${input.name}" is not a valid profile name: lowercase letters, digits and dashes, starting with a letter (max 20 characters, not "defaults").`,
    );
  }
  const argv = ["profile", "add", name];
  const provider = requestedSandboxProvider({ provider: input.provider });
  if (provider) argv.push("--provider", provider);
  const repo = input.repo?.trim();
  if (repo) argv.push("--repo", repo);
  const like = input.like?.trim();
  if (like) argv.push("--like", like);
  const settings = input.settings?.trim();
  if (settings) argv.push("--settings", "-");
  if (input.dryRun) argv.push("--dry-run");
  argv.push("--json");
  const result = await callControlPlane(
    controlPlane,
    { argv, ...(settings ? { stdin: settings } : {}) },
    fetchOf(options),
  );
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not create profile "${name}".`));
  }
  const told = lastMeaningfulLines(result.stderr, 2).replace(/^sbx:\s*/gm, "");
  return {
    ok: true,
    message: told || `Created profile "${name}" on the control plane.`,
  };
}

/** Removes a profile made on the control plane (`sbx profile rm NAME`). */
export async function removeProfile(
  controlPlane: SandboxControlPlane,
  name: string,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxActionResult> {
  const validated = validateProfileName(name);
  if (!validated) throw failure(`Invalid profile name "${name}".`);
  const result = await callControlPlane(
    controlPlane,
    { profile: validated, argv: ["profile", "rm", validated, "--json"] },
    fetchOf(options),
  );
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not remove profile "${validated}".`));
  }
  const told = lastMeaningfulLines(result.stderr, 1).replace(/^sbx:\s*/gm, "");
  return {
    ok: true,
    message: told || `Removed profile "${validated}" from the control plane.`,
  };
}

/** Lists who may sign in to the control plane (`sbx team ls --json`). */
export async function team(
  controlPlane: SandboxControlPlane,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxTeamResult> {
  const result = await callControlPlane(
    controlPlane,
    { argv: ["team", "ls", "--json"] },
    fetchOf(options),
  );
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, "Could not list the control plane's team."));
  }
  return parseTeamDocument(result.stdout);
}

/** Adds someone to the control plane team, or updates their admin/name (`sbx team add`). */
export async function addTeamMember(
  controlPlane: SandboxControlPlane,
  input: Omit<SandboxAddTeamMemberInput, "controlPlane">,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxActionResult> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw failure(`"${input.email}" is not a valid email address.`);
  }
  const argv = ["team", "add", email];
  if (input.admin === true) argv.push("--admin");
  else if (input.admin === false) argv.push("--not-admin");
  const name = input.name?.trim();
  if (name) argv.push("--name", name);
  argv.push("--json");
  const result = await callControlPlane(controlPlane, { argv }, fetchOf(options));
  if (result.exit !== 0) {
    throw failure(controlPlaneError(result, `Could not update ${email} on the control plane.`));
  }
  const told = lastMeaningfulLines(result.stderr, 1).replace(/^sbx:\s*/gm, "");
  return { ok: true, message: told || `Updated ${email} on the control plane.` };
}

/** Removes someone from the control plane team (`sbx team rm`). */
export async function removeTeamMember(
  controlPlane: SandboxControlPlane,
  email: string,
  options?: ControlPlaneSandboxOptions,
): Promise<SandboxActionResult> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw failure(`"${email}" is not a valid email address.`);
  }
  const result = await callControlPlane(
    controlPlane,
    { argv: ["team", "rm", normalized, "--json"] },
    fetchOf(options),
  );
  if (result.exit !== 0) {
    throw failure(
      controlPlaneError(result, `Could not remove ${normalized} from the control plane.`),
    );
  }
  const told = lastMeaningfulLines(result.stderr, 1).replace(/^sbx:\s*/gm, "");
  return { ok: true, message: told || `Removed ${normalized} from the control plane.` };
}

/** The S3 Connect account a control plane links a person's sandboxes to (sbxctl's `s3` plugin). */
export const S3_CONNECT_ACCOUNT_SETTING = "s3.account";

/**
 * Sets `s3.account` to the person's S3 Connect email in each profile where it is theirs to set
 * and is not that already, so the sandboxes they make appear in their S3 Connect. Profiles
 * without it (control planes that don't have it) are left alone. Says which it set.
 */
export async function syncS3ConnectAccount(
  email: string,
  ops: {
    readonly profiles: () => Promise<ReadonlyArray<string>>;
    readonly settings: (profile: string) => Promise<ReadonlyArray<SandboxProfileSetting>>;
    readonly set: (profile: string, value: string) => Promise<void>;
  },
): Promise<ReadonlyArray<string>> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return [];
  const changed: string[] = [];
  for (const profile of await ops.profiles()) {
    const settings = await ops.settings(profile).catch(() => []);
    const setting = settings.find((one) => one.setting === S3_CONNECT_ACCOUNT_SETTING);
    if (!setting?.changeable || (setting.scope !== undefined && setting.scope !== "yours"))
      continue;
    if (typeof setting.value === "string" && setting.value.trim().toLowerCase() === wanted)
      continue;
    await ops.set(profile, wanted);
    changed.push(profile);
  }
  return changed;
}

/** `syncS3ConnectAccount` straight against the control plane. */
export async function syncS3ConnectAccountDirect(
  controlPlane: SandboxControlPlane,
  email: string,
  options?: ControlPlaneSandboxOptions,
): Promise<ReadonlyArray<string>> {
  return syncS3ConnectAccount(email, {
    profiles: async () =>
      parseProfileListOutput(
        (
          await callControlPlane(
            controlPlane,
            { argv: ["profile", "ls", "--json"] },
            fetchOf(options),
          )
        ).stdout,
      ).profiles.map((one) => one.name),
    settings: async (profile) => (await profileSettings(controlPlane, profile, options)).settings,
    set: async (profile, value) => {
      await setProfileSetting(
        controlPlane,
        { profile, setting: S3_CONNECT_ACCOUNT_SETTING, value },
        options,
      );
    },
  });
}
