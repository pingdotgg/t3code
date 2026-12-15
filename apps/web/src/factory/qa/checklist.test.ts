// oxlint-disable effecttsgo/node-builtin-import -- the checklist and source guardrails require filesystem reads in this test.
// oxlint-disable t3code/no-test-timeout-or-unreasoned-skip -- spec coverage placeholders are required before the Wave 2 UI exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const factoryRoot = NodePath.resolve(import.meta.dirname, "..");
const repositoryRoot = NodePath.resolve(import.meta.dirname, "../../../../../");
const checklistPath = NodePath.resolve(repositoryRoot, "factory/FACTORY-SPEC.md");

const emDash = String.fromCodePoint(0x2014);
const legacyBrand = ["T", "3"].join("");

function stripComments(source: string): string {
  let result = "";
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  let htmlComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    const next = source[index + 1];

    if (lineComment) {
      if (character === "\n" || character === "\r") {
        result += character;
        lineComment = false;
      } else {
        result += " ";
      }
      continue;
    }

    if (blockComment || htmlComment) {
      const closesComment =
        (blockComment && character === "*" && next === "/") ||
        (htmlComment && source.startsWith("-->", index));
      if (closesComment) {
        result += blockComment ? "  " : "   ";
        index += blockComment ? 1 : 2;
        blockComment = false;
        htmlComment = false;
      } else {
        result += character === "\n" || character === "\r" ? character : " ";
      }
      continue;
    }

    if (quote !== "") {
      result += character;
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }

    if (source.startsWith("<!--", index)) {
      result += "    ";
      index += 3;
      htmlComment = true;
      continue;
    }

    if (character === "/" && next === "/") {
      result += "  ";
      index += 1;
      lineComment = true;
      continue;
    }

    if (character === "/" && next === "*") {
      result += "  ";
      index += 1;
      blockComment = true;
      continue;
    }

    if (character === '"' || character === "'" || character === "`") {
      quote = character;
    }
    result += character;
  }

  return result;
}

function hasEmDash(source: string): boolean {
  return source.includes(emDash);
}

