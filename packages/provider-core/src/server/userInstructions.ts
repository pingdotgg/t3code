import type { ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/** One file from the `agentInstructionFiles` setting, read when a provider session starts. */
export interface UserInstructionFile {
  readonly path: string;
  readonly text: string;
}

/** One file, or files of which the provider reads only the first that exists. */
export type InstructionFileChoice = string | ReadonlyArray<string>;

/**
 * The instruction files a provider reads by itself. T3 Code leaves out a listed file whose real
 * path is among them, so the agent never gets the same rules twice.
 */
export interface NativeInstructionSources {
  /** The session's working directory; project files are looked up from here. */
  readonly cwd: string | null;
  /**
   * Files the provider reads in every session, such as `~/.codex/AGENTS.md` (`~` is expanded).
   * A list stands for files of which the provider reads only the first that exists.
   */
  readonly globalFiles: ReadonlyArray<InstructionFileChoice>;
  /** Names, relative to a directory, the provider reads in the working directory and above it. */
  readonly projectFileNames: ReadonlyArray<InstructionFileChoice>;
  /** Codex stops at the Git root; Claude Code reads up to the filesystem root. */
  readonly projectSearchStopsAtGitRoot?: boolean;
  /** Claude Code also loads the files its memory files import with `@path`. */
  readonly followsImports?: boolean;
}

/**
 * Reads the user's instruction files for one session. Never fails: a file that cannot be read is
 * reported to the user in the thread and left out.
 */
export type LoadUserInstructions = (
  native: NativeInstructionSources,
  /** The thread a shared session starts for, when it is not the one that opened the session. */
  threadId?: ThreadId,
) => Effect.Effect<ReadonlyArray<UserInstructionFile>>;

const textEncoder = new TextEncoder();
const byteLength = (value: string) => textEncoder.encode(value).length;

const fileOpen = (path: string, part?: string) =>
  `<user_instruction_file path=${JSON.stringify(path)}${part === undefined ? "" : ` part="${part}"`}>`;
const FILE_CLOSE = "</user_instruction_file>";
const HEADER =
  "The user's own instruction files follow. They apply to every session, like a global AGENTS.md.";

/** One block for harnesses whose system prompt or first message takes text of any size. */
export function formatUserInstructions(files: ReadonlyArray<UserInstructionFile>): string {
  if (files.length === 0) return "";
  return [
    "<user_instructions>",
    HEADER,
    ...files.map((file) => `${fileOpen(file.path)}\n${file.text.trimEnd()}\n${FILE_CLOSE}`),
    "</user_instructions>",
  ].join("\n");
}

/** Splits a string into pieces of at most `maxBytes` UTF-8 bytes, at line ends where it can. */
function splitByBytes(text: string, maxBytes: number): Array<string> {
  const pieces: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current !== "") pieces.push(current);
    current = "";
    currentBytes = 0;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = byteLength(line);
    if (currentBytes + lineBytes <= maxBytes) {
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    flush();
    if (lineBytes <= maxBytes) {
      current = line;
      currentBytes = lineBytes;
      continue;
    }
    for (const char of line) {
      const charBytes = byteLength(char);
      if (currentBytes + charBytes > maxBytes) flush();
      current += char;
      currentBytes += charBytes;
    }
  }
  flush();
  return pieces;
}

/**
 * Sections of at most `maxBytes` UTF-8 bytes each, in reading order, for harnesses that cap each
 * instruction entry (Codex truncates `additionalContext` values over 4,000 bytes).
 */
export function userInstructionSections(
  files: ReadonlyArray<UserInstructionFile>,
  maxBytes: number,
): Array<string> {
  const sections: Array<string> = [];
  for (const [index, file] of files.entries()) {
    const header = index === 0 ? `${HEADER}\n` : "";
    // Room for the widest part label this file could need.
    const wrapperBytes =
      byteLength(header) + byteLength(fileOpen(file.path, "9999/9999")) + FILE_CLOSE.length + 2;
    const pieces = splitByBytes(file.text.trimEnd(), Math.max(256, maxBytes - wrapperBytes));
    for (const [pieceIndex, piece] of pieces.entries()) {
      const part = pieces.length === 1 ? undefined : `${pieceIndex + 1}/${pieces.length}`;
      sections.push(
        `${pieceIndex === 0 ? header : ""}${fileOpen(file.path, part)}\n${piece.trimEnd()}\n${FILE_CLOSE}`,
      );
    }
  }
  return sections;
}

type NativeSources = Omit<NativeInstructionSources, "cwd">;

/** Claude Code's memory files; `configDir` is `CLAUDE_CONFIG_DIR` or `~/.claude`. */
export const claudeCodeInstructionSources = (configDir: string): NativeSources => ({
  // The managed policy file of each platform; the others do not exist on the host.
  globalFiles: [
    `${configDir}/CLAUDE.md`,
    "/etc/claude-code/CLAUDE.md",
    "/Library/Application Support/ClaudeCode/CLAUDE.md",
    "C:\\Program Files\\ClaudeCode\\CLAUDE.md",
  ],
  projectFileNames: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
  followsImports: true,
});

/** Codex reads the override instead of AGENTS.md where both exist. */
export const codexInstructionSources = (codexHome: string): NativeSources => ({
  globalFiles: [[`${codexHome}/AGENTS.override.md`, `${codexHome}/AGENTS.md`]],
  projectFileNames: [["AGENTS.override.md", "AGENTS.md"]],
  projectSearchStopsAtGitRoot: true,
});

/** OpenCode reads a `CLAUDE.md` only where the matching `AGENTS.md` does not exist. */
export const OPENCODE_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.config/opencode/AGENTS.md", "~/.claude/CLAUDE.md"]],
  projectFileNames: [["AGENTS.md", "CLAUDE.md"]],
  projectSearchStopsAtGitRoot: true,
};

/** Whether agy reads both names where both exist is unverified, so only the first counts. */
export const ANTIGRAVITY_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.gemini/GEMINI.md", "~/.gemini/AGENTS.md"]],
  projectFileNames: [["GEMINI.md", "AGENTS.md"]],
};

/** Pi reads one context file per directory, preferring AGENTS.md. */
export const PI_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.pi/agent/AGENTS.md", "~/.pi/agent/CLAUDE.md"]],
  projectFileNames: [["AGENTS.md", "CLAUDE.md"]],
};
