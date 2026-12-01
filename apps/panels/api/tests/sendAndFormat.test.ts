import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { handleToolCall, installSendShortcut, sendActiveDraft } from "../src/bridge";
import { formatRequestBody, prettyJson } from "../src/lib/jsonFormat";
import { formatResponseBody } from "../src/lib/responseView";
import { createDraft, DEFAULT_OWNER_KEY, useApiPanelStore } from "../src/store/apiStore";
import type { ApiRequestPayload, ApiResponsePayload } from "../src/types";

const originalFetch = globalThis.fetch;
const LOSSY = '{"z":9007199254740993,"b":-9007199254740993,"10":1e400,"a":[1.50,"\\u00e9"],"1":{}}';

function reset() {
  const initial = createDraft();
  useApiPanelStore.setState({
    activeOwnerKey: DEFAULT_OWNER_KEY,
    context: { ownerKey: DEFAULT_OWNER_KEY },
    bridge: { url: "http://127.0.0.1:49999", token: "t" },
    byOwner: { [DEFAULT_OWNER_KEY]: { tabs: [initial], activeTabId: initial.id } },
    results: {},
  });
}

/** Mocks the bridge; each send waits for `release()` so in-flight state can be observed. */
function mockBridge() {
  const sent: ApiRequestPayload[] = [];
  const pending: Array<() => void> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as ApiRequestPayload);
    await new Promise<void>((resolve) => pending.push(resolve));
    const response: ApiResponsePayload = {
      error: null,
      status: 200,
      statusText: "OK",
      url: "https://app.test/",
      headers: [],
      body: "",
      bodyEncoding: "text",
      size: 0,
      truncated: false,
      durationMs: 1,
    };
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { sent, release: () => pending.splice(0).forEach((resolve) => resolve()) };
}

