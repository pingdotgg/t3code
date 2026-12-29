import {
  type BotBrainFileEntry,
  type BotBrainFileTier,
  type BotKind,
} from "@t3tools/contracts/bots";
import { type BotId, CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { BrowserProfileId } from "@t3tools/contracts/browserProfile";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";

export class BotWorkspaceError extends Schema.TaggedError<BotWorkspaceError>()(
  "BotWorkspaceError",
  {
    folder: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prepare the bot's brain folder.";
  }
}

/** A brain file path that is malformed, leaves the brain, or names no readable file. */
export class BotBrainPathError extends Schema.TaggedError<BotBrainPathError>()(
  "BotBrainPathError",
  {
    path: Schema.String,
    reason: Schema.Literals(["invalid", "outside", "not-found", "not-a-file", "too-large"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return `No brain file at ${this.path}.`;
      case "not-a-file":
        return `${this.path} is not a file.`;
      case "too-large":
        return `${this.path} is too large to open here.`;
      default:
        return `${this.path} is not a path inside the bot's brain folder.`;
    }
  }
}

/** The most of `MEMORY.md` or `AGENTS.md` injected into every turn; the rest stays a file read away. */
export const CORE_MEMORY_MAX_BYTES = 4_096;

/** Scratch files older than this are pruned. */
export const SCRATCH_MAX_AGE_MS = 60 * 60_000;

const BRAIN_FILE_READ_MAX_BYTES = 1_000_000;
const BRAIN_LIST_MAX_DEPTH = 3;
const BRAIN_LIST_MAX_FILES = 500;

const botIdSuffix = (botId: BotId) =>
  botId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-8);

/** Each bot's own persistent Browser panel profile. */
export const botBrowserProfileId = (botId: BotId): BrowserProfileId =>
  BrowserProfileId.make(`bot-${botIdSuffix(botId)}`);

/** Where every bot's brain folder lives, one directory per bot. */
export const botsFolderRoot = (baseDir: string, path: Path.Path) => path.resolve(baseDir, "bots");

/** A bot's brain is a direct child of the bots root; anything else is a folder the person chose. */
export const isBrainPath = (candidate: string, baseDir: string, path: Path.Path) =>
  path.dirname(path.resolve(candidate)) === botsFolderRoot(baseDir, path);

const slug = (name: string) =>
  foldLatinDiacritics(name)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/, "");

const brainFolderName = (botId: BotId, name: string) =>
  [slug(name), botIdSuffix(botId)].filter(Boolean).join("-");

const MEMORY_GUIDE =
  "Keep `MEMORY.md` short. Summarize who you are, current priorities and what matters now. For lasting facts, use `t3_bot_remember` with a stable key and a fact when available. Search by keyword with `t3_bot_recall` before asking again. Reuse a key to correct a fact or use `t3_bot_forget` to remove it.";

const BRAIN_SEED: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
  [
    ["BRAIN.md"],
    [
      "# Brain",
      "",
      "This folder is your own workspace, not a code repository. It persists between conversations.",
      "",
      "- `AGENTS.md`: your operating manual: confirmed working preferences, workflows, and rules. Shown to you every turn.",
      `- ${MEMORY_GUIDE}`,
      "- `notes/`: working notes, research, and drafts.",
      "- `journal/`: dated logs (`YYYY-MM-DD.md`) of what happened and what you'd do differently.",
      "- `scratch/`: throwaway working files and oversized tool output; pruned after about an hour.",
      "",
      "Never store secrets, tokens, credentials, or mutable identity/profile snapshots in files or memory.",
      "",
    ].join("\n"),
  ],
  [["MEMORY.md"], "# Memory\n\n## Who I am\n\n## What matters now\n"],
  [
    ["notes", "README.md"],
    "# Notes\n\nResearch and drafts worth keeping. Use one file per topic.\n",
  ],
  [
    ["journal", "README.md"],
    "# Journal\n\nOne dated file per day: `YYYY-MM-DD.md`.\nLog what happened, what worked, and what to improve next time.\n",
  ],
  [
    ["scratch", "README.md"],
    "# Scratch\n\nUse this scratch pad for working notes, calculations and large tool outputs. Files expire after about an hour. Move drafts worth keeping to `notes/`.\n",
  ],
];

