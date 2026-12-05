import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MAX_COMPONENTS,
  A2UI_MAX_SURFACE_BYTES,
  a2uiMessageSurfaceId,
  isA2uiRecord,
  type A2uiAgentMessage,
  type A2uiComponent,
  type A2uiDataModel,
  type A2uiError,
  type A2uiJson,
  type A2uiSurfaceState,
} from "./protocol.ts";

/** RFC 6901 tokens. `""` and `"/"` both name the root. */
export function parseJsonPointer(pointer: string): ReadonlyArray<string> | undefined {
  if (pointer === "" || pointer === "/") return [];
  if (!pointer.startsWith("/")) return undefined;
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export function joinJsonPointer(base: string, tokens: ReadonlyArray<string | number>): string {
  const prefix = base === "/" ? "" : base;
  return (
    prefix +
    tokens.map((token) => `/${String(token).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")
  );
}

export function getAtPointer(root: unknown, tokens: ReadonlyArray<string>): unknown {
  let current: unknown = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      current = current[Number(token)];
    } else if (isA2uiRecord(current)) {
      current = Object.hasOwn(current, token) ? current[token] : undefined;
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Upsert semantics from the spec: missing containers are created, and `null` (or `undefined`)
 * removes the key. Returns a new root and leaves the input untouched.
 */
export function setAtPointer(
  root: A2uiDataModel,
  tokens: ReadonlyArray<string>,
  value: A2uiJson | undefined,
): A2uiDataModel {
  if (tokens.length === 0) {
    return isA2uiRecord(value) ? (value as A2uiDataModel) : {};
  }
  const write = (container: unknown, index: number): A2uiJson | undefined => {
    const token = tokens[index]!;
    const last = index === tokens.length - 1;
    const indexToken = /^(0|[1-9][0-9]*|-)$/.test(token);
    // A missing container addressed by an index becomes an array, as list templates expect.
    if (indexToken && (Array.isArray(container) || container === undefined || container === null)) {
      const copy = [...((container ?? []) as A2uiJson[])];
      const position = token === "-" ? copy.length : Number(token);
      if (last) {
        if (value === null || value === undefined) {
          if (position < copy.length) copy.splice(position, 1);
        } else {
          copy[position] = value;
          for (let i = 0; i < copy.length; i++) copy[i] ??= null;
        }
        return copy;
      }
      copy[position] = write(copy[position], index + 1) ?? null;
      return copy;
    }
    const record: Record<string, A2uiJson> = isA2uiRecord(container)
      ? { ...(container as Record<string, A2uiJson>) }
      : {};
    if (last) {
      if (value === null || value === undefined) delete record[token];
      else record[token] = value;
      return record;
    }
    const next = write(record[token], index + 1);
    if (next === undefined) delete record[token];
    else record[token] = next;
    return record;
  };
  const updated = write(root, 0);
  return isA2uiRecord(updated) ? (updated as A2uiDataModel) : {};
}

export function a2uiJsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;
}

export interface A2uiApplyResult {
  /** Every surface the messages touched, `null` where they deleted it. */
  readonly surfaces: ReadonlyMap<string, A2uiSurfaceState | null>;
  /** Surfaces created by these messages, in order. */
  readonly created: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<A2uiError>;
}

/**
 * Applies validated messages in arrival order over the existing surfaces. Messages for one call
 * are all-or-nothing: any error leaves `surfaces` reflecting only what applied before it, and the
 * caller discards the result.
 */
export function applyA2uiMessages(
  existing: (surfaceId: string) => A2uiSurfaceState | null | undefined,
  messages: ReadonlyArray<A2uiAgentMessage>,
): A2uiApplyResult {
  const surfaces = new Map<string, A2uiSurfaceState | null>();
  const created: string[] = [];
  const errors: A2uiError[] = [];
  const current = (surfaceId: string) =>
    surfaces.has(surfaceId) ? surfaces.get(surfaceId)! : (existing(surfaceId) ?? null);
  const fail = (index: number, key: string, surfaceId: string, message: string) =>
    errors.push({
      code: "INTEGRITY_ERROR",
      surfaceId,
      path: `/${index}/${key}/surfaceId`,
      message,
    });

  messages.forEach((message, index) => {
    if (errors.length > 0) return;
    const surfaceId = a2uiMessageSurfaceId(message);
    const surface = current(surfaceId);
    if ("createSurface" in message) {
      if (surface !== null) {
        fail(
          index,
          "createSurface",
          surfaceId,
          `Surface "${surfaceId}" already exists. Send updateComponents or updateDataModel to change it, or deleteSurface first.`,
        );
        return;
      }
      const create = message.createSurface;
      const dataModel = create.dataModel ?? {};
      surfaces.set(surfaceId, {
        surfaceId,
        catalogId: create.catalogId ?? A2UI_BASIC_CATALOG_ID,
        sendDataModel: create.sendDataModel === true,
        dataModel,
        components: indexComponents({}, create.components ?? []),
      });
      created.push(surfaceId);
      return;
    }
    if (surface === null) {
      const key = Object.keys(message).find((candidate) => candidate !== "version")!;
      fail(
        index,
        key,
        surfaceId,
        `Surface "${surfaceId}" does not exist. Send createSurface first.`,
      );
      return;
    }
    if ("updateComponents" in message) {
      surfaces.set(surfaceId, {
        ...surface,
        components: indexComponents(surface.components, message.updateComponents.components),
      });
    } else if ("updateDataModel" in message) {
      const tokens = parseJsonPointer(message.updateDataModel.path ?? "/") ?? [];
      surfaces.set(surfaceId, {
        ...surface,
        dataModel: setAtPointer(surface.dataModel, tokens, message.updateDataModel.value),
      });
    } else {
      surfaces.set(surfaceId, null);
    }
  });

  if (errors.length === 0) {
    for (const [surfaceId, surface] of surfaces) {
      if (surface === null) continue;
      const count = Object.keys(surface.components).length;
      if (count > A2UI_MAX_COMPONENTS) {
        errors.push({
          code: "VALIDATION_FAILED",
          surfaceId,
          path: "",
          message: `Surface "${surfaceId}" has ${count} components; the limit is ${A2UI_MAX_COMPONENTS}.`,
        });
      } else if (a2uiJsonBytes(surface) > A2UI_MAX_SURFACE_BYTES) {
        errors.push({
          code: "VALIDATION_FAILED",
          surfaceId,
          path: "",
          message: `Surface "${surfaceId}" is larger than ${A2UI_MAX_SURFACE_BYTES / 1024} KiB of components and data.`,
        });
      }
    }
  }
  return { surfaces, created, errors };
}

function indexComponents(
  base: Readonly<Record<string, A2uiComponent>>,
  components: ReadonlyArray<A2uiComponent>,
): Readonly<Record<string, A2uiComponent>> {
  const next: Record<string, A2uiComponent> = { ...base };
  // An update replaces a component definition in full.
  for (const component of components) next[component.id] = component;
  return next;
}