function hasLegacyBrandInVisibleCopy(source: string): boolean {
  const visibleTextPattern = /(["'`])(?:\\.|(?!\1)[\s\S])*?\1|>([^<]*)</g;
  const brandPattern = new RegExp(`\\b${legacyBrand}\\b`);

  return [...stripComments(source).matchAll(visibleTextPattern)].some((match) =>
    brandPattern.test(match[0]),
  );
}

function hasDarkThemeToken(source: string): boolean {
  const darkWord = ["da", "rk"].join("");
  const darkTokenPattern = new RegExp(
    String.raw`(?:\b${darkWord}:|\btheme-${darkWord}\b|[.#]${darkWord}\b|\[data-theme=["']${darkWord}["']\]|--(?:background|surface|foreground)-${darkWord}|["'\x60]${darkWord}["'\x60])`,
    "i",
  );

  return darkTokenPattern.test(stripComments(source));
}

function hasGradient(source: string): boolean {
  const gradientFunction = ["gradient", String.raw`\s*\(`].join("");
  const gradientPattern = new RegExp(
    String.raw`\b(?:linear|radial|conic)-${gradientFunction}`,
    "i",
  );

  return gradientPattern.test(stripComments(source));
}

function hasEmoji(source: string): boolean {
  return /\p{Extended_Pictographic}/u.test(stripComments(source));
}

function hasSnapshotFile(paths: ReadonlyArray<string>): boolean {
  const snapshotPrefix = ["factory", "-snapshot"].join("");
  return paths.some((path) => NodePath.basename(path).startsWith(snapshotPrefix));
}

export const factoryGuardrailChecks = {
  hasEmDash,
  hasLegacyBrandInVisibleCopy,
  hasDarkThemeToken,
  hasGradient,
  hasEmoji,
  hasSnapshotFile,
};

describe("A. Foreman control", () => {
  it.todo("1. Foreman choice persists");
  it.todo("2. Foreman reply and state");
  it.todo("3. Message or steer Foreman");
  it.todo("4. Open Foreman chat");
});

describe("B. Jobs", () => {
  it.todo("5. Jobs across projects and states");
  it.todo("6. Job details");
  it.todo("7. Job status table");
  it.todo("8. Project filter and working count");
  it.todo("9. Failed or stalled workers");
});

describe("C. Crews and capacity", () => {
  it.todo("10. Crew capacity states");
  it.todo("11. Usage and limits");
  it.todo("12. Probe dates");
  it.todo("13. Check probe and last-checked time");
  it.todo("14. Off-team tools and reasons");
});

describe("D. The team", () => {
  it.todo("15. Team org chart");
  it.todo("16. Seat assignment and status");
  it.todo("17. Nested teammates and subagents");
});

describe("E. Routing you can see", () => {
  it.todo("18. Routing rationale");
  it.todo("19. Fix and rescue chain");
});

describe("F. Reviews and gates", () => {
  it.todo("20. Builder and reviewer families");
  it.todo("21. PR gates");
  it.todo("22. Reviewer load");
});

describe("G. PRs, merges and the queue", () => {
  it.todo("23. Open PRs by project");
  it.todo("24. Merges and PRs by wave");
  it.todo("25. Integrator merge queue");
  it.todo("26. Migration status");
  it.todo("27. CI and local checks");
});

describe("H. Needs you", () => {
  it.todo("28. Needs-you inbox items");
  it.todo("29. Answer choices or follow links");
  it.todo("30. Inbox counts on sidebar and phone");
});

describe("I. Bake-offs", () => {
  it.todo("31. Bake-off overview");
  it.todo("32. Blind sheet and sealed key");
});

describe("J. Spec chat", () => {
  it.todo("33. Spec chat and house format");
  it.todo("34. Save specs and send to Foreman");
});

describe("K. Projects", () => {
  it.todo("35. Project health");
  it.todo("36. Project links");

  it("checklist 35: project health shows merge, open PRs, running jobs and findings", () => {
    const panel = NodeFS.readFileSync(
      NodePath.join(factoryRoot, "panels/ProjectsPanel.tsx"),
      "utf8",
    );
    expect(panel).toContain("Last merge");
    expect(panel).toContain("Open PRs");
    expect(panel).toContain("Jobs running");
    expect(panel).toContain("Known findings");
  });

  it("checklist 36: project files use fixed names and stay plain without app routes", () => {
    const panel = NodeFS.readFileSync(
      NodePath.join(factoryRoot, "panels/ProjectsPanel.tsx"),
      "utf8",
    );
    const workflow = NodeFS.readFileSync(
      NodePath.join(repositoryRoot, "factory/workflows/lib/project-health.ts"),
      "utf8",
    );
    expect(panel).not.toContain("CLAUDE.md</");
    expect(workflow).toContain('name: "CLAUDE.md"');
    expect(workflow).toContain('name: "BOARD.md"');
    expect(workflow).toContain('name: "SPEC.md"');
  });
});

describe("L. Three Macs", () => {
  it.todo("37. Mac status snapshots");
  it.todo("38. Per-Mac parity");
  it.todo("39. No controls for other Macs");
});

describe("checklist coverage", () => {
  it("keeps spec and todo checklist numbers 1 through 39 present once and in order", () => {
    const spec = NodeFS.readFileSync(checklistPath, "utf8");
    const numbers = [...spec.matchAll(/^\s*(\d+)\.\s+/gm)].map((match) => Number(match[1]));
    const testSource = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "checklist.test.ts"),
      "utf8",
    );
    const todoNumbers = [...testSource.matchAll(/\bit\.todo\("(\d+)\.\s+/g)].map((match) =>
      Number(match[1]),
    );

    expect(numbers).toEqual(Array.from({ length: 39 }, (_, index) => index + 1));
    expect(todoNumbers).toEqual(numbers);
  });
});

describe("guardrails", () => {
  const allFactoryPaths = () => NodeFS.globSync("**/*", { cwd: factoryRoot });
  const sourceFiles = () =>
    allFactoryPaths()
      .filter((path) =>
        [
          ".css",
          ".html",
          ".js",
          ".jsx",
          ".json",
          ".md",
          ".sass",
          ".scss",
          ".svg",
          ".svelte",
          ".ts",
          ".tsx",
          ".txt",
          ".vue",
          ".xml",
          ".yaml",
          ".yml",
        ].includes(NodePath.extname(path)),
      )
      .filter((path) => NodeFS.statSync(NodePath.resolve(factoryRoot, path)).isFile())
      .map((path) => ({
        path,
        content: NodeFS.readFileSync(NodePath.resolve(factoryRoot, path), "utf8"),
      }));

  it("contains no em dash", () => {
    expect(
      sourceFiles().filter(({ content }) => factoryGuardrailChecks.hasEmDash(content)),
    ).toEqual([]);
  });

  it("has no legacy brand in visible copy", () => {
    expect(
      sourceFiles().filter(({ content }) =>
        factoryGuardrailChecks.hasLegacyBrandInVisibleCopy(content),
      ),
    ).toEqual([]);
  });

  it("has no dark-theme tokens", () => {
    expect(
      sourceFiles().filter(({ content }) => factoryGuardrailChecks.hasDarkThemeToken(content)),
    ).toEqual([]);
  });

  it("has no gradients", () => {
    expect(
      sourceFiles().filter(({ content }) => factoryGuardrailChecks.hasGradient(content)),
    ).toEqual([]);
  });

  it("has no emoji", () => {
    expect(sourceFiles().filter(({ content }) => factoryGuardrailChecks.hasEmoji(content))).toEqual(
      [],
    );
  });

  it("contains no committed snapshot data files", () => {
    const files = allFactoryPaths().filter((path) =>
      NodeFS.statSync(NodePath.resolve(factoryRoot, path)).isFile(),
    );

    expect(factoryGuardrailChecks.hasSnapshotFile(files)).toBe(false);
  });
});

describe("guardrail helper coverage", () => {
  it("detects an em dash even inside a comment", () => {
    expect(factoryGuardrailChecks.hasEmDash(`// note ${emDash}`)).toBe(true);
  });

  it("detects branded visible text and ignores a comment mention", () => {
    expect(
      factoryGuardrailChecks.hasLegacyBrandInVisibleCopy(`const label = '${legacyBrand} Code';`),
    ).toBe(true);
    expect(factoryGuardrailChecks.hasLegacyBrandInVisibleCopy(`<span>${legacyBrand}</span>`)).toBe(
      true,
    );
    expect(
      factoryGuardrailChecks.hasLegacyBrandInVisibleCopy(
        `// upstream name \`${legacyBrand}\` is only a comment`,
      ),
    ).toBe(false);
    expect(
      factoryGuardrailChecks.hasLegacyBrandInVisibleCopy(
        `/** Upstream calls this \`${legacyBrand}\` in its docs. */\nconst key = 1;`,
      ),
    ).toBe(false);
  });

  it("detects dark tokens but ignores them in comments", () => {
    const darkWord = ["da", "rk"].join("");
    const darkClass = [".", darkWord, " { color: black; }"].join("");

    expect(factoryGuardrailChecks.hasDarkThemeToken(darkClass)).toBe(true);
    expect(
      factoryGuardrailChecks.hasDarkThemeToken(`/* ${darkClass} */ .light { color: white; }`),
    ).toBe(false);
  });

  it("detects gradients but ignores them in comments", () => {
    const gradientFunction = ["linear", "-", "gradient"].join("");

    expect(factoryGuardrailChecks.hasGradient(`background: ${gradientFunction}(red, blue);`)).toBe(
      true,
    );
    expect(
      factoryGuardrailChecks.hasGradient(`/* ${gradientFunction}(red, blue) */ .plain {}`),
    ).toBe(false);
  });

  it("detects emoji but ignores them in comments", () => {
    const emoji = String.fromCodePoint(0x1f600);

    expect(factoryGuardrailChecks.hasEmoji(`const label = '${emoji}';`)).toBe(true);
    expect(factoryGuardrailChecks.hasEmoji(`// ${emoji}`)).toBe(false);
  });

  it("detects committed snapshot file names", () => {
    const snapshotFile = ["factory", "-snapshot.json"].join("");

    expect(factoryGuardrailChecks.hasSnapshotFile(["qa/checklist.test.ts", snapshotFile])).toBe(
      true,
    );
    expect(factoryGuardrailChecks.hasSnapshotFile(["qa/checklist.test.ts"])).toBe(false);
  });
});