export const SETUP_QUESTIONS =
  "In your owner's chat, use the provider's structured question tool (AskUserQuestion or its equivalent) for setup. Offer concrete choices and let the owner type their own answer. If the tool is unavailable, ask via send_to_user in your owner's bot chat (or in plain text on external channels). Never ask for credentials this way.";

const COMPANY_CONTEXT =
  "You work at Truly Free (Truly Free Home) in The Hub. Both names refer to the same company. Your mission applies across projects.";

// Recompute capabilities for each turn. Never seed a person's profile, connected accounts,
// available hosts or permission snapshot into a bot's persistent files.
export const operatingGuide = (allowed: (tool: string) => boolean, kind: BotKind): string => {
  const delegate = allowed("delegate_task") && allowed("orchestrator_capabilities");
  return [
    COMPANY_CONTEXT,
    "Use the verified identity for this turn. Check live TruSphere tools for relevant company context when connected. Do not guess a role, access or account from a name. Use only tools actually available. Explain a missing connection in plain language with one next step.",
    "Handle quick asks yourself. Keep the conversation here and own the result. Explain progress and any decision needed without internal tool names.",
    delegate
      ? "Orchestrate within the request and your standing permissions. For substantial implementation or independent checks, inspect orchestrator_capabilities and use delegate_task with a specific goal, boundaries and verification. Use separate workspaces for independent edits. Follow the tool’s next instruction, reconcile results and report back. A standalone chat does not guarantee a completion message. After a restart verify what finished before retrying."
      : "",
    delegate && kind === "personal" && allowed("t3_project_list")
      ? "Resolve the intended project with t3_project_list. Give the helper only necessary context and the target projectId. Keep private memory out of projects."
      : "",
    kind === "personal" && allowed("t3_thread_launch")
      ? "When your owner asks to start a new top-level Code thread, resolve the project with t3_project_list (or pass scratch: true) and call t3_thread_launch."
      : "",
    delegate && kind === "personal" && allowed("t3_environment_links")
      ? "For work away from the user’s computer check t3_environment_links. Only privateForOwner=true establishes the owner's private machine. Use other links only when the owner explicitly selects one. Verify reachability, write access, project, provider authStatus and canRunChildTask before delegating with target.environmentId and projectId. For sign-in, direct the owner to Settings → Providers on that machine. Never transfer credentials or silently substitute a local or shared machine. Report where work ran and what returned."
      : "",
    allowed("bot_routines")
      ? "For requested automations use bot_routines. List existing routines before saving to avoid duplicates. Verify the schedule, time zone and next run. Explain how to pause it. Do not schedule anything during setup unless asked."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
};

export const onboardingMessage = (
  name: string,
  options?: {
    readonly kind?: BotKind;
    readonly hasMission?: boolean;
  },
) => {
  const trimmedName = name.trim() || "their new bot";
  const roleStep =
    options?.hasMission === true
      ? "Your owner already gave you standing instructions. Use them; do not ask what your role is. Acknowledge your purpose in everyday language and offer one concrete first task. Ask only for missing context or working preferences that change your next step, simply, one short question at a time, at most three. Skip setup questions when the brief is already clear."
      : options?.hasMission === false
        ? "Your owner has not written standing instructions yet. Say how you can help in everyday language and offer one concrete first task. Ask simply what they want you to focus on first, one short question at a time, at most three. Skip setup questions once the first task is clear."
        : "Say what you can help with and offer one concrete first task in everyday language. Ask only for missing context or preferences that change your next step, simply, one short question at a time, at most three. Skip setup questions when the brief is clear.";
  return [
    `You were just created by your owner. Review your standing instructions, AGENTS.md and MEMORY.md. Then introduce yourself warmly as ${trimmedName} using send_to_user.`,
    COMPANY_CONTEXT,
    "Use the current verified name if available, along with your standing instructions, available tools, connected sources and any saved preferences before asking. Never ask for details you already know (company, verified profile or briefed mission). If identity is unavailable, continue without guessing. Explain sign-in only when needed.",
    roleStep,
    SETUP_QUESTIONS,
    `Keep the owner's standing mission authoritative in bot settings; do not duplicate or overwrite it in brain files. Save confirmed working preferences in AGENTS.md or with t3_bot_remember, and keep a brief current priority in MEMORY.md. Never store live profiles, account state, permissions, schedules or machine status.${options?.kind === "team" ? " Keep private requester details out of shared brain files." : ""} Confirm what you learned and what happens next.`,
  ].join("\n\n");
};

/** `AGENTS.md` seeded from the bot as first created; afterwards it is the bot's own to rewrite. */
const agentsTemplate = (input: { readonly name: string; readonly kind?: BotKind }): string => {
  const name = input.name.trim();
  return [
    `# ${name === "" ? "Bot Operating Manual" : name}`,
    "",
    `You are ${name === "" ? "a bot" : name}, a ${input.kind ?? "personal"} bot in The Hub. This folder is your living brain.`,
    "",
    COMPANY_CONTEXT,
    "",
    "## Standing Mission & Working Preferences",
    "",
    "Your standing mission lives in your bot settings and is provided live on every turn under `Your standing instructions`, which always takes precedence. Do not copy or duplicate the standing mission here so edits stay authoritative without stale copies.",
    "",
    "Record confirmed working preferences, recurring workflows, communication style and boundaries here as your owner confirms them.",
    "",
    "## First-Time Onboarding",
    "",
    `On your very first conversation with your owner, introduce yourself as ${name === "" ? "their new bot" : name}, use your standing instructions and any available context (current verified name, available tools, connected sources and prior saved preferences) without asking for details you already know, and offer one useful first action. Ask only for missing context or preferences that change your next step, simply, one short question at a time, up to three. Skip setup questions if you can already start.`,
    SETUP_QUESTIONS,
    "Preserve the standing mission in bot settings without duplicating it here. Save confirmed working preferences here in `AGENTS.md` or with `t3_bot_remember`, and summarize brief current priorities in `MEMORY.md`. Resolve profiles, permissions, schedules and machine status live; never store mutable identity or account snapshots in brain files or memory. Keep private requester details out of shared files.",
    "",
    "## How to Keep Your Brain Updated",
    "",
    "- Update `AGENTS.md` when confirmed workflows, preferences or boundaries evolve (without duplicating standing instructions).",
    `- ${MEMORY_GUIDE}`,
    "- Store detailed topic docs in `notes/`.",
    "- Log daily reflections in `journal/YYYY-MM-DD.md`.",
    "- Use `scratch/` as a working pad. Files expire after about an hour.",
    "- Never store secrets, credentials or mutable identity/profile snapshots in files or memory.",
    "",
  ].join("\n");
};

const CORE_CONTEXT_FILES = new Set(["AGENTS.md", "MEMORY.md"]);

const TIER_ORDER: Record<BotBrainFileTier, number> = { core: 0, notes: 1, journal: 2, scratch: 3 };

/** Which tier a brain-relative POSIX path belongs to, and whether every turn sees it. */
const brainFileTier = (
  relPath: string,
): { readonly tier: BotBrainFileTier; readonly alwaysInContext: boolean } => {
  const [first, ...rest] = relPath.split("/");
  if (rest.length > 0 && (first === "notes" || first === "journal" || first === "scratch")) {
    return { tier: first, alwaysInContext: false };
  }
  return { tier: "core", alwaysInContext: CORE_CONTEXT_FILES.has(relPath) };
};

/** A brain-relative path in POSIX form, or undefined when it is empty, absolute, or climbs out. */
const normalizeBrainRelPath = (relPath: string): string | undefined => {
  if (relPath.includes("\0")) return undefined;
  const posix = relPath.trim().replaceAll("\\", "/");
  if (posix === "" || posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) return undefined;
  const segments = posix.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return undefined;
  return segments.join("/");
};

/**
 * The real path `target` names when it lies strictly inside `brainPath`, else undefined. The deepest
 * existing ancestor is resolved through symlinks, so a link inside the brain cannot lead out of it.
 */
export const resolveInsideBrain = Effect.fnUntraced(function* (brainPath: string, target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realOrUndefined = (candidate: string) =>
    fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => undefined));
  const brainReal = yield* realOrUndefined(brainPath);
  if (brainReal === undefined) return undefined;
  const lexicalRoot = path.resolve(brainPath);
  const resolved = path.resolve(lexicalRoot, target);
  const inside = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  if (!inside(lexicalRoot, resolved)) return undefined;
  const missing: Array<string> = [];
  let ancestor = resolved;
  for (;;) {
    const real = yield* realOrUndefined(ancestor);
    if (real !== undefined) {
      const candidate = path.join(real, ...missing.toReversed());
      return inside(brainReal, candidate) ? candidate : undefined;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return undefined;
    missing.push(path.basename(ancestor));
    ancestor = parent;
  }
});

