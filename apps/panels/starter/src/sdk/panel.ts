import type { ConnPanelBridgeConfig, ConnPanelContext } from "./protocol";
import type { InferShape, InferShapeInput, JsonSchema, ObjectSchema, Schema } from "./schema";
import { ToolArgumentError } from "./schema";

type AnyShape = Record<string, Schema<unknown, unknown>>;

/** A value Conn can return to an agent unchanged: it reads tool results by value as JSON. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

/** What a handler can read about where it runs. Identical for UI and agent calls. */
export interface ToolCallEnv {
  readonly context: ConnPanelContext;
  readonly bridge: ConnPanelBridgeConfig | null;
  readonly source: "ui" | "agent";
}

export interface ToolDefinition<S extends AnyShape, R extends JsonValue | void> {
  readonly description: string;
  readonly input: ObjectSchema<S>;
  readonly handler: (args: InferShape<S>, env: ToolCallEnv) => R | Promise<R>;
}

/** Keeps a tool's handler argument type tied to its input schema. */
export function defineTool<S extends AnyShape, R extends JsonValue | void>(
  tool: ToolDefinition<S, R>,
): ToolDefinition<S, R> {
  return tool;
}

export type AnyTool = ToolDefinition<any, JsonValue | void>;

export interface PanelDefinition<Tools extends Record<string, AnyTool>> {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly needsProject?: boolean;
  readonly entry?: string;
  readonly devUrl?: string;
  readonly url?: string;
  readonly previewUrl?: string;
  readonly orbitProject?: string;
  readonly capabilities?: readonly string[];
  readonly tools: Tools;
}

export type ToolInput<T> =
  T extends ToolDefinition<infer S, JsonValue | void> ? InferShapeInput<S> : never;
/** `void` handlers resolve to `null`, the same value an agent receives. */
/**
 * What the UI and agents receive. A top-level `undefined` (or `void`) arrives as `null`, also
 * inside a union such as `Note | undefined`, because that is what `toJsonResult` returns.
 */
export type ToolResult<T> = T extends { handler: (...args: never[]) => infer R }
  ? Exclude<Awaited<R>, undefined | void> | (undefined extends Awaited<R> ? null : never)
  : never;

export interface ConnPanelManifestTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

/** The `conn-panel.json` shape Conn reads (`PanelAddonManifest` in panels/addons.rs). */
export type ConnPanelManifest = Omit<PanelDefinition<never>, "tools"> & {
  readonly tools: readonly ConnPanelManifestTool[];
};

export class UnknownToolError extends Error {
  override name = "UnknownToolError";
}

export class ToolResultError extends Error {
  override name = "ToolResultError";
}

export interface ConnPanel<Tools extends Record<string, AnyTool>> {
  readonly definition: PanelDefinition<Tools>;
  readonly manifest: ConnPanelManifest;
  /** Validates `args`, runs the handler, and returns its result as plain JSON. */
  run(tool: string, args: unknown, env: ToolCallEnv): Promise<JsonValue>;
}

export function definePanel<Tools extends Record<string, AnyTool>>(
  definition: PanelDefinition<Tools>,
): ConnPanel<Tools> {
  const manifest = buildManifest(definition);
  const problems = [...validateManifest(manifest), ...lintTools(manifest.tools)];
  if (problems.length > 0) {
    throw new Error(`Invalid Conn panel "${definition.id}": ${problems.join("; ")}`);
  }
  return {
    definition,
    manifest,
    async run(tool, args, env) {
      if (!Object.hasOwn(definition.tools, tool)) {
        const known = Object.keys(definition.tools).join(", ") || "none";
        throw new UnknownToolError(`Unknown tool "${tool}". Available tools: ${known}.`);
      }
      const spec = definition.tools[tool]!;
      // Conn sends `{}` when an agent omits arguments; `null` is a real (invalid) value.
      const parsed = spec.input.parse(args === undefined ? {} : args, tool);
      return toJsonResult(await spec.handler(parsed, env), tool);
    },
  };
}

/**
 * Copies a handler result into plain JSON, or throws naming the offending path. Both the UI and
 * agents get this copy, so they can never see different values.
 */
export function toJsonResult(value: unknown, tool: string): JsonValue {
  const seen = new Set<object>();
  const walk = (current: unknown, path: string): JsonValue => {
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      return current;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new ToolResultError(`${path} must be a finite number`);
      return current;
    }
    if (typeof current !== "object") {
      throw new ToolResultError(`${path} is a ${typeof current}, which JSON cannot carry`);
    }
    if (seen.has(current)) throw new ToolResultError(`${path} is a circular reference`);
    seen.add(current);
    try {
      if (Array.isArray(current)) {
        // `map` skips holes, which JSON would turn into `null`; check every index instead.
        const items: JsonValue[] = [];
        for (let index = 0; index < current.length; index++) {
          if (!Object.hasOwn(current, index) || current[index] === undefined) {
            throw new ToolResultError(`${path}[${index}] is undefined or an empty slot`);
          }
          items.push(walk(current[index], `${path}[${index}]`));
        }
        return items;
      }
      const proto = Object.getPrototypeOf(current);
      if (proto !== Object.prototype && proto !== null) {
        const kind = (current as object).constructor?.name ?? "object";
        throw new ToolResultError(`${path} is a ${kind}; return plain objects, arrays and values`);
      }
      const out: Record<string, JsonValue> = {};
      for (const [key, item] of Object.entries(current)) {
        if (item === undefined) continue;
        // Plain assignment of an own `__proto__` key would set the prototype instead.
        Object.defineProperty(out, key, {
          value: walk(item, `${path}.${key}`),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    } finally {
      seen.delete(current);
    }
  };
  return value === undefined ? null : walk(value, `${tool} result`);
}

function buildManifest<Tools extends Record<string, AnyTool>>(
  definition: PanelDefinition<Tools>,
): ConnPanelManifest {
  const { tools, ...rest } = definition;
  return {
    ...rest,
    tools: Object.entries(tools).map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: tool.input.json,
    })),
  };
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ORBIT_PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function parseUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.username || parsed.password ? null : parsed;
  } catch {
    return null;
  }
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function hasDomainSuffix(host: string, suffix: string): boolean {
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return false;
  const lower = host.replace(/\.+$/, "");
  return lower.length > suffix.length && lower.endsWith(suffix) && !lower.startsWith(".");
}

