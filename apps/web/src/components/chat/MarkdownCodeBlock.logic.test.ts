// @effect-diagnostics nodeBuiltinImport:off - runs the generated line in real shells.
import * as NodeChildProcess from "node:child_process";
import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "../../markdown/wordsHast";
import {
  hasFenceRunMarker,
  isClosedCodeFence,
  runnableShellCommand,
  shellScriptCommand,
} from "./MarkdownCodeBlock.logic";

describe("isClosedCodeFence", () => {
  it.each(["\n"])("tells closed from unclosed fences with %j line endings", (eol) => {
    for (const closed of [false, true]) {
      const source = ["```sh", "echo hi", ...(closed ? ["```"] : [])].join(eol);
      const [pre] = markdownTree(source).children;
      const code = pre?.type === "element" ? pre.children[0] : undefined;
      const content = code?.type === "element" ? code.children[0] : undefined;
      if (pre?.type !== "element" || content?.type !== "text") {
        throw new Error("Expected a parsed code block");
      }
      expect(isClosedCodeFence(pre, source, content.value)).toBe(closed);
    }
  });
});

describe("isClosedCodeFence in a blockquote", () => {
  const quotedPre = (source: string) => {
    const quote = markdownTree(source).children.find(
      (child) => child.type === "element" && child.tagName === "blockquote",
    );
    const quoted =
      quote?.type === "element" ? quote.children.find((c) => c.type === "element") : undefined;
    const code = quoted?.type === "element" ? quoted.children[0] : undefined;
    const content = code?.type === "element" ? code.children[0] : undefined;
    if (quoted?.type !== "element" || content?.type !== "text") {
      throw new Error("Expected a quoted code block");
    }
    return isClosedCodeFence(quoted, source, content.value);
  };
  const body = ["> ```mermaid", "> graph TD", ">   A --> B"];

  it("does not treat the next outer fence opener as the quote's closer", () => {
    expect(quotedPre([...body, "```"].join("\n"))).toBe(false);
    expect(quotedPre([...body, "```text"].join("\n"))).toBe(false);
  });

  it("recognizes a genuine quoted closing fence", () => {
    expect(quotedPre([...body, "> ```"].join("\n"))).toBe(true);
  });
});
describe("hasFenceRunMarker", () => {
  it.each([
    ["run", true],
    ['run title="setup.sh"', true],
    ['title="setup.sh" run', true],
    [undefined, false],
    ["runnable", false],
    ['title="run it"', false],
    ['title="mode=prod run notes"', false],
    ["title=run", false],
    ["setup.sh", false],
  ])("reads %j as %s", (meta, expected) => {
    expect(hasFenceRunMarker(meta)).toBe(expected);
  });
});

describe("runnableShellCommand", () => {
  it("runs a single-line block as typed, marked or not", () => {
    expect(runnableShellCommand("echo hi\n", "bash", false)).toBe("echo hi");
    expect(runnableShellCommand("echo hi\n", "bash", true)).toBe("echo hi");
    expect(runnableShellCommand("Get-Date\n", "pwsh", false)).toBe("Get-Date");
  });

  it("runs a multi-line block only when it is marked and its shell takes a script", () => {
    expect(runnableShellCommand("echo one\necho two\n", "bash", false)).toBeNull();
    expect(runnableShellCommand("echo one\necho two\n", "fish", true)).toBeNull();
    expect(runnableShellCommand("echo one\necho two\n", "pwsh", true)).toBeNull();
    for (const [language, shell] of [
      ["sh", "sh"],
      ["shell", "sh"],
      ["bash", "bash"],
      ["zsh", "zsh"],
    ] as const) {
      expect(runnableShellCommand("echo one\n\techo two\n", language, true)).toBe(
        shellScriptCommand(shell, "echo one\n\techo two"),
      );
    }
    expect(runnableShellCommand("echo one\r\necho two\r\n", "bash", true)).toBe(
      shellScriptCommand("bash", "echo one\necho two"),
    );
  });

  it("keeps refusing other control and format characters in a marked block", () => {
    for (const code of [
      "echo one\necho \u202etwo\n",
      "echo one\necho zero\u200bwidth\n",
      "\ufeffecho one\necho two\n",
      "echo one\necho \u001b[31m\n",
      "echo one\recho two\n",
      "echo one\necho two\\\n",
      "\n\n",
      "echo one\necho two",
    ]) {
      expect(runnableShellCommand(code, "bash", true)).toBeNull();
    }
    expect(runnableShellCommand("echo one\n", "typescript", true)).toBeNull();
    expect(runnableShellCommand(`${"\u00e9".repeat(7_000)}\necho\n`, "bash", true)).toBeNull();
  });
});

describe("shellScriptCommand", () => {
  const heredocScript = [
    "cat <<'EOF'",
    `it's "quoted" \\ $HOME !! \u00e9\u2713 %s \t tab`,
    "EOF",
    "read -r answer",
    "printf 'read: %s, args: %s\\n' \"$answer\" \"$#\"",
    "exit 3",
  ].join("\n");

  it("keeps the line free of the script's own newlines, quotes, and backslashes", () => {
    const command = shellScriptCommand("bash", heredocScript);
    const payload = command.slice(command.lastIndexOf(" '") + 2, -1);
    expect(payload).not.toMatch(/[\n\t'"!]|[^\x20-\x7e]|\\(?!0[0-7]{3})/);
  });

  it.each(["bash", "sh"] as const)(
    "runs a heredoc as one %s process whose stdin reads stay off the script",
    (shell) => {
      // The user's interactive shell parses the typed line; plain sh stands in for it.
      const result = NodeChildProcess.spawnSync(
        "sh",
        ["-c", shellScriptCommand(shell, heredocScript)],
        {
          input: "typed\nnot the script\n",
          encoding: "utf8",
        },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(3);
      expect(result.stdout).toBe(`it's "quoted" \\ $HOME !! \u00e9\u2713 %s \t tab\nread: typed, args: 0\n`);
    },
  );
});
