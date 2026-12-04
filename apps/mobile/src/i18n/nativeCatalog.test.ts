import * as NodeFS from "node:fs";
import { afterEach, expect, it, vi } from "vite-plus/test";

import turkish from "../../locales/tr.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: "production" }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const modulesDir = new URL("../../modules/", import.meta.url);
const nativeStrings: Record<string, string> = turkish.ios["Localizable.strings"];

const swiftLiteral = /"((?:[^"\\]|\\.)*)"/g;

function unescapeSwift(literal: string) {
  if (literal.includes("\\(")) throw new Error(`Interpolated native key: "${literal}"`);
  return literal.replace(/\\(["\\nt])/g, (_, char: string) =>
    char === "n" ? "\n" : char === "t" ? "\t" : char,
  );
}

function swiftSources() {
  return NodeFS.readdirSync(modulesDir, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path.endsWith(".swift") && path.includes("/ios/"))
    .filter((path) => !/(^|\/)(node_modules|Pods|build)\//.test(path))
    .map((path) => ({ path, source: NodeFS.readFileSync(new URL(path, modulesDir), "utf8") }));
}

// Returns the argument text of every `T3NativeStrings.text(…)` call, including multi-line ternaries.
function nativeTextArguments(source: string) {
  const callee = "T3NativeStrings.text(";
  const args: Array<string> = [];
  for (let start = source.indexOf(callee); start !== -1; start = source.indexOf(callee, start)) {
    let index = start + callee.length;
    for (let depth = 1; depth > 0; index++) {
      const char = source[index];
      if (char === undefined) throw new Error("Unterminated T3NativeStrings.text call");
      if (char === '"') {
        for (index++; source[index] !== '"'; index++) if (source[index] === "\\") index++;
      } else if (char === "(") depth++;
      else if (char === ")") depth--;
    }
    args.push(source.slice(start + callee.length, index - 1));
    start = index;
  }
  return args;
}

function swiftKeys() {
  const keys = new Set<string>();
  const dynamicCallers = new Set<string>();
  for (const { path, source } of swiftSources()) {
    for (const argument of nativeTextArguments(source)) {
      const literals = [...argument.matchAll(swiftLiteral)].map((match) => match[1] ?? "");
      if (literals.length === 0) dynamicCallers.add(path.split("/").at(-1) ?? path);
      for (const literal of literals) keys.add(unescapeSwift(literal));
    }
    const labels = /static let labels = \[([\s\S]*?)\]/.exec(source)?.[1];
    if (labels && path.endsWith("T3SidebarTabBarView.swift")) {
      for (const match of labels.matchAll(/"\w+":\s*"((?:[^"\\]|\\.)*)"/g)) {
        keys.add(unescapeSwift(match[1] ?? ""));
      }
    }
  }
  return { keys, dynamicCallers };
}

const printfSpecifier =
  /%(?:%|(?:(\d+)\$)?[-+ #0']*\d*(?:\.\d+)?(hh|h|ll|l|q|z|t|j|L)?([@dDiuUxXoOfFeEgGaAcCsSp]))/g;

// Argument types by position, so a translation may reorder arguments with `%2$ld`.
function printfArguments(text: string) {
  const types: Array<string> = [];
  let next = 0;
  for (const match of text.matchAll(printfSpecifier)) {
    if (match[0] === "%%") continue;
    const position = match[1] ? Number(match[1]) - 1 : next++;
    types[position] = `${match[2] ?? ""}${match[3]}`;
  }
  return Array.from(types, (type) => type ?? "missing");
}

it("translates every T3NativeStrings key used in Swift", () => {
  const { keys, dynamicCallers } = swiftKeys();
  // Only the sidebar passes a variable; its keys come from its static label table above.
  expect([...dynamicCallers]).toEqual(["T3SidebarTabBarView.swift"]);
  expect(keys.size).toBeGreaterThan(0);
  expect([...keys].filter((key) => !(key in nativeStrings))).toEqual([]);
  expect(Object.keys(nativeStrings).filter((key) => !keys.has(key))).toEqual([]);
});

it("keeps printf specifiers in native translations", () => {
  const mismatched = Object.entries(nativeStrings).filter(
    ([key, value]) => printfArguments(key).join(",") !== printfArguments(value).join(","),
  );
  expect(mismatched).toEqual([]);
  expect(printfArguments("%2$ld / %1$@")).toEqual(["@", "ld"]);
});

it("translates widget names declared in app.config.ts", async () => {
  vi.stubEnv("APP_VARIANT", "production");
  const config = (await import("../../app.config.ts")).default;
  const widgetsPlugin = config.plugins?.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets",
  );
  if (!Array.isArray(widgetsPlugin)) throw new Error("Missing expo-widgets plugin");
  const { widgets } = widgetsPlugin[1] as {
    widgets: Array<{
      displayName: string;
      description: string;
      ios?: {
        configuration?: {
          title: string;
          description?: string;
          parameters?: Record<string, { title: string; values?: Array<{ name: string }> }>;
        };
      };
    }>;
  };
  const sources = widgets.flatMap(({ displayName, description, ios }) => {
    const configuration = ios?.configuration;
    if (!configuration) return [displayName, description];
    return [
      displayName,
      description,
      configuration.title,
      // Expo appends this suffix when it generates the App Intent's localized title.
      `${configuration.title} Configuration`,
      ...(configuration.description ? [configuration.description] : []),
      ...Object.values(configuration.parameters ?? {}).flatMap((parameter) => [
        parameter.title,
        ...(parameter.values ?? []).map((value) => value.name),
      ]),
    ];
  });
  const gallery = new Set(
    [
      ...NodeFS.readFileSync(
        new URL("../../locales/widgets/tr.lproj/Localizable.strings", import.meta.url),
        "utf8",
      ).matchAll(/^"((?:[^"\\]|\\.)*)"\s*=\s*"(?:[^"\\]|\\.)*";$/gm),
    ].map((match) => match[1]),
  );
  expect(sources.length).toBeGreaterThan(0);
  expect(sources.filter((source) => !gallery.has(source))).toEqual([]);
});