function keydown(target: EventTarget, init: Record<string, unknown>) {
  const event = new Event("keydown", { cancelable: true });
  Object.assign(event, {
    key: "Enter",
    metaKey: false,
    ctrlKey: false,
    repeat: false,
    isComposing: false,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("send shortcut", () => {
  beforeEach(reset);
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("⌘↵ right after send:false sends that draft once and the focused Delete row never acts", async () => {
    const bridge = mockBridge();
    await handleToolCall("api_request", { url: "https://app.test/api/users", send: false });
    expect(bridge.sent).toHaveLength(0);

    const panel = new EventTarget();
    const dispose = installSendShortcut(panel, sendActiveDraft);
    let deleted = 0;
    // A focused menu row would act on Enter after the captured shortcut.
    panel.addEventListener("keydown", () => {
      deleted += 1;
    });

    const first = keydown(panel, { metaKey: true });
    keydown(panel, { metaKey: true, repeat: true }); // held key
    keydown(panel, { ctrlKey: true }); // second press while in flight
    expect(first.defaultPrevented).toBe(true);
    expect(deleted).toBe(0);
    expect(bridge.sent.map((payload) => payload.url)).toEqual(["https://app.test/api/users"]);

    bridge.release();
    await Bun.sleep(0);
    const state = useApiPanelStore.getState();
    const bucket = state.byOwner[DEFAULT_OWNER_KEY]!;
    expect(bucket.tabs).toHaveLength(1);
    expect(state.results[bucket.activeTabId!]?.sending).toBe(false);

    dispose();
    keydown(panel, { metaKey: true });
    expect(bridge.sent).toHaveLength(1);
    expect(deleted).toBe(1);
  });

  test("plain Enter passes through and an empty URL sends nothing", () => {
    const bridge = mockBridge();
    const panel = new EventTarget();
    const dispose = installSendShortcut(panel, sendActiveDraft);
    expect(keydown(panel, {}).defaultPrevented).toBe(false);
    expect(keydown(panel, { metaKey: true }).defaultPrevented).toBe(true);
    expect(bridge.sent).toHaveLength(0);
    dispose();
  });
});

describe("lossless JSON formatting", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("keeps big integers, 1e400, literals and key order exactly", () => {
    expect(prettyJson(LOSSY)).toBe(
      [
        "{",
        '  "z": 9007199254740993,',
        '  "b": -9007199254740993,',
        '  "10": 1e400,',
        '  "a": [',
        "    1.50,",
        '    "\\u00e9"',
        "  ],",
        '  "1": {}',
        "}",
      ].join("\n"),
    );
  });

  test("an 8 MiB string field formats exactly in the response pane and Format JSON", () => {
    const blob = `${"a".repeat(8 * 1024 * 1024)}\\u00e9\\"`;
    const text = `{"id":9007199254740993,"blob":"${blob}","n":1e400}`;
    const expected = `{\n  "id": 9007199254740993,\n  "blob": "${blob}",\n  "n": 1e400\n}`;
    expect(formatRequestBody(text)).toBe(expected);
    expect(
      formatResponseBody({
        error: null,
        status: 200,
        statusText: "OK",
        url: "https://app.test/",
        headers: [{ name: "Content-Type", value: "application/json" }],
        body: text,
        bodyEncoding: "text",
        size: text.length,
        truncated: false,
        durationMs: 1,
      }),
    ).toBe(expected);
    const unterminated = text.slice(0, -12);
    expect(formatRequestBody(unterminated)).toBe(unterminated);
  });

  test("many short strings and dense escapes format exactly", () => {
    const records = Array.from(
      { length: 40000 },
      (_, i) => `{"id":${i + 1},"name":"user-${i + 1}","active":true}`,
    );
    const list = `[${records.join(",")}]`;
    expect(prettyJson(list)).toBe(JSON.stringify(JSON.parse(list), null, 2));
    const s = "\\n".repeat(200000);
    const t = '\\t\\u0041\\"'.repeat(50000);
    expect(prettyJson(`{"s":"${s}","t":"${t}"}`)).toBe(`{\n  "s": "${s}",\n  "t": "${t}"\n}`);
  });

  test("deeply nested or high-expansion JSON falls back to the original text", () => {
    const deep = `${"[".repeat(8000)}0${"]".repeat(8000)}`;
    expect(prettyJson(deep)).toBeNull();
    expect(formatRequestBody(deep)).toBe(deep);
    expect(
      formatResponseBody({
        error: null,
        status: 200,
        statusText: "OK",
        url: "https://app.test/",
        headers: [{ name: "Content-Type", value: "application/json" }],
        body: deep,
        bodyEncoding: "text",
        size: deep.length,
        truncated: false,
        durationMs: 1,
      }),
    ).toBe(deep);

    // Within MAX_DEPTH (256), but indentation would expand ~250x past the output budget.
    const wideAtDepth = `${"[".repeat(250)}${Array.from({ length: 3000 }, () => "0").join(",")}${"]".repeat(250)}`;
    expect(prettyJson(wideAtDepth)).toBeNull();
    expect(formatRequestBody(wideAtDepth)).toBe(wideAtDepth);
  });

  test("text that is not strict JSON stays exactly as typed", () => {
    for (const text of ['{"a":1,}', "{'a':1}", '{"a":01}', '{"a":1} x', "", "NaN"]) {
      expect(prettyJson(text)).toBeNull();
      expect(formatRequestBody(text)).toBe(text);
    }
  });

  test("Format JSON changes only whitespace in the outgoing body", async () => {
    reset();
    const bridge = mockBridge();
    await handleToolCall("api_request", {
      method: "POST",
      url: "https://app.test/api/items",
      body: LOSSY,
      bodyMode: "json",
      send: false,
    });
    const state = useApiPanelStore.getState();
    const id = state.byOwner[DEFAULT_OWNER_KEY]!.activeTabId!;
    const draft = state.byOwner[DEFAULT_OWNER_KEY]!.tabs.find((tab) => tab.id === id)!;
    state.updateTab(DEFAULT_OWNER_KEY, id, { body: formatRequestBody(draft.body) });

    const sending = sendActiveDraft();
    bridge.release();
    await Bun.sleep(0);
    bridge.release();
    await sending;
    const body = bridge.sent[0]!.body!;
    expect(body).toContain("9007199254740993");
    expect(body).toContain("-9007199254740993");
    expect(body).toContain("1e400");
    expect(body.replace(/\s/g, "")).toBe(LOSSY.replace(/\s/g, ""));
  });

  test("the response pane shows the received values and order", () => {
    const text = formatResponseBody({
      error: null,
      status: 200,
      statusText: "OK",
      url: "https://app.test/",
      headers: [{ name: "Content-Type", value: "application/json" }],
      body: LOSSY,
      bodyEncoding: "text",
      size: LOSSY.length,
      truncated: false,
      durationMs: 1,
    });
    expect(text).toBe(prettyJson(LOSSY)!);
    expect(
      formatResponseBody({
        error: null,
        status: 200,
        statusText: "OK",
        url: "",
        headers: [],
        body: '{"a":1,}',
        bodyEncoding: "text",
        size: 8,
        truncated: false,
        durationMs: 1,
      }),
    ).toBe('{"a":1,}');
  });
});
