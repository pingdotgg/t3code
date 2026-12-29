import { createParser } from "@openuidev/react-lang";
import { hubOpenUiPromptLibrary } from "@t3tools/openui/library";
import { describe, expect, it } from "vite-plus/test";

import {
  checkOpenUiSourceLimits,
  hasOpenUiRootStatement,
  judgeFinishedOpenUiProgram,
  OPENUI_MAX_DEPTH,
  OPENUI_MAX_SOURCE_LENGTH,
  OPENUI_MAX_STATEMENTS,
} from "./openUiSource";

const parser = createParser(hubOpenUiPromptLibrary.toJSONSchema(), hubOpenUiPromptLibrary.root);
const judge = (code: string) => judgeFinishedOpenUiProgram(parser.parse(code));

describe("checkOpenUiSourceLimits", () => {
  it("passes a normal program", () => {
    expect(
      checkOpenUiSourceLimits('root = Card([a], "T")\na = Text("hi (not nested) [x]")'),
    ).toBeNull();
  });

  it("refuses programs over the length cap", () => {
    const ok = `root = Card([a])\na = Text("${"x".repeat(OPENUI_MAX_SOURCE_LENGTH - 40)}")`;
    expect(ok.length).toBeLessThanOrEqual(OPENUI_MAX_SOURCE_LENGTH);
    expect(checkOpenUiSourceLimits(ok)).toBeNull();
    expect(checkOpenUiSourceLimits(`${ok}${"x".repeat(100)}`)).toBe("too-large");
  });

  it("refuses programs with too many statements", () => {
    const statements = (count: number) =>
      Array.from({ length: count }, (_, index) => `s${index} = Text("a")`).join("\n");
    expect(checkOpenUiSourceLimits(statements(OPENUI_MAX_STATEMENTS))).toBeNull();
    expect(checkOpenUiSourceLimits(statements(OPENUI_MAX_STATEMENTS + 1))).toBe(
      "too-many-statements",
    );
  });

  it("refuses deep nesting but not brackets inside strings or comments", () => {
    const nested = (depth: number) => `root = ${"[".repeat(depth)}${"]".repeat(depth)}`;
    expect(checkOpenUiSourceLimits(nested(OPENUI_MAX_DEPTH))).toBeNull();
    expect(checkOpenUiSourceLimits(nested(OPENUI_MAX_DEPTH + 1))).toBe("too-deep");
    expect(checkOpenUiSourceLimits(`a = Text("${"(".repeat(500)}")`)).toBeNull();
    expect(checkOpenUiSourceLimits(`// ${"(".repeat(500)}\na = Text("x")`)).toBeNull();
    expect(checkOpenUiSourceLimits(`a = Text("\\"${"(".repeat(500)}")`)).toBeNull();
  });

  it("reads comments the way the parser does, so a hash comment hides nothing", () => {
    const hidden = `# '\nroot = ${"[".repeat(6_000)}`;
    expect(checkOpenUiSourceLimits(hidden)).toBe("too-deep");
    expect(checkOpenUiSourceLimits(`# "\nroot = ${"(".repeat(50)}`)).toBe("too-deep");
    expect(checkOpenUiSourceLimits(`# ${"(".repeat(500)}\na = Text("x")`)).toBeNull();
  });

  it("stops counting an unterminated run of openers", () => {
    expect(checkOpenUiSourceLimits("(".repeat(10_000))).toBe("too-deep");
  });
});

describe("hasOpenUiRootStatement", () => {
  it("is true once a line starts with root =", () => {
    expect(hasOpenUiRootStatement('root = Card([a], "T")')).toBe(true);
    expect(hasOpenUiRootStatement('a = Text("x")\n  root=Card([a])')).toBe(true);
    expect(hasOpenUiRootStatement('a = Text("x")')).toBe(false);
    expect(hasOpenUiRootStatement('a = Text("the root = card")')).toBe(false);
  });
});

describe("judgeFinishedOpenUiProgram", () => {
  it("draws a complete program", () => {
    expect(judge('root = Card([a], "T")\na = Text("ok")')).toBeNull();
  });

  it("refuses a program with no root", () => {
    expect(judge('a = Text("ok")')).toBe("no-root");
    expect(judge("")).toBe("no-root");
  });

  it("refuses unknown components, missing props and undefined names", () => {
    expect(judge('root = Card([a, b])\na = Text("ok")\nb = Wat(1)')).toBe("errors");
    expect(judge("root = Card([a])\na = Text()")).toBe("errors");
    expect(judge('root = Card([a, b])\na = Text("ok")')).toBe("unresolved");
  });

  it("refuses a program cut off mid-statement", () => {
    expect(judge('root = Card([a])\na = Text("ok"')).toBe("incomplete");
  });

  it("refuses programs that fetch or mutate", () => {
    expect(judge('root = Card([a])\na = Text("ok")\nq = Query("list_users", {})')).toBe("tools");
    expect(judge('root = Card([a])\na = Text("ok")\nm = Mutation("drop", {})')).toBe("tools");
  });
});
