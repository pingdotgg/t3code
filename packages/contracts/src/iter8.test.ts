import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { DesktopPreviewReviewPinsInputSchema } from "./ipc.ts";
import {
  Iter8CreateNoteInput,
  Iter8DeleteNoteInput,
  Iter8ReviewSnapshot,
  Iter8SendRoundInput,
  Iter8UpdateNoteInput,
  ITER8_OPEN_CARD_KEY_PREFIX,
  iter8OpenCardKey,
  parseIter8OpenCardKey,
} from "./iter8.ts";

const box = { x: 0, y: 32, width: 120, height: 48 };
const anchor = { selector: ["main", "button"], role: "button", name: "Save", text: "Save", box };
const url = "http://pg1.localhost:4173/review:a?previous=http://pg2.localhost:4174";
const create = {
  pageId: "pg1",
  intent: "fix",
  body: "Align the button",
  url,
  viewport: { width: 1200, height: 700, devicePixelRatio: 2 },
  theme: "dark",
};
const decodeDelete = Schema.decodeSync(Iter8DeleteNoteInput);
const decodeUpdateUnknown = Schema.decodeUnknownSync(Iter8UpdateNoteInput);
const decodePins = Schema.decodeSync(DesktopPreviewReviewPinsInputSchema);
const send = { pageId: "pg1", idempotencyKey: "send-key" };
const note = {
  id: "N1",
  pageId: "pg1",
  roundId: null,
  author: { kind: "user" },
  intent: "fix",
  body: "Align the button",
  selector: ["main", "button"],
  anchorLabel: "Save",
  path: "/review:a",
  status: "draft",
  reply: null,
  createdAt: "2026-11-20T10:00:00.000Z",
};
const page = {
  id: "pg1",
  origin: "http://pg1.localhost:4173",
  projectRoot: "/work/app",
  ownerId: null,
  rounds: [],
  notes: [note],
};
const snapshot = { available: true, sessions: [], pages: [page] };

const decodeSnapshot = Schema.decodeUnknownSync(Iter8ReviewSnapshot);
const decodeCreate = Schema.decodeUnknownSync(Iter8CreateNoteInput);
const decodeSend = Schema.decodeUnknownSync(Iter8SendRoundInput);

it("preserves a legacy snapshot through decoding", () => {
  expect(decodeSnapshot(snapshot)).toStrictEqual(snapshot);
});

it("preserves a session with and without its instance id through decoding", () => {
  const session = {
    ownerId: "owner-1",
    agent: "agent",
    label: "Checkout",
    cwd: "/work/app",
    state: "live",
    pageIds: ["pg1"],
  };
  for (const sessions of [[session], [{ ...session, instanceId: "instance-a" }]]) {
    expect(decodeSnapshot({ ...snapshot, sessions })).toStrictEqual({ ...snapshot, sessions });
  }
});

it("preserves instance readiness, page generation and anchor identity through decoding", () => {
  const updated = {
    ...snapshot,
    instances: [{ id: "instance-a", label: ".iter8-dev", canRead: true, canWrite: false }],
    pages: [
      {
        ...page,
        instanceId: "instance-a",
        generation: 0,
        served: false,
        notes: [
          {
            ...note,
            targetKind: "element",
            anchor: { role: "button", name: "Save", text: "Save", box },
          },
        ],
      },
    ],
  };
  expect(decodeSnapshot(updated)).toStrictEqual(updated);
});

it("preserves a legacy element create input", () => {
  const input = { ...create, anchor };
  expect(decodeCreate(input)).toStrictEqual(input);
});

it("preserves a region create input and its instance and caller key", () => {
  const input = { ...create, region: box, instanceId: "instance-a", idempotencyKey: "note-key" };
  expect(decodeCreate(input)).toStrictEqual(input);
});

it.each([
  {},
  { anchor, region: box },
  { anchor: null },
  { anchor: { ...anchor, selector: [] } },
  { region: { x: 0, y: 0, width: 120 } },
  { region: null },
])("rejects a missing, duplicate or malformed create target %j", (target) => {
  expect(() => decodeCreate({ ...create, ...target })).toThrow();
});

it.each(["", "a".repeat(7), "a".repeat(101), 12345678])(
  "rejects an invalid create key %j",
  (idempotencyKey) => {
    expect(() => decodeCreate({ ...create, anchor, idempotencyKey })).toThrow();
  },
);

it("preserves a legacy send input", () => {
  expect(decodeSend(send)).toStrictEqual(send);
});

