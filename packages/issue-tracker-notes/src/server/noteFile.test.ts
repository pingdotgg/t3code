// @effect-diagnostics globalDate:off -- Fixed instants keep the date assertions exact.
import { describe, expect, it, vi } from "@effect/vitest";

import {
  isGeneratedNoteKey,
  isNoteFileName,
  isStrayFileName,
  newNoteKey,
  parseNoteFile,
  rewriteNote,
  serializeNewNote,
  type NoteFields,
} from "./noteFile.ts";

const FALLBACK = { key: "2026-11-30-ab12cd34", modified: new Date("2026-11-29T10:30:00.000Z") };
const MODIFIED_ISO = "2026-11-29T10:30:00.000Z";

const FIELDS: NoteFields = {
  id: "2026-11-30-ab12cd34",
  title: 'Fix: "crash" on launch # urgent',
  state: "in-progress",
  repository: "acme/app",
  labels: ["bug", "p1"],
  created: "2026-11-30T12:00:00.000Z",
  updated: "2026-11-30T13:15:00.000Z",
};

describe("serializeNewNote and parseNoteFile", () => {
  it("writes the keys in a fixed order with the body after the closing fence", () => {
    const text = serializeNewNote(
      {
        id: "2026-11-30-ab12cd34",
        title: "Fix the thing",
        state: "done",
        repository: null,
        labels: [],
        created: "2026-11-30T12:00:00.000Z",
        updated: "2026-11-30T12:00:00.000Z",
      },
      "Body\n",
    );
    expect(text).toBe(
      [
        "---",
        "id: 2026-11-30-ab12cd34",
        "title: Fix the thing",
        "state: done",
        "repository: null",
        "labels: []",
        "created: 2026-11-30T12:00:00.000Z",
        "updated: 2026-11-30T12:00:00.000Z",
        "---",
        "Body",
        "",
      ].join("\n"),
    );
  });

  it("reads back the fields and body it wrote", () => {
    const body = "First line\n\n# Heading\n---\nafter a rule\n";
    const parsed = parseNoteFile(serializeNewNote(FIELDS, body), FALLBACK);
    expect(parsed.fields).toEqual(FIELDS);
    expect(parsed.body).toBe(body);
  });

  it("round-trips an empty body and a title too long to fit one line", () => {
    const title = `${"long title ".repeat(30)}end`;
    const text = serializeNewNote({ ...FIELDS, title }, "");
    expect(text.split("\n")[2]).toBe(`title: ${title}`);
    const parsed = parseNoteFile(text, FALLBACK);
    expect(parsed.fields.title).toBe(title);
    expect(parsed.body).toBe("");
  });

  it("keeps the text it parsed in source", () => {
    const text = serializeNewNote(FIELDS, "x");
    expect(parseNoteFile(text, FALLBACK).source).toBe(text);
  });
});

