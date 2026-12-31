import { describe, expect, it } from "@effect/vitest";

import { createTranscriptJsonReader, TranscriptJsonLimitError } from "./AgentSessionJson.ts";

function read(
  json: string,
  size: number,
  select: (path: ReadonlyArray<string | number | null>) => boolean = () => true,
) {
  const reader = createTranscriptJsonReader(() => {}, select);
  for (let offset = 0; offset < json.length; offset += size)
    reader.write(json.slice(offset, offset + size));
  return reader.finish();
}

describe("transcript JSON projection", () => {
  it("matches JSON.parse across 1-character boundaries", () => {
    for (const text of [
      '{"a":1,"a":2,"b":"before","b":"after"}',
      '{"a":{"x":1},"a":{"y":2},"b":[],"c":{}}',
      '{"a":[null,true,false,1,-2.3e4,"😀\\u0061\\\\\\"",{},[],[1,2]]}',
      '{"a":"s","a":null,"b":null,"b":"s","c":0,"c":false}',
      '{"__proto__":{"polluted":true},"constructor":1,"__proto__":2}',
    ])
      expect(read(text, 1)).toEqual(JSON.parse(text));
  });

  it("projects siblings and array elements without merging repeated parent objects", () => {
    const text =
      '{"message":{"usage":{"input":100},"content":"large"},"message":{"usage":{"output":5},"content":[1,2]},"rows":[{"keep":1,"drop":2},{"keep":3}],"drop":{"keep":4}}';
    const projected = read(text, 1, (path) => {
      if (path[0] === "drop") return false;
      return !path.includes("content") && !path.includes("drop");
    });
    expect(projected).toEqual({
      message: { usage: { output: 5 } },
      rows: [{ keep: 1 }, { keep: 3 }],
    });
  });

  it("rejects malformed input", () => {
    expect(read('{"a":', 1)).toBeUndefined();
  });

  it("validates discarded strings across writes and resumes at the next selected field", () => {
    const project = (...chunks: string[]) => {
      const reader = createTranscriptJsonReader(
        () => {},
        (path) => path[0] !== "drop",
      );
      reader.write('{"drop":"prefix');
      for (const chunk of chunks) reader.write(chunk);
      reader.write('","keep":42}');
      return reader.finish();
    };
    const text = 'line\\n\\"🙂\\\\'.repeat(1024);
    expect(project(text, text)).toEqual({ keep: 42 });
    expect(project(text, '","keep":1,"drop":"' + text)).toEqual({ keep: 42 });
    expect(project("\\u", "00", "41" + text)).toEqual({ keep: 42 });
    expect(project("\\", "n" + text)).toEqual({ keep: 42 });
    expect(project("\\", "q" + text, "n")).toBeUndefined();
    expect(project(text + "\\", '"' + text)).toEqual({ keep: 42 });
    expect(project(text + "\\u00", "41" + text)).toEqual({ keep: 42 });
    expect(project(text + "\\u00", "xx" + text)).toBeUndefined();
    expect(project(text + "\\", "q" + text)).toBeUndefined();
    expect(project("\\u00", "xx" + text, "41")).toBeUndefined();
    expect(project(text + "\n" + text)).toBeUndefined();
    expect(project(text + "\\q" + text)).toBeUndefined();
  });

  it("retains the import allocation and depth limits", () => {
    const limited = createTranscriptJsonReader(
      () => {
        throw new TranscriptJsonLimitError({ message: "budget" });
      },
      () => true,
    );
    expect(() => limited.write('{"a":1}')).toThrow(TranscriptJsonLimitError);
    expect(() => read("[".repeat(129) + "0" + "]".repeat(129), 10)).toThrow(
      TranscriptJsonLimitError,
    );
  });

  it("does not charge keys in unselected objects", () => {
    const unselected = Object.fromEntries(
      Array.from({ length: 80 }, (_, index) => [`key-${index}-${"x".repeat(80)}`, null]),
    );
    const text = JSON.stringify({ cwd: "/tmp/project", drop: unselected });
    const limited = (
      limit: number,
      select: (path: ReadonlyArray<string | number | null>) => boolean,
    ) => {
      let used = 0;
      const reader = createTranscriptJsonReader((bytes) => {
        used += bytes;
        if (used > limit) throw new TranscriptJsonLimitError({ message: "budget" });
      }, select);
      reader.write(text);
      return reader.finish();
    };
    expect(limited(10_000, (path) => path.length === 0 || path[0] === "cwd")).toEqual({
      cwd: "/tmp/project",
    });
    expect(() => limited(100, () => true)).toThrow(TranscriptJsonLimitError);
  });
});