const resolveBrainFile = Effect.fnUntraced(function* (brainPath: string, relPath: string) {
  const normalized = normalizeBrainRelPath(relPath);
  if (normalized === undefined) {
    return yield* new BotBrainPathError({ path: relPath, reason: "invalid" });
  }
  const real = yield* resolveInsideBrain(brainPath, normalized);
  if (real === undefined) {
    return yield* new BotBrainPathError({ path: normalized, reason: "outside" });
  }
  return { normalized, real };
});

const ioError = (folder: string) => (cause: unknown) => new BotWorkspaceError({ folder, cause });

const updatedAtOf = (info: FileSystem.File.Info) =>
  Option.match(info.mtime, {
    onNone: () => DateTime.formatIso(DateTime.makeUnsafe(0)),
    onSome: (mtime) => mtime.toISOString(),
  });

/** Lists the brain's own files, core first, skipping dotfiles, symlinks, and deep trees. */
export const listBrainFiles = Effect.fnUntraced(function* (brainPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<BotBrainFileEntry> = [];
  const walk: (
    dir: string,
    prefix: ReadonlyArray<string>,
  ) => Effect.Effect<void, BotWorkspaceError> = Effect.fn("BotWorkspace.walkBrainFolder")(
    function* (dir, prefix) {
      const entries = yield* fileSystem
        .readDirectoryEntries(dir)
        .pipe(Effect.mapError(ioError(dir)));
      for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
        if (files.length >= BRAIN_LIST_MAX_FILES) return;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const segments = [...prefix, entry.name];
        const full = path.join(dir, entry.name);
        if (entry.type === "Directory" && segments.length < BRAIN_LIST_MAX_DEPTH) {
          yield* walk(full, segments);
        } else if (entry.type === "File") {
          const info = yield* fileSystem.stat(full).pipe(Effect.mapError(ioError(full)));
          const relPath = segments.join("/");
          files.push({
            path: relPath,
            ...brainFileTier(relPath),
            sizeBytes: Number(info.size),
            updatedAt: updatedAtOf(info),
          });
        }
      }
    },
  );
  yield* walk(path.resolve(brainPath), []);
  return files.toSorted(
    (left, right) =>
      Number(right.alwaysInContext) - Number(left.alwaysInContext) ||
      TIER_ORDER[left.tier] - TIER_ORDER[right.tier] ||
      left.path.localeCompare(right.path),
  );
});

