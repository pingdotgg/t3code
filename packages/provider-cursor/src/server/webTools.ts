import type { ToolCall } from "@cursor/sdk";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts/orchestrationV2";
import { truncate } from "@t3tools/shared/String";

/** A web search or fetch Cursor ran on its servers, shaped like the SDK's own tool calls. */
export interface CursorWebToolCall {
  readonly type: "webSearch" | "webFetch";
  /** `query` is the search term, or the URL of a fetch. */
  readonly args: { readonly query: string };
  readonly result?:
    | {
        readonly status: "success";
        readonly value: { readonly results: ReadonlyArray<OrchestrationV2WebSearchResult> };
      }
    | { readonly status: "error"; readonly error: { readonly message: string } };
}

export type CursorToolCall = ToolCall | CursorWebToolCall;

/** The SDK's tool call update, carrying a web tool call. */
export interface CursorWebToolUpdate {
  readonly type: "tool-call-started" | "tool-call-completed";
  readonly callId: string;
  readonly modelCallId: string;
  readonly toolCall: CursorWebToolCall;
}

/** The same update from inside a subagent. */
export interface CursorWebTaskUpdate {
  readonly type: "tool-call-delta";
  readonly callId: string;
  readonly modelCallId: string;
  readonly taskUpdate: CursorWebToolUpdate;
}

// Results stay on the timeline wire and clients show a snippet whole, so keep a short preview.
const PREVIEW_MAX_CHARS = 500;
const TITLE_MAX_CHARS = 200;
const MAX_RESULTS = 10;
// Cursor opens many fetched pages with the address of their preview image.
const PAGE_IMAGE_LINE = /^Page image: \S+\s*/;

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function link(title: unknown, url: string): OrchestrationV2WebSearchResult {
  const label = truncate(text(title).replace(/\s+/g, " "), TITLE_MAX_CHARS);
  return label === "" ? { url } : { title: label, url };
}

function page(url: string, content: unknown): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const snippet = truncate(text(content), PREVIEW_MAX_CHARS);
  if (url === "" && snippet === "") return [];
  return [{ ...(url === "" ? {} : { url }), ...(snippet === "" ? {} : { snippet }) }];
}

// Cursor lists most hits inside one reference that has no URL of its own:
// "Links:\n1. [Title](https://example.com)\n2. ...". A title can span lines.
function listedLinks(chunk: string) {
  const links: Array<OrchestrationV2WebSearchResult> = [];
  if (!chunk.startsWith("Links:")) return links;
  let end = "Links:".length;
  for (let index = 1; index <= MAX_RESULTS; index++) {
    const entry = `\n${index}. [`;
    if (!chunk.startsWith(entry, end)) break;
    const start = end + entry.length;
    const target = chunk.indexOf("](http", start);
    if (target === -1) break;
    const lineEnd = chunk.indexOf("\n", target);
    end = lineEnd === -1 ? chunk.length : lineEnd;
    const url = chunk.slice(target + 2, end).trimEnd();
    if (!url.endsWith(")")) break;
    links.push(link(chunk.slice(start, target), url.slice(0, -1)));
  }
  return links;
}

function searchResults(references: unknown): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const links = new Map<string, OrchestrationV2WebSearchResult>();
  let unlisted: ReadonlyArray<OrchestrationV2WebSearchResult> = [];
  for (const reference of Array.isArray(references) ? references : []) {
    const { title, url, chunk } = fields(reference);
    const href = text(url);
    // A reference with a URL repeats a listed hit; its chunk only names a local file.
    const found = href === "" ? listedLinks(text(chunk)) : [link(title, href)];
    for (const result of found) {
      if (result.url !== undefined && !links.has(result.url)) links.set(result.url, result);
    }
    if (found.length === 0 && unlisted.length === 0) unlisted = page("", chunk);
  }
  return links.size === 0 ? unlisted : [...links.values()].slice(0, MAX_RESULTS);
}

export const isCursorWebTool = (name: string) =>
  name === "webSearchToolCall" || name === "webFetchToolCall";

/**
 * Reads a web tool call in its protobuf JSON form, as live updates and a subagent's saved steps
 * carry it. Keeps only what the timeline shows; fetched pages can be large.
 */
export function cursorWebToolCall(name: string, raw: unknown): CursorWebToolCall {
  const call = fields(raw);
  const args = fields(call.args);
  const result = fields(call.result);
  const success = result.success === undefined ? undefined : fields(result.success);
  const failure = fields(result.error ?? result.rejected);
  const type = name === "webSearchToolCall" ? "webSearch" : "webFetch";
  // Cursor can refuse a fetch without echoing its arguments.
  const query =
    type === "webSearch"
      ? text(args.searchTerm)
      : text(args.url) || text(success?.url) || text(failure.url);
  const outcome: Pick<CursorWebToolCall, "result"> =
    success !== undefined
      ? {
          result: {
            status: "success",
            value: {
              results:
                type === "webSearch"
                  ? searchResults(success.references)
                  : page(query, text(success.markdown).replace(PAGE_IMAGE_LINE, "")),
            },
          },
        }
      : Object.keys(result).length > 0
        ? {
            result: {
              status: "error",
              error: {
                message: truncate(text(failure.error) || text(failure.reason), PREVIEW_MAX_CHARS),
              },
            },
          }
        : {};
  return { type, args: { query }, ...outcome };
}

/** The fields of the `web_search` turn item that shows a web tool call. */
export function cursorWebSearchItem(
  call: CursorWebToolCall,
): Pick<Extract<OrchestrationV2TurnItem, { type: "web_search" }>, "type" | "patterns" | "results"> {
  const { query } = call.args;
  const results =
    call.result?.status === "success"
      ? call.result.value.results
      : call.result?.status === "error" && call.result.error.message !== ""
        ? page(call.type === "webFetch" ? query : "", call.result.error.message)
        : [];
  return {
    type: "web_search",
    ...(query === "" ? {} : { patterns: [query] }),
    ...(results.length === 0 ? {} : { results }),
  };
}

interface RawToolCall {
  readonly tool?: { readonly case?: string; readonly value?: { toJson(): unknown } };
}

// The SDK drops web tool calls when it converts updates. The @cursor/sdk patch offers each call
// it would drop to this hook and sends on what the hook returns, in order and to the same run.
const DROPPED_TOOL_CALL_HOOK = Symbol.for("@cursor/sdk.droppedToolCall");

function convertDroppedToolCall(type: string, raw: RawToolCall | undefined) {
  const tool = raw?.tool;
  // Partial updates arrive before the call has arguments.
  if (type === "partial-tool-call" || tool?.case === undefined || !isCursorWebTool(tool.case)) {
    return null;
  }
  try {
    return cursorWebToolCall(tool.case, tool.value?.toJson());
  } catch {
    return null;
  }
}

export function forwardCursorWebTools() {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[DROPPED_TOOL_CALL_HOOK] ??= convertDroppedToolCall;
}
