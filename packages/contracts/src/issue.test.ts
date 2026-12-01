import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  ISSUE_CREATE_MAX_ATTACHMENTS,
  IssueCapabilities,
  IssueCreateInput,
  IssueSnapshotInput,
  IssueSnapshotResult,
  IssueSummary,
  IssueUpdateInput,
} from "./issue.ts";

const decodes = (schema: Schema.Decoder<unknown>, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));
const decode = <S extends Schema.Decoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownSync(schema)(value) as S["Type"];

const summary = {
  tracker: "github",
  host: "github.com",
  scope: "owner/repo",
  key: "12",
  displayKey: "#12",
  title: "A title",
  url: "https://github.com/owner/repo/issues/12",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
};

const capabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const scopeRef = { projectId: "project-1", tracker: "notes", scope: "notes" };
const create = { ...scopeRef, title: "T", body: "", labels: [], assignees: [] };
const ids = (count: number) => Array.from({ length: count }, (_, index) => `attachment-${index}`);

describe("issue contract fields added for notes", () => {
  describe("payloads written before the fields existed", () => {
    it("decodes a summary with no repository and leaves the key absent", () => {
      const decoded = decode(IssueSummary, summary);
      expect(decoded).toStrictEqual(summary);
      expect("repository" in decoded).toBe(false);
    });

    it("decodes capabilities with no attachments flag and leaves the key absent", () => {
      const decoded = decode(IssueCapabilities, capabilities);
      expect(decoded).toStrictEqual(capabilities);
      expect("attachments" in decoded).toBe(false);
    });

    it("decodes a create input with no repository or attachmentIds", () => {
      const decoded = decode(IssueCreateInput, create);
      expect(decoded).toStrictEqual(create);
      expect("repository" in decoded).toBe(false);
      expect("attachmentIds" in decoded).toBe(false);
    });

    it("decodes an update input with no repository", () => {
      const update = { ...scopeRef, key: "2026-01-01-abcd1234", title: "New" };
      const decoded = decode(IssueUpdateInput, update);
      expect(decoded).toStrictEqual(update);
      expect("repository" in decoded).toBe(false);
    });
  });

  describe("repository", () => {
    it("is kept on a summary and on create", () => {
      expect(decode(IssueSummary, { ...summary, repository: "owner/name" }).repository).toBe(
        "owner/name",
      );
      expect(decode(IssueCreateInput, { ...create, repository: "owner/name" }).repository).toBe(
        "owner/name",
      );
    });

    it("accepts 512 characters and rejects 513", () => {
      expect(decodes(IssueSummary, { ...summary, repository: "r".repeat(512) })).toBe(true);
      expect(decodes(IssueSummary, { ...summary, repository: "r".repeat(513) })).toBe(false);
      expect(decodes(IssueCreateInput, { ...create, repository: "r".repeat(513) })).toBe(false);
      expect(
        decodes(IssueUpdateInput, { ...scopeRef, key: "k", repository: "r".repeat(513) }),
      ).toBe(false);
    });

    it("rejects an empty or blank repository on a summary and on create", () => {
      for (const repository of ["", "   "]) {
        expect(decodes(IssueSummary, { ...summary, repository })).toBe(false);
        expect(decodes(IssueCreateInput, { ...create, repository })).toBe(false);
      }
    });

    it("lets an update clear it with null, and still rejects an empty string", () => {
      const cleared = decode(IssueUpdateInput, { ...scopeRef, key: "k", repository: null });
      expect(cleared.repository).toBeNull();
      expect(decodes(IssueUpdateInput, { ...scopeRef, key: "k", repository: "" })).toBe(false);
    });

    it("does not let a summary or create clear it with null", () => {
      expect(decodes(IssueSummary, { ...summary, repository: null })).toBe(false);
      expect(decodes(IssueCreateInput, { ...create, repository: null })).toBe(false);
    });
  });

  describe("attachmentIds on create", () => {
    it("allows 20 ids", () => {
      expect(ISSUE_CREATE_MAX_ATTACHMENTS).toBe(20);
      const decoded = decode(IssueCreateInput, { ...create, attachmentIds: ids(20) });
      expect(decoded.attachmentIds).toStrictEqual(ids(20));
    });

    it("rejects 21 ids at decode", () => {
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: ids(21) })).toBe(false);
    });

    it("allows none, an empty list, and one id", () => {
      expect(
        decode(IssueCreateInput, { ...create, attachmentIds: [] }).attachmentIds,
      ).toStrictEqual([]);
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: ids(1) })).toBe(true);
    });

    it("rejects an empty id and an id over 128 characters", () => {
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: [""] })).toBe(false);
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: ["a".repeat(128)] })).toBe(true);
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: ["a".repeat(129)] })).toBe(
        false,
      );
    });

    it("rejects a list that is not an array of strings", () => {
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: "attachment-1" })).toBe(false);
      expect(decodes(IssueCreateInput, { ...create, attachmentIds: [1] })).toBe(false);
    });
  });

  describe("capabilities.attachments", () => {
    it("keeps true and false as sent", () => {
      expect(decode(IssueCapabilities, { ...capabilities, attachments: true }).attachments).toBe(
        true,
      );
      expect(decode(IssueCapabilities, { ...capabilities, attachments: false }).attachments).toBe(
        false,
      );
    });

    it("rejects a non-boolean flag", () => {
      expect(decodes(IssueCapabilities, { ...capabilities, attachments: "yes" })).toBe(false);
    });
  });

  describe("snapshot", () => {
    const attachment = {
      attachmentId: "attachment-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 0,
      kind: "image",
    };
    const result = {
      title: "A note",
      state: { category: "open", name: "Open" },
      repository: null,
      body: "",
      attachments: [attachment],
    };

    it("takes the same fields as an issue reference, and no more is required", () => {
      const ref = { projectId: "project-1", tracker: "notes", scope: "notes", key: "k" };
      expect(decode(IssueSnapshotInput, ref)).toStrictEqual(ref);
      expect(decodes(IssueSnapshotInput, { projectId: "project-1", tracker: "notes" })).toBe(false);
      expect(decodes(IssueSnapshotInput, { ...ref, key: "" })).toBe(false);
    });

    it("decodes a result with a null repository, an empty body and a zero-byte file", () => {
      expect(decode(IssueSnapshotResult, result)).toStrictEqual(result);
    });

    it("requires the repository key to be present, null or a string", () => {
      const { repository: _repository, ...without } = result;
      expect(decodes(IssueSnapshotResult, without)).toBe(false);
      expect(decode(IssueSnapshotResult, { ...result, repository: "o/r" }).repository).toBe("o/r");
    });

    it("accepts the kinds image and file only", () => {
      expect(
        decodes(IssueSnapshotResult, {
          ...result,
          attachments: [{ ...attachment, kind: "file" }],
        }),
      ).toBe(true);
      expect(
        decodes(IssueSnapshotResult, {
          ...result,
          attachments: [{ ...attachment, kind: "video" }],
        }),
      ).toBe(false);
    });

    it("rejects a negative or fractional size and a blank name", () => {
      for (const patch of [{ sizeBytes: -1 }, { sizeBytes: 1.5 }, { name: "" }, { mimeType: "" }]) {
        expect(
          decodes(IssueSnapshotResult, { ...result, attachments: [{ ...attachment, ...patch }] }),
        ).toBe(false);
      }
    });

    it("rejects an empty title and an unknown state category", () => {
      expect(decodes(IssueSnapshotResult, { ...result, title: "" })).toBe(false);
      expect(
        decodes(IssueSnapshotResult, { ...result, state: { category: "paused", name: "Open" } }),
      ).toBe(false);
    });
  });
});