/** `is_valid_dev_url` in panels/addons.rs. */
function isValidDevUrl(raw: string): boolean {
  const url = parseUrl(raw);
  if (!url) return false;
  if (url.protocol === "http:") {
    return isLoopbackHost(url.hostname) || hasDomainSuffix(url.hostname, ".test");
  }
  if (url.protocol === "https:") {
    return hasDomainSuffix(url.hostname, ".test") || hasDomainSuffix(url.hostname, ".orbit");
  }
  return false;
}

/** `is_valid_panel_url` in panels/addons.rs. */
function isValidPanelUrl(raw: string): boolean {
  const url = parseUrl(raw);
  if (!url) return false;
  if (url.protocol === "https:") return url.hostname !== "";
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** The path checks of `validate_entry_path`, minus the on-disk ones. */
function entryProblem(entry: string): string | null {
  if (entry.includes("\0") || entry.includes("\\")) return "entry contains illegal characters";
  if (entry.startsWith("/")) return "entry must be relative";
  const segments = entry.split("/").filter((part) => part !== "" && part !== ".");
  if (segments.includes("..")) return "entry must stay inside the add-on folder";
  if (segments.length === 0) return "entry must reference a file";
  return null;
}

const optionalString = (value: unknown) => value === undefined || typeof value === "string";
// The six `Option<String>` fields of `PanelAddonManifest`: serde reads JSON `null` as `None`.
const OPTION_STRING_FIELDS = ["icon", "entry", "url", "previewUrl", "orbitProject", "devUrl"];
const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * Accepts and rejects what Conn's loader (`load_addon_dir` in panels/addons.rs) does, except
 * that Conn also needs the `entry` file on disk when no URL is set. Empty means valid.
 */
export function validateManifest(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["manifest must be a JSON object"];
  }
  const manifest = value as Record<string, unknown>;
  const problems: string[] = [];

  if (typeof manifest.id !== "string" || !ID_PATTERN.test(manifest.id)) {
    problems.push("id must match ^[a-z0-9][a-z0-9-]{0,47}$");
  }
  if (typeof manifest.name !== "string" || manifest.name.trim() === "") {
    problems.push("name must be a non-empty string");
  }
  for (const key of OPTION_STRING_FIELDS) {
    if (manifest[key] !== null && !optionalString(manifest[key])) {
      problems.push(`${key} must be a string or null`);
    }
  }
  if (manifest.needsProject !== undefined && typeof manifest.needsProject !== "boolean") {
    problems.push("needsProject must be a boolean");
  }
  const caps = manifest.capabilities;
  if (caps !== undefined && (!Array.isArray(caps) || caps.some((c) => typeof c !== "string"))) {
    problems.push("capabilities must be an array of strings");
  }

  const devUrl = trimmed(manifest.devUrl);
  const url = trimmed(manifest.url);
  const previewUrl = trimmed(manifest.previewUrl);
  const orbitProject = trimmed(manifest.orbitProject);
  const entry = trimmed(manifest.entry);
  if (devUrl && !isValidDevUrl(devUrl)) {
    problems.push("devUrl must be an http:// loopback, http(s)://*.test, or https://*.orbit URL");
  }
  if (url && !isValidPanelUrl(url)) {
    problems.push("url must be an https:// or loopback http:// URL");
  }
  if (previewUrl && !isValidPanelUrl(previewUrl)) {
    problems.push("previewUrl must be an https:// or loopback http:// URL");
  }
  if (orbitProject && !ORBIT_PROJECT_PATTERN.test(orbitProject)) {
    problems.push("orbitProject must be a lowercase slug");
  }
  if (!entry && !devUrl && !url && !previewUrl) {
    problems.push("declare at least one of entry, devUrl, or url");
  }
  const badEntry = entry ? entryProblem(entry) : null;
  if (badEntry) problems.push(badEntry);

  if (manifest.tools !== undefined) {
    if (!Array.isArray(manifest.tools)) {
      problems.push("tools must be an array");
    } else {
      for (const [index, raw] of manifest.tools.entries()) {
        const tool = raw as Record<string, unknown> | null;
        if (tool === null || typeof tool !== "object" || Array.isArray(tool)) {
          problems.push(`tools[${index}] must be an object`);
        } else if (typeof tool.name !== "string") {
          problems.push(`tools[${index}].name must be a string`);
        } else if (!optionalString(tool.description)) {
          problems.push(`tools[${index}].description must be a string`);
        }
      }
    }
  }
  return problems;
}

/** Rules beyond Conn's loader that keep tools usable by agents. `definePanel` enforces them. */
export function lintTools(tools: readonly ConnPanelManifestTool[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      problems.push(`${tool.name}: name must match ^[a-zA-Z0-9_-]{1,64}$`);
    } else if (seen.has(tool.name)) {
      problems.push(`${tool.name}: duplicate tool name`);
    }
    seen.add(tool.name);
    if (tool.description.trim() === "") problems.push(`${tool.name}: description is empty`);
    if (tool.inputSchema.type !== "object") {
      problems.push(`${tool.name}: inputSchema must have type "object"`);
    }
  }
  return problems;
}

export { ToolArgumentError };
