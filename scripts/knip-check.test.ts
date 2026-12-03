// @effect-diagnostics nodeBuiltinImport:off - Runs the real Knip CLI against a disposable on-disk project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { expect, it } from "vite-plus/test";

it("agrees with an uncached run after a new file takes over an import or an imported type changes", () => {
  // Inside the repository, so git lists the project's files and the check keeps its caches.
  const cwd = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".knip-test-"));
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  };
  const run = () => {
    const result = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [NodePath.join(import.meta.dirname, "knip-check.ts"), "--cwd", cwd],
      { encoding: "utf8" },
    );
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const uncached = () => {
    NodeFS.rmSync(NodePath.join(cwd, "node_modules"), { recursive: true, force: true });
    return run();
  };
  try {
    write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
    write(
      "knip.json",
      JSON.stringify({
        // As in knip.jsonc.
        rules: { types: "off", nsTypes: "off" },
        workspaces: { "apps/web": { entry: ["main.ts"], project: ["**/*.ts"] } },
      }),
    );
    write("apps/web/package.json", JSON.stringify({ name: "web", type: "module" }));
    write(
      "apps/web/tsconfig.json",
      // Without these every cold run's type check parses the DOM and Node typings.
      JSON.stringify({
        compilerOptions: {
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2022"],
          types: [],
        },
      }),
    );
    write(
      "apps/web/main.ts",
      `
      import "./entry";
      const kept: import("./shape/index").Shape | undefined = undefined;
      console.log(kept);
    `,
    );
    write("apps/web/entry.ts", `export const Value = null as unknown as import("./shape").Shape;`);
    // Knip's preprocessor recognizes a schema by this marker property alone, so a local
    // declaration stands in for Effect's, whose typings every cold run would parse.
    write(
      "apps/web/schema.ts",
      `export declare const Text: { readonly "~effect/Schema/Schema": "~effect/Schema/Schema" };
      export declare const Count: { readonly "~effect/Schema/Schema": "~effect/Schema/Schema" };`,
    );
    write(
      "apps/web/shape/index.ts",
      `import * as S from "../schema"; export type Shape = typeof S.Text;`,
    );
    const first = run();
    expect(first.status, first.output).toBe(0);
    // A second run answers from both caches.
    expect(run()).toEqual(first);

    // "./shape" now resolves here; entry.ts and shape/index.ts are untouched.
    write("apps/web/shape.ts", `export type Shape = { id: number };`);
    const takenOver = run();
    expect(takenOver.status, takenOver.output).toBe(1);
    expect(takenOver.output).toContain("Value");
    expect(takenOver.output).not.toContain("shape.ts");
    expect(takenOver).toEqual(uncached());

    // Only a file that entry.ts imports changes. The uncached run above left both caches
    // warm for the state it checked.
    write(
      "apps/web/shape.ts",
      `import * as S from "./schema"; export type Shape = typeof S.Count;`,
    );
    const schemaAgain = run();
    expect(schemaAgain.status, schemaAgain.output).toBe(0);
    expect(schemaAgain).toEqual(uncached());
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});
