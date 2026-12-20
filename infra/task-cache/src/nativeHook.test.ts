import { expect, it } from "vite-plus/test";
import { patchNativeCli } from "./nativeHook.js";

it("wraps the Vite+ 1.8 runner that also returns a dev command", () => {
  const patched = patchNativeCli(
    "\tconst { exitCode, devCommand } = await run({\n\t\targs: rustCliArgs\n\t});\n\tif (devCommand) await runInProcess(devCommand);",
  );
  expect(patched).toContain(
    "({ exitCode, devCommand } = await run({\n\t\targs: rustCliArgs\n\t}));",
  );
  expect(patched).toContain("finally {\n\t\tawait finishRunHook?.();");
});

it("leaves an unsupported CLI runnable when the machine preload is enabled", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cache-preload-"));
  try {
    const directory = path.join(root, "vite-plus/dist");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
    await fs.writeFile(path.join(directory, "bin.js"), 'console.log("unmodified CLI");');
    const result = await promisify(execFile)(
      process.execPath,
      ["--import", new URL("./preload.mjs", import.meta.url).href, path.join(directory, "bin.js")],
      { env: { ...process.env, NODE_OPTIONS: "" } },
    );
    expect(result.stdout.trim()).toBe("unmodified CLI");
    expect(result.stderr).toBe("");
    await fs.mkdir(path.join(root, "vite-plus/binding"));
    await fs.writeFile(path.join(root, "vite-plus/binding/index.js"), "export {};");
    await fs.writeFile(
      path.join(directory, "bin.js"),
      'const command="--version"; const rustCliArgs=[]; const run=async()=>0;\n\tconst exitCode = await run({\n\t\targs: rustCliArgs\n\t});\nconsole.log("compatible CLI");',
    );
    const compatible = await promisify(execFile)(
      process.execPath,
      ["--import", new URL("./preload.mjs", import.meta.url).href, path.join(directory, "bin.js")],
      { env: { ...process.env, NODE_OPTIONS: "" } },
    );
    expect(compatible.stdout.trim()).toBe("compatible CLI");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
