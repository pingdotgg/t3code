import { expect, it } from "vite-plus/test";
import { webCompilerSourceFiles } from "./reactCompilerCoverage.core";

it.each(["/", "\\"])("keeps compiler case paths portable with %s separators", (separator) => {
  const files = [
    "components/Sidebar.tsx",
    "components/ChatView.tsx",
    "lib/example.ts",
    "lib/example.test.ts",
    "lib/example.browser.tsx",
    "routeTree.gen.ts",
    "styles.css",
  ].map((file) => file.replaceAll("/", separator));

  const sources = webCompilerSourceFiles(files);
  expect(sources).toEqual([
    "apps/web/src/components/Sidebar.tsx",
    "apps/web/src/components/ChatView.tsx",
    "apps/web/src/lib/example.ts",
  ]);
  const selected = sources.filter((file) =>
    /compiles apps\/web\/src\/components\/Sidebar\.tsx$/.test(`compiles ${file}`),
  );
  expect(selected).toEqual(["apps/web/src/components/Sidebar.tsx"]);
});
