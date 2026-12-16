// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build configs run without an Effect runtime.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build configs run without an Effect runtime.
import * as NodePath from "node:path";

/**
 * The build-time extension slot (docs/internals/18_extension-slot.md). `TRUCODE_EXTENSION_DIR`
 * names a directory whose root holds the extension's `contracts`, `server` and `web` modules; the
 * bundlers resolve `@t3tools/extension/*` to them. Unset, the workspace's no-op default resolves.
 */
export const EXTENSION_DIR_ENV = "TRUCODE_EXTENSION_DIR";

const ENTRIES = ["contracts", "server", "web"] as const;
type Entry = (typeof ENTRIES)[number];
const EXTENSIONS = [".ts", ".tsx"];

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
/** The host module extension web code imports UI blocks from. */
export const WEB_UI_SPECIFIER = "@t3tools/extension-host/web-ui";
const WEB_UI_MODULE = NodePath.join(REPO_ROOT, "apps/web/src/extensions/hostUi.ts");

export interface ExtensionSlot {
  readonly dir: string;
  readonly entries: Readonly<Record<Entry, string>>;
}

/** The extension the environment names, or null. Throws when the directory is incomplete. */
export function resolveExtensionSlot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ExtensionSlot | null {
  const configured = env[EXTENSION_DIR_ENV]?.trim();
  if (!configured) return null;
  const dir = NodePath.resolve(configured);
  const entries = {} as Record<Entry, string>;
  for (const entry of ENTRIES) {
    const file = EXTENSIONS.map((extension) => NodePath.join(dir, `${entry}${extension}`)).find(
      (candidate) => NodeFS.existsSync(candidate),
    );
    if (file === undefined) {
      throw new Error(`${EXTENSION_DIR_ENV}=${configured} has no ${entry}.ts or ${entry}.tsx.`);
    }
    entries[entry] = file;
  }
  return { dir, entries };
}

const isInside = (dir: string, file: string) => {
  const relative = NodePath.relative(dir, file);
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

const isBare = (source: string) =>
  !source.startsWith(".") &&
  !source.startsWith("/") &&
  !source.startsWith("\0") &&
  !/^[A-Za-z]:/u.test(source);

interface ResolveContext {
  resolve(
    source: string,
    importer?: string,
    options?: { skipSelf?: boolean },
  ): Promise<{ id: string } | null>;
}

/**
 * A Vite and Rolldown plugin. It points `@t3tools/extension/*` at the extension, and resolves the
 * extension's own bare imports as if `hostImporter` made them, so the extension shares the host's
 * single copy of `effect`, `react` and the workspace packages instead of loading its own.
 */
export function extensionSlotPlugin(options: {
  readonly hostImporter: string;
  readonly slot?: ExtensionSlot | null;
}) {
  const slot = options.slot === undefined ? resolveExtensionSlot() : options.slot;
  return {
    name: "t3code:extension-slot",
    enforce: "pre" as const,
    async resolveId(this: ResolveContext, source: string, importer: string | undefined) {
      if (source === WEB_UI_SPECIFIER) return WEB_UI_MODULE;
      if (slot === null) return null;
      const entry = /^@t3tools\/extension\/(contracts|server|web)$/u.exec(source)?.[1] as
        | Entry
        | undefined;
      if (entry !== undefined) return slot.entries[entry];
      if (importer === undefined || !isBare(source) || !isInside(slot.dir, importer)) return null;
      return this.resolve(source, options.hostImporter, { skipSelf: true });
    },
    transform(code: string, id: string) {
      // Tailwind scans the app's own sources; the extension's class names need its directory too.
      if (slot === null || !/[\\/]apps[\\/]web[\\/]src[\\/]index\.css$/u.test(id)) return null;
      return {
        code: code.replace(
          '@import "tailwindcss";',
          `@import "tailwindcss";\n@source ${JSON.stringify(slot.dir)};`,
        ),
        map: null,
      };
    },
  };
}