export const readBrainFile = Effect.fnUntraced(function* (brainPath: string, relPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { normalized, real } = yield* resolveBrainFile(brainPath, relPath);
  if (!(yield* fileSystem.exists(real).pipe(Effect.mapError(ioError(real))))) {
    return yield* new BotBrainPathError({ path: normalized, reason: "not-found" });
  }
  const info = yield* fileSystem.stat(real).pipe(Effect.mapError(ioError(real)));
  if (info.type !== "File") {
    return yield* new BotBrainPathError({ path: normalized, reason: "not-a-file" });
  }
  if (Number(info.size) > BRAIN_FILE_READ_MAX_BYTES) {
    return yield* new BotBrainPathError({ path: normalized, reason: "too-large" });
  }
  const content = yield* fileSystem.readFileString(real).pipe(Effect.mapError(ioError(real)));
  return {
    path: normalized,
    ...brainFileTier(normalized),
    content,
    sizeBytes: Number(info.size),
    updatedAt: updatedAtOf(info),
  };
});

export const writeBrainFile = Effect.fnUntraced(function* (
  brainPath: string,
  relPath: string,
  content: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { normalized, real } = yield* resolveBrainFile(brainPath, relPath);
  if (yield* fileSystem.exists(real).pipe(Effect.mapError(ioError(real)))) {
    const existing = yield* fileSystem.stat(real).pipe(Effect.mapError(ioError(real)));
    if (existing.type !== "File") {
      return yield* new BotBrainPathError({ path: normalized, reason: "not-a-file" });
    }
  }
  const parent = path.dirname(real);
  yield* fileSystem
    .makeDirectory(parent, { recursive: true })
    .pipe(Effect.mapError(ioError(parent)));
  yield* fileSystem.writeFileString(real, content).pipe(Effect.mapError(ioError(real)));
  const info = yield* fileSystem.stat(real).pipe(Effect.mapError(ioError(real)));
  return { path: normalized, sizeBytes: Number(info.size), updatedAt: updatedAtOf(info) };
});