it.each([0, 1, Number.MAX_SAFE_INTEGER])("preserves send fields at generation %s", (generation) => {
  const input = {
    ...send,
    instanceId: "instance-a",
    generation,
    idempotencyKey: "a".repeat(100),
    noteIds: ["N2", "N1"],
    attachOwnerId: "owner-a",
  };
  expect(decodeSend(input)).toStrictEqual(input);
});

it("preserves a send with one draft id", () => {
  const input = { ...send, noteIds: ["N1"] };
  expect(decodeSend(input)).toStrictEqual(input);
});

it.each([
  { generation: -1 },
  { generation: 0.5 },
  { generation: Number.MAX_SAFE_INTEGER + 1 },
  { generation: "0" },
  { noteIds: [] },
  { noteIds: ["N1", 2] },
  { idempotencyKey: "" },
  { idempotencyKey: "a".repeat(7) },
  { idempotencyKey: "a".repeat(101) },
  { idempotencyKey: 12345678 },
  { instanceId: null },
  { attachOwnerId: 1 },
])("rejects malformed send fields %j", (fields) => {
  expect(() => decodeSend({ ...send, ...fields })).toThrow();
});

it("preserves the optional instance on note edits and deletions", () => {
  const deletion = { pageId: "pg1", noteId: "N1" };
  const update = { ...deletion, intent: "keep", body: "" };
  for (const fields of [{}, { instanceId: "instance-a" }]) {
    expect(decodeDelete({ ...deletion, ...fields })).toStrictEqual({
      ...deletion,
      ...fields,
    });
    expect(decodeUpdateUnknown({ ...update, ...fields })).toStrictEqual({
      ...update,
      ...fields,
    });
  }
});

it("preserves pins with and without anchor identity", () => {
  const pin = { label: "N1", selector: ["button"], resolved: false };
  const input = {
    tabId: "tab-1",
    pins: {
      pins: [pin, { ...pin, anchor: { role: "button", name: "Save", text: "Save" } }],
      focusLabel: null,
    },
  };
  expect(decodePins(input)).toStrictEqual(input);
});

it("round-trips an open-card key with colons in the URL", () => {
  const key = iter8OpenCardKey("tool-1", url);
  expect(key.startsWith(ITER8_OPEN_CARD_KEY_PREFIX)).toBe(true);
  expect(key).toBe(
    "open:tool-1:http://pg1.localhost:4173/review:a?previous=http://pg2.localhost:4174",
  );
  expect(parseIter8OpenCardKey(key)).toStrictEqual({ turnItemId: "tool-1", url });
});

it("round-trips a colon-joined provider item id and an https URL with path, query and fragment", () => {
  const turnItemId = "turn-item:provider:claudeAgent:native-item:toolu_1";
  const httpsUrl = "https://example.com/a/b:c?x=1&y=http://z:80#frag:1";
  const key = iter8OpenCardKey(turnItemId, httpsUrl);
  expect(key).toBe(
    "open:turn-item%3Aprovider%3AclaudeAgent%3Anative-item%3Atoolu_1:https://example.com/a/b:c?x=1&y=http://z:80#frag:1",
  );
  expect(parseIter8OpenCardKey(key)).toStrictEqual({ turnItemId, url: httpsUrl });
});

it("round-trips a turn item id containing percent signs and punctuation", () => {
  const turnItemId = "100%:a b/c?d#e%3A";
  expect(parseIter8OpenCardKey(iter8OpenCardKey(turnItemId, url))).toStrictEqual({
    turnItemId,
    url,
  });
});

it("rejects a key whose turn item id is malformed percent-encoding", () => {
  expect(parseIter8OpenCardKey("open:%E0%A4%A:http://pg1.localhost:4173/")).toBeNull();
  expect(parseIter8OpenCardKey("open:100%:http://pg1.localhost:4173/")).toBeNull();
});

it("rejects a key without the open-card prefix", () => {
  const withoutPrefix = iter8OpenCardKey("tool-1", url).slice(ITER8_OPEN_CARD_KEY_PREFIX.length);
  expect(withoutPrefix.startsWith(ITER8_OPEN_CARD_KEY_PREFIX)).toBe(false);
  expect(parseIter8OpenCardKey(withoutPrefix)).toBeNull();
});

it.each(["", "R1", "open:", "open:tool-1", "open::http://pg1.localhost:4173", "open:tool-1:"])(
  "rejects a malformed open-card key %j",
  (key) => {
    expect(parseIter8OpenCardKey(key)).toBeNull();
  },
);
