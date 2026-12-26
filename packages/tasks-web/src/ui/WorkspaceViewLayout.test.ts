import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { test } from "vite-plus/test";

const source = NodeFS.readFileSync(new URL("./WorkspaceViewLayout.tsx", import.meta.url), "utf8");

const sourceFiles = (directory: URL): string[] =>
  NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(new URL(`${entry.name}/`, directory))
      : /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
        ? [NodeFS.readFileSync(new URL(entry.name, directory), "utf8")]
        : [],
  );

const sources = sourceFiles(new URL("../", import.meta.url));

test("pages use upstream's page header and leave the sidebar toggle to the shared chrome", () => {
  NodeAssert.match(
    source,
    /import \{ WorkspacePageHeader \} from "\.\.\/\.\.\/\.\.\/\.\.\/apps\/web\/src\/extensionApi\.ts";/,
  );
  NodeAssert.match(source, /<WorkspacePageHeader electron=\{isElectron\}[\s>]/);
  NodeAssert.doesNotMatch(source, /<header/);
  for (const file of sources) {
    NodeAssert.doesNotMatch(file, /SidebarTrigger/);
  }
});

test("Tasks has a project select apart from the sidebar's scope, and Agents has none", () => {
  const tasksRoute = NodeFS.readFileSync(new URL("./TasksRoute.tsx", import.meta.url), "utf8");
  NodeAssert.match(tasksRoute, /usePagesProjectFilter\(\)/);
  NodeAssert.match(tasksRoute, /<ProjectFilterSelect/);
  for (const file of ["AgentsRoute.tsx", "AgentsView.tsx"]) {
    const agentsSource = NodeFS.readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    NodeAssert.doesNotMatch(
      agentsSource,
      /usePagesProjectFilter|ProjectFilterSelect|projectSelect/,
    );
  }
  // The pages neither read nor change the sidebar's project filter.
  for (const file of sources) {
    NodeAssert.doesNotMatch(file, /sidebarProjectScopeKey|setSidebarProjectScopeKey/);
  }
});