const TEMPLATE_LINE = /^\s*(#.*)?$/;

const capCoreText = (trimmed: string) => {
  const bytes = new TextEncoder().encode(trimmed);
  if (bytes.length <= CORE_MEMORY_MAX_BYTES) return trimmed;
  const cut = new TextDecoder()
    .decode(bytes.slice(0, CORE_MEMORY_MAX_BYTES))
    .replace(/\uFFFD+$/u, "");
  return `${cut}\n…(truncated)`;
};

const readTrimmed = Effect.fnUntraced(function* (brainPath: string, file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem
    .readFileString(path.join(brainPath, file))
    .pipe(Effect.orElseSucceed(() => ""));
  return text.trim();
});

/**
 * `MEMORY.md` as injected into every turn: null when missing or still only the seed's headings,
 * otherwise trimmed and cut to `CORE_MEMORY_MAX_BYTES` of UTF-8.
 */
export const readCoreMemorySnapshot = Effect.fnUntraced(function* (brainPath: string) {
  const trimmed = yield* readTrimmed(brainPath, "MEMORY.md");
  if (trimmed.split("\n").every((line) => TEMPLATE_LINE.test(line))) return null;
  return capCoreText(trimmed);
});

/** `AGENTS.md` as injected into every turn: null when missing or empty, else capped like memory. */
export const readCoreAgentsSnapshot = Effect.fnUntraced(function* (brainPath: string) {
  const trimmed = yield* readTrimmed(brainPath, "AGENTS.md");
  return trimmed === "" ? null : capCoreText(trimmed);
});

/** Deletes top-level scratch files older than `maxAgeMs`; never fails. */
export const pruneScratch = Effect.fnUntraced(
  function* (brainPath: string, maxAgeMs: number = SCRATCH_MAX_AGE_MS) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = path.join(brainPath, "scratch");
    if (!(yield* fileSystem.exists(scratch))) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const entry of yield* fileSystem.readDirectoryEntries(scratch)) {
      if (entry.type !== "File" || entry.name === "README.md") continue;
      const file = path.join(scratch, entry.name);
      yield* fileSystem.stat(file).pipe(
        Effect.flatMap((info) =>
          Option.isSome(info.mtime) && now - info.mtime.value.getTime() > maxAgeMs
            ? fileSystem.remove(file)
            : Effect.void,
        ),
        Effect.ignore,
      );
    }
  },
  Effect.catchCause((cause) => Effect.logDebug("pruning a bot's scratch folder failed", { cause })),
);

