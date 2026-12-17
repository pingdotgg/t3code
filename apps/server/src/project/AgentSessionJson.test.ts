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
  it.each([1, 2, 7, 64, 1024])("matches JSON.parse across %i-character boundaries", (size) => {
    for (const text of [
      '{"a":1,"a":2,"b":"before","b":"after"}',
      '{"a":{"x":1},"a":{"y":2},"b":[],"c":{}}',
      '{"a":[null,true,false,1,-2.3e4,"😀\\u0061\\\\\\\"",{},[],[1,2]]}',
      '{"a":"s","a":null,"b":null,"b":"s","c":0,"c":false}',
      '{"__proto__":{"polluted":true},"constructor":1,"__proto__":2}',
    ])
      expect(read(text, size)).toEqual(JSON.parse(text));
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

  it.each(['{"a":', '{"a":1} trailing', '{"a":1}{"a":2}', '{"a":"bad\\x"}', '{"a":[1,]}'])(
    "rejects malformed input %s",
    (text) => {
      expect(read(text, 1)).toBeUndefined();
    },
  );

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
