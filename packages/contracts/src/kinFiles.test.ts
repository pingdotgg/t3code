import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AuthKinChatScope, AuthKinTasksScope, sessionGrantsScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  KinFileId,
  KinMessage,
  KinMessageFileChip,
  KinMessagesSendInput,
  KIN_MESSAGE_FILE_REFS_CAP,
} from "./kinChat.ts";
import {
  KIN_FILES_TRASH_DAYS,
  KinFileName,
  KinFilesGetInput,
  KinFilesLabelInput,
  KinFilesMoveInput,
  KinFilesSetAudienceInput,
  KinFilesUndoInput,
  KinFilesRpcs,
} from "./kinFiles.ts";
import { KIN_RPC_AGGREGATES, kinAccessAllows, kinRpcAccess } from "./kinRpcs.ts";

const accepts = <S extends Schema.Top>(schema: S) =>
  Schema.is(Schema.toType(schema as unknown as Schema.Codec<unknown>));
const decode = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(schema as unknown as Schema.Codec<unknown, unknown>));

// The owner level's own taps: deleting for good, and who may open a folder or a file.
const OWNER_LEVEL = [
  "kin.files.emptyTrash",
  "kin.files.setAudience",
  "kin.files.label",
  "kin.files.check",
];

describe("Files contracts", () => {
  it("takes only F-numbers as ids: never a path, a dot or a leading zero", () => {
    const isId = accepts(KinFileId);
    for (const id of ["F-1", "F-12", "F-9999999999"]) expect(isId(id)).toBe(true);
    for (const id of [
      "F-0",
      "F-01",
      "f-1",
      "F-1/..",
      "../F-1",
      "/F-1",
      "F-",
      "D-3",
      "F-12345678901",
    ])
      expect(isId(id), id).toBe(false);
  });

  it("names a file on one line, at most 255 characters", () => {
    const isName = accepts(KinFileName);
    expect(isName("Brief.md")).toBe(true);
    expect(isName("x".repeat(255))).toBe(true);
    for (const name of ["", " ", "x".repeat(256), "two\nlines", "tab\there"])
      expect(isName(name), JSON.stringify(name)).toBe(false);
  });

  it("finds a file by id or by the path a person reads, nothing else", () => {
    const get = decode(KinFilesGetInput);
    expect(get({ orgId: "org", id: "F-3" })).toEqual({ orgId: "org", id: "F-3" });
    expect(get({ orgId: "org", path: "Clients/Harbourline" })).toEqual({
      orgId: "org",
      path: "Clients/Harbourline",
    });
    expect(() => get({ orgId: "org", id: "../etc" })).toThrow();
  });

  it("offers widening only as the person's own choice on a move", () => {
    const move = decode(KinFilesMoveInput);
    const base = { orgId: "org", ids: ["F-2"], toId: "F-3" };
    expect(move(base)).toEqual(base);
    for (const whenWider of ["widen", "keepNarrow"])
      expect(move({ ...base, whenWider })).toEqual({ ...base, whenWider });
    expect(() => move({ ...base, whenWider: "share" })).toThrow();
    expect(() => move({ ...base, ids: [] })).toThrow();
    // A widening tap carries only the id of the plan the host made, never a list of people.
    const planned = {
      ...base,
      whenWider: "widen",
      plan: `fp-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
    };
    expect(move(planned)).toEqual(planned);
    expect(() => move({ ...base, whenWider: "widen", plan: "meera" })).toThrow();
    expect(move({ ...base, whenWider: "widen", confirmed: ["meera"] })).toEqual({
      ...base,
      whenWider: "widen",
    });
    // So does every other way to widen: Who can see, a file's label, and Undo.
    const audience = { orgId: "org", id: "F-2", audience: "team", plan: planned.plan };
    expect(decode(KinFilesSetAudienceInput)(audience)).toEqual(audience);
    const undo = { orgId: "org", batchId: "fb-1", plan: planned.plan };
    expect(decode(KinFilesUndoInput)(undo)).toEqual(undo);
    // A label is the owners' only, or none: there is no list of named people.
    const label = decode(KinFilesLabelInput);
    expect(label({ orgId: "org", id: "F-2", label: null })).toEqual({
      orgId: "org",
      id: "F-2",
      label: null,
    });
    expect(() => label({ orgId: "org", id: "F-2", label: ["meera"] })).toThrow();
    expect(() => label({ orgId: "org", id: "F-2", label: "team" })).toThrow();
  });

  it("sends a mention as the file's id alone, at most eight, with or without words", () => {
    const send = decode(KinMessagesSendInput);
    const base = { chatId: "chat", clientMessageId: "c1", body: "" };
    expect(send({ ...base, fileRefs: [{ id: "F-4" }] })).toEqual({
      ...base,
      fileRefs: [{ id: "F-4" }],
    });
    // A name or a path sent beside the id is never kept.
    expect(
      send({ ...base, fileRefs: [{ id: "F-4", name: "Q1 layoffs.md", path: "Money" }] }),
    ).toEqual({ ...base, fileRefs: [{ id: "F-4" }] });
    const many = Array.from({ length: KIN_MESSAGE_FILE_REFS_CAP + 1 }, (_, n) => ({
      id: `F-${n + 1}`,
    }));
    expect(() => send({ ...base, fileRefs: many })).toThrow();
    expect(() => send({ ...base, fileRefs: [] })).toThrow();
    expect(() => send(base)).toThrow();
  });

  it("keeps a file in Trash thirty days", () => {
    expect(KIN_FILES_TRASH_DAYS).toBe(30);
  });

  it("draws a file the reader can't open with no name, no place and no size", () => {
    const chip = decode(KinMessageFileChip);
    expect(chip({ _tag: "locked", id: "F-4", name: "Termination – Ravi.pdf", bytes: 3 })).toEqual({
      _tag: "locked",
      id: "F-4",
    });
    expect(chip({ _tag: "gone", id: "F-4", name: "x" })).toEqual({ _tag: "gone", id: "F-4" });
  });

  it("leaves a message that mentions no file exactly as it was", () => {
    const message = {
      orgId: "org",
      chatId: "chat",
      messageId: "m1",
      seq: 1,
      author: { _tag: "system" },
      authorRole: "member",
      kind: "text",
      body: "Hello",
      intent: null,
      mentions: [],
      replyTo: null,
      widgetId: null,
      floorRunId: null,
      status: "posted",
      sentBy: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
    };
    const encode = Schema.encodeSync(Schema.toCodecJson(KinMessage));
    expect(encode(decode(KinMessage)(message) as KinMessage)).toEqual(message);
  });

  it("guards every Files method with the chat grant, and only the owner level's taps by level", () => {
    const tags = KinFilesRpcs.map((rpc) => rpc._tag);
    expect(tags).toHaveLength(19);
    for (const tag of tags) {
      expect(clientRpcRequiredScopes(tag, {}), tag).toEqual([AuthKinChatScope]);
      expect(Reflect.get(CLIENT_GUARDED_RPC_SCOPES, tag), tag).toBe(AuthKinChatScope);
      expect(Reflect.get(KIN_RPC_AGGREGATES, tag), tag).toBe("kin-files");
      const access = kinRpcAccess(tag);
      expect(access, tag).toBe(OWNER_LEVEL.includes(tag) ? "owner_level" : "person");
      if (access === undefined) throw new Error(`no access row for ${tag}`);
      expect(kinAccessAllows("owner", access)).toBe(true);
      expect(kinAccessAllows("co_owner", access)).toBe(true);
      expect(kinAccessAllows("member", access)).toBe(!OWNER_LEVEL.includes(tag));
    }
    // A coding agent's key holds the tasks grant only: no Files method is in reach of it.
    expect(
      sessionGrantsScope({ authenticated: true, scopes: [AuthKinTasksScope] }, AuthKinChatScope),
    ).toBe(false);
  });
});