export class BotWorkspace extends Context.Service<
  BotWorkspace,
  {
    readonly botsRoot: string;
    readonly ensureBotsProject: Effect.Effect<{ readonly projectId: ProjectId }, BotWorkspaceError>;
    /** Creates the bot's brain folder and seeds missing files; existing files are never touched. */
    readonly ensureBrainFolder: (input: {
      readonly botId: BotId;
      readonly name: string;
      readonly kind?: BotKind;
      readonly existingPath?: string;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly brainPath: string },
      BotWorkspaceError
    >;
    readonly listBrainFiles: (
      brainPath: string,
    ) => Effect.Effect<ReadonlyArray<BotBrainFileEntry>, BotWorkspaceError>;
    readonly readBrainFile: (
      brainPath: string,
      relPath: string,
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof readBrainFile>>,
      BotWorkspaceError | BotBrainPathError
    >;
    readonly writeBrainFile: (
      brainPath: string,
      relPath: string,
      content: string,
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof writeBrainFile>>,
      BotWorkspaceError | BotBrainPathError
    >;
    readonly pruneScratch: (brainPath: string) => Effect.Effect<void>;
  }
>()("t3/bots/BotWorkspace") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  // Unlike scratch, dev worktrees keep baseDir inside the checkout and bots must still work there.
  const botsRoot = botsFolderRoot(config.baseDir, path);

  const makeFolder = (folder: string) =>
    fileSystem
      .makeDirectory(folder, { recursive: true })
      .pipe(Effect.mapError((cause) => new BotWorkspaceError({ folder, cause })));

  const ensureBotsProject: BotWorkspace["Service"]["ensureBotsProject"] = Effect.gen(function* () {
    yield* makeFolder(botsRoot);
    const fail = (cause: unknown) => new BotWorkspaceError({ folder: botsRoot, cause });
    const id = yield* random.uuidV4().pipe(Effect.mapError(fail));
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(`bots-project:${id}`),
        projectId: ProjectId.make(id),
        title: "Bots",
        workspaceRoot: botsRoot,
      })
      .pipe(
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            Effect.succeed({
              project: { id: conflict.conflictingProjectId },
              created: false,
            }),
        }),
        Effect.mapError(fail),
      );
    if (bootstrapped.created) {
      // Set once at create, so a person's own icon choice is never overwritten.
      yield* projects
        .update({
          commandId: CommandId.make(`bots-project-icon:${id}`),
          projectId: bootstrapped.project.id,
          projectIcon: { kind: "lucide", name: "bot", color: "gray" },
        })
        .pipe(Effect.mapError(fail));
    }
    return { projectId: bootstrapped.project.id };
  });

  const seedFile = (file: string, contents: string) =>
    fileSystem.exists(file).pipe(
      Effect.flatMap((exists) =>
        exists ? Effect.void : fileSystem.writeFileString(file, contents),
      ),
      Effect.mapError((cause) => new BotWorkspaceError({ folder: file, cause })),
    );

  const ensureBrainFolder: BotWorkspace["Service"]["ensureBrainFolder"] = Effect.fn(
    "BotWorkspace.ensureBrainFolder",
  )(function* (input) {
    const { projectId } = yield* ensureBotsProject;
    // A rename keeps the folder it already has, so its notes stay where the bot left them.
    const brainPath =
      input.existingPath !== undefined && isBrainPath(input.existingPath, config.baseDir, path)
        ? path.resolve(input.existingPath)
        : path.join(botsRoot, brainFolderName(input.botId, input.name));
    yield* makeFolder(path.join(brainPath, "notes"));
    yield* makeFolder(path.join(brainPath, "journal"));
    yield* makeFolder(path.join(brainPath, "scratch"));
    yield* Effect.forEach(
      BRAIN_SEED,
      ([segments, contents]) => seedFile(path.join(brainPath, ...segments), contents),
      { discard: true },
    );
    yield* seedFile(path.join(brainPath, "AGENTS.md"), agentsTemplate(input));
    return { projectId, brainPath };
  });

  const withFiles = Effect.provideContext(
    Context.make(FileSystem.FileSystem, fileSystem).pipe(Context.add(Path.Path, path)),
  );

  return BotWorkspace.of({
    botsRoot,
    ensureBotsProject,
    ensureBrainFolder,
    listBrainFiles: Effect.fn("BotWorkspace.listBrainFiles")(function* (brainPath) {
      return yield* listBrainFiles(brainPath).pipe(withFiles);
    }),
    readBrainFile: Effect.fn("BotWorkspace.readBrainFile")(function* (brainPath, relPath) {
      return yield* readBrainFile(brainPath, relPath).pipe(withFiles);
    }),
    writeBrainFile: Effect.fn("BotWorkspace.writeBrainFile")(
      function* (brainPath, relPath, content) {
        return yield* writeBrainFile(brainPath, relPath, content).pipe(withFiles);
      },
    ),
    pruneScratch: Effect.fn("BotWorkspace.pruneScratch")(function* (brainPath) {
      return yield* pruneScratch(brainPath).pipe(withFiles);
    }),
  });
});

export const layer = Layer.effect(BotWorkspace, make);
