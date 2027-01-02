import { assert, it } from "@effect/vitest";

const sources = import.meta.glob<string>(["./**/*.ts", "!./**/*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

// Each pulls a large parser into whatever imports it statically (unbash; unified with rehype-raw
// and parse5), which put it in the startup bundle. They load on first use instead.
const LAZY_ONLY = [
  "@t3tools/client-runtime/work-log/embedded-scripts",
  "@t3tools/shared/threadFindText",
];

it("loads the shell parser and find's markdown pipeline only on first use", () => {
  const staticImports = Object.entries(sources).flatMap(([file, source]) =>
    LAZY_ONLY.filter((specifier) =>
      new RegExp(`^\\s*(?:import|export)\\s[^;]*?from\\s*["']${specifier}["']`, "m").test(source),
    ).map((specifier) => `${file} imports ${specifier}`),
  );
  assert.deepStrictEqual(staticImports, []);
});