describe("parseNoteFile fallbacks", () => {
  it("reads a file with no front matter as its key, first heading, Open and the file time", () => {
    const text = "intro\n\n# Buy milk #\n\n## later\n# Second\n";
    expect(parseNoteFile(text, FALLBACK)).toEqual({
      fields: {
        id: "2026-11-30-ab12cd34",
        title: "Buy milk #",
        state: "open",
        repository: null,
        labels: [],
        created: MODIFIED_ISO,
        updated: MODIFIED_ISO,
      },
      body: text,
      source: text,
    });
  });

  it("titles a file with no heading and no front matter by its key", () => {
    expect(parseNoteFile("just words\n", FALLBACK).fields.title).toBe("2026-11-30-ab12cd34");
    expect(parseNoteFile("", FALLBACK).fields.title).toBe("2026-11-30-ab12cd34");
    expect(parseNoteFile("#nospace\n", FALLBACK).fields.title).toBe("2026-11-30-ab12cd34");
  });

  it("falls back wholesale when the YAML is broken, keeping the whole text as body", () => {
    const text = "---\ntitle: [unclosed\nstate: done\n---\n# Heading\nbody\n";
    const parsed = parseNoteFile(text, FALLBACK);
    expect(parsed.fields).toEqual({
      id: "2026-11-30-ab12cd34",
      title: "Heading",
      state: "open",
      repository: null,
      labels: [],
      created: MODIFIED_ISO,
      updated: MODIFIED_ISO,
    });
    expect(parsed.body).toBe(text);
  });

  it("treats a front matter block that is not a mapping, or never closes, as missing", () => {
    expect(parseNoteFile("---\n- a\n- b\n---\n# Listed\n", FALLBACK).fields.title).toBe("Listed");
    expect(parseNoteFile("---\n---\n# Empty\n", FALLBACK).fields.title).toBe("Empty");
    const unclosed = parseNoteFile("---\ntitle: Lost\nstate: done\n", FALLBACK);
    expect(unclosed.fields.title).toBe("2026-11-30-ab12cd34");
    expect(unclosed.fields.state).toBe("open");
  });

  it("reads an unknown state as open without discarding the other fields", () => {
    const text = "---\nid: x\ntitle: Kept\nstate: blocked\nrepository: acme/app\n---\nb";
    const { fields } = parseNoteFile(text, FALLBACK);
    expect(fields.state).toBe("open");
    expect(fields.title).toBe("Kept");
    expect(fields.repository).toBe("acme/app");
  });

  it("reads each wrongly typed field as its fallback", () => {
    const text = [
      "---",
      "id: 7",
      "title: 42",
      "state: [done]",
      "repository: [a]",
      "labels: urgent",
      "created: 5",
      "updated: ''",
      "---",
      "# From body",
      "",
    ].join("\n");
    expect(parseNoteFile(text, FALLBACK).fields).toEqual({
      id: "2026-11-30-ab12cd34",
      title: "From body",
      state: "open",
      repository: null,
      labels: [],
      created: MODIFIED_ISO,
      updated: MODIFIED_ISO,
    });
  });

  it("reads a label list holding a non-string as no labels, and a valid list as is", () => {
    expect(parseNoteFile("---\nlabels: [a, 2]\n---\n", FALLBACK).fields.labels).toEqual([]);
    expect(parseNoteFile("---\nlabels: [a, b]\n---\n", FALLBACK).fields.labels).toEqual(["a", "b"]);
  });

  it("reads each valid state", () => {
    const states = ["open", "in-progress", "done"].map(
      (state) => parseNoteFile(`---\nstate: ${state}\n---\n`, FALLBACK).fields.state,
    );
    expect(states).toEqual(["open", "in-progress", "done"]);
  });

  it("finds the fences in a file with Windows line endings", () => {
    const parsed = parseNoteFile("---\r\ntitle: Win\r\nstate: done\r\n---\r\nbody\r\n", FALLBACK);
    expect(parsed.fields.title).toBe("Win");
    expect(parsed.fields.state).toBe("done");
    expect(parsed.body).toBe("body\r\n");
  });

  it("uses the epoch when the file time is invalid instead of throwing", () => {
    const parsed = parseNoteFile("x", { key: "k", modified: new Date(Number.NaN) });
    expect(parsed.fields.created).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("rewriteNote", () => {
  const SOURCE = [
    "---",
    "# Hand-written notes",
    "title: Buy milk",
    "id: 2026-11-30-ab12cd34",
    "custom: 42",
    "state: open # keep me",
    "labels:",
    "  - home",
    "created: 2026-11-30T12:00:00.000Z",
    "updated: 2026-11-30T12:00:00.000Z",
    "---",
    "Edited by hand.",
    "",
    "- [ ] oat milk",
    "",
  ].join("\n");
  const UPDATED = "2026-12-01T08:00:00.000Z";

  it("changes only the state and updated, keeping the body, unknown keys, order and comments", () => {
    const next = rewriteNote(parseNoteFile(SOURCE, FALLBACK), { state: "done", updated: UPDATED });
    expect(next).toBe(
      SOURCE.replace("state: open # keep me", "state: done # keep me").replace(
        "updated: 2026-11-30T12:00:00.000Z",
        `updated: ${UPDATED}`,
      ),
    );
  });

  it("replaces only the body when given one", () => {
    const next = rewriteNote(parseNoteFile(SOURCE, FALLBACK), {
      body: "New body\n",
      updated: UPDATED,
    });
    expect(next).toBe(
      `${SOURCE.slice(0, SOURCE.indexOf("---\nEdited"))}---\nNew body\n`.replace(
        "updated: 2026-11-30T12:00:00.000Z",
        `updated: ${UPDATED}`,
      ),
    );
  });

  it("sets title, repository and labels, adding keys the file lacks", () => {
    const source = "---\nid: k\ntitle: Old\n---\nb\n";
    const next = rewriteNote(parseNoteFile(source, FALLBACK), {
      title: "New: title",
      repository: "acme/app",
      labels: ["a", "b"],
      updated: UPDATED,
    });
    expect(next).toBe(
      [
        "---",
        "id: k",
        'title: "New: title"',
        "repository: acme/app",
        "labels:",
        "  - a",
        "  - b",
        `updated: ${UPDATED}`,
        "---",
        "b",
        "",
      ].join("\n"),
    );
  });

  it("clears the repository with null", () => {
    const source = "---\nid: k\nrepository: acme/app\n---\n";
    const next = rewriteNote(parseNoteFile(source, FALLBACK), {
      repository: null,
      updated: UPDATED,
    });
    expect(parseNoteFile(next, FALLBACK).fields.repository).toBeNull();
    expect(next).toContain("repository: null");
  });

  it("leaves the fields it was not given as they were", () => {
    const source = serializeNewNote(FIELDS, "body\n");
    const next = rewriteNote(parseNoteFile(source, FALLBACK), { updated: UPDATED });
    expect(parseNoteFile(next, FALLBACK).fields).toEqual({ ...FIELDS, updated: UPDATED });
  });

  it("stamps updated with the current time when not given", () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T03:04:05.678Z") });
    try {
      const next = rewriteNote(parseNoteFile(SOURCE, FALLBACK), { state: "done" });
      expect(parseNoteFile(next, FALLBACK).fields.updated).toBe("2026-12-02T03:04:05.678Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a new front matter block ahead of a file without one, keeping its text as the body", () => {
    const source = "# Buy milk\n\nsoon\n";
    const next = rewriteNote(parseNoteFile(source, FALLBACK), { state: "done", updated: UPDATED });
    expect(next).toBe(
      [
        "---",
        "id: 2026-11-30-ab12cd34",
        "title: Buy milk",
        "state: done",
        "repository: null",
        "labels: []",
        `created: ${MODIFIED_ISO}`,
        `updated: ${UPDATED}`,
        "---",
        source,
      ].join("\n"),
    );
  });

  it("does the same for a file whose front matter is broken", () => {
    const source = "---\ntitle: [oops\n---\nbody\n";
    const next = rewriteNote(parseNoteFile(source, FALLBACK), { state: "done", updated: UPDATED });
    const reread = parseNoteFile(next, FALLBACK);
    expect(reread.fields.state).toBe("done");
    expect(reread.body).toBe(source);
  });

  it("replaces the whole text of a file without front matter when given a body", () => {
    const next = rewriteNote(parseNoteFile("old\n", FALLBACK), { body: "new\n", updated: UPDATED });
    expect(parseNoteFile(next, FALLBACK).body).toBe("new\n");
  });

  it("closes the fence on its own line when a body follows an unterminated one", () => {
    const next = rewriteNote(parseNoteFile("---\nid: k\n---", FALLBACK), {
      body: "text",
      updated: UPDATED,
    });
    expect(next).toBe(`---\nid: k\nupdated: ${UPDATED}\n---\ntext`);
  });
});

describe("isNoteFileName", () => {
  it("accepts a Markdown file", () => {
    expect(isNoteFileName("2026-11-30-ab12cd34.md")).toBe(true);
    expect(isNoteFileName("shopping list.md")).toBe(true);
  });

  it.each([
    ".x.md",
    "a.md.tmp-1",
    "a.md~",
    "a.txt",
    "a",
    "md",
    ".syncthing.a.md.tmp",
    "a.sync-conflict-20261130-120000-ABCDEFG.md",
    ".a.md.icloud",
    "a (conflicted copy 2026-11-30).md",
    "a.tmp.md",
    "~a.md",
  ])("rejects %s", (name) => {
    expect(isNoteFileName(name)).toBe(false);
  });
});

describe("isStrayFileName", () => {
  it.each(["x~1.png", "a~b~c.txt", "layout.tmpl", "my.tmplate.md", "report.docx"])(
    "keeps %s",
    (name) => {
      expect(isStrayFileName(name)).toBe(false);
    },
  );

  it.each([
    "~$x.docx",
    "~WRL0001.tmp",
    "x.md~",
    "~",
    ".a.md.k3.tmp",
    "x.tmp",
    "a.tmp.md",
    "a.md.tmp-1",
  ])("hides %s", (name) => {
    expect(isStrayFileName(name)).toBe(true);
  });
});

describe("newNoteKey", () => {
  const digit = (value: number) => (value + 0.5) / 36;

  it("is the UTC date and eight base36 characters drawn in order", () => {
    const draws = [0, 1, 10, 11, 35, 34, 9, 12].map(digit);
    let next = 0;
    const key = newNoteKey(new Date("2026-11-30T09:00:00.000Z"), () => draws[next++]!);
    expect(key).toBe("2026-11-30-01abzy9c");
    expect(next).toBe(8);
  });

  it("takes the date in UTC, not local time", () => {
    const key = newNoteKey(new Date("2026-11-30T23:30:00-05:00"), () => 0);
    expect(key).toBe("2026-12-01-00000000");
  });

  it("stays in range at both ends of the random interval", () => {
    expect(newNoteKey(new Date("2026-01-02T00:00:00Z"), () => 0.9999999999999999)).toBe(
      "2026-01-02-zzzzzzzz",
    );
  });

  it("matches the key shape with real randomness", () => {
    expect(newNoteKey(new Date("2026-11-30T00:00:00Z"), Math.random)).toMatch(
      /^2026-11-30-[0-9a-z]{8}$/,
    );
  });
});

describe("isGeneratedNoteKey", () => {
  it("accepts a key newNoteKey wrote", () => {
    expect(isGeneratedNoteKey(newNoteKey(new Date("2026-11-30T00:00:00Z"), Math.random))).toBe(
      true,
    );
    expect(isGeneratedNoteKey("2026-12-01-ab12cd34")).toBe(true);
  });

  it.each([
    "TODO",
    "42",
    "ENG-123",
    "acme/web#7",
    "2026-12-01-ab12cd3",
    "2026-12-01-ab12cd345",
    "2026-12-01-AB12CD34",
    "2026-12-01-ab12cd34.md",
    "x2026-12-01-ab12cd34",
  ])("rejects %s", (key) => {
    expect(isGeneratedNoteKey(key)).toBe(false);
  });
});
