// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const WORKBUDDY_MEMORY_MAX_CHARS = 16_384;
const WORKBUDDY_CORE_FILES = ["IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md"] as const;

export function resolveConfiguredWorkBuddyHome(
  configuredHome: string | undefined,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string | undefined {
  const explicit =
    configuredHome?.trim() ||
    env.WORKBUDDY_HOME?.trim() ||
    env.CODEBUDDY_CONFIG_DIR?.trim() ||
    undefined;
  return explicit ? expandHomePath(explicit, homeDir) : undefined;
}

export function defaultWorkBuddyHome(homeDir: string): string {
  return NodePath.join(homeDir, ".workbuddy-ai");
}

export const resolveWorkBuddyHomeDir = Effect.fn("workbuddy.resolveWorkBuddyHomeDir")(function* (
  configuredHome?: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
) {
  const fs = yield* FileSystem.FileSystem;
  const homeDir = yield* HostProcess.HomeDirectory;
  const explicit = resolveConfiguredWorkBuddyHome(configuredHome, env, homeDir);
  if (explicit) {
    return explicit;
  }

  const workBuddyDefault = NodePath.join(homeDir, ".workbuddy-ai");
  if (yield* fs.exists(workBuddyDefault).pipe(Effect.orElseSucceed(() => false))) {
    return workBuddyDefault;
  }

  const codeBuddyDefault = NodePath.join(homeDir, ".codebuddy");
  if (yield* fs.exists(codeBuddyDefault).pipe(Effect.orElseSucceed(() => false))) {
    return codeBuddyDefault;
  }

  return workBuddyDefault;
});

function truncateBounded(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  const last = text.charCodeAt(maxChars - 1);
  const safeEnd = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return `${text.slice(0, safeEnd).trimEnd()}\n\n[truncated]`;
}

export const loadWorkBuddyMemoryPrompt = Effect.fn("workbuddy.loadWorkBuddyMemoryPrompt")(
  function* (configDir: string, maxChars: number = WORKBUDDY_MEMORY_MAX_CHARS) {
    const fs = yield* FileSystem.FileSystem;
    const sections: Array<string> = [];

    for (const fileName of WORKBUDDY_CORE_FILES) {
      const filePath = NodePath.join(configDir, fileName);
      const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const content = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
      const trimmed = content.trim();
      if (trimmed.length === 0) continue;
      sections.push(`### ${fileName}\n${trimmed}`);
    }

    const memoryDir = NodePath.join(configDir, "memory");
    const memoryDirExists = yield* fs.exists(memoryDir).pipe(Effect.orElseSucceed(() => false));
    if (memoryDirExists) {
      const entries = yield* fs.readDirectory(memoryDir).pipe(Effect.orElseSucceed(() => []));
      const mdFiles = entries
        .filter((entry) => entry.endsWith(".md"))
        .toSorted((left, right) => right.localeCompare(left));
      for (const fileName of mdFiles) {
        const filePath = NodePath.join(memoryDir, fileName);
        const content = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
        const trimmed = content.trim();
        if (trimmed.length === 0) continue;
        sections.push(`### memory/${fileName}\n${trimmed}`);
      }
    }

    if (sections.length === 0) {
      return undefined;
    }

    const header =
      "<workbuddy_memory>\nLoaded persistent persona and memory files from the configured WorkBuddy home directory.\n\n";
    const footer = "\n</workbuddy_memory>";
    const budget = Math.max(0, maxChars - header.length - footer.length);
    const body = truncateBounded(sections.join("\n\n"), budget);
    return `${header}${body}${footer}`;
  },
);
