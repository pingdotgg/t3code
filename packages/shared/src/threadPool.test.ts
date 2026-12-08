// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import { describe, expect, it } from "@effect/vitest";

import { threadPoolPreload } from "./threadPool.ts";

// Six slow hashes fill libuv's default four threads; a larger pool answers the lookup first.
const lookupBehindHashes = `
const crypto = require("node:crypto");
let hashed = 0;
for (let i = 0; i < 6; i++) crypto.pbkdf2("x", "y", 2e6, 32, "sha256", () => hashed++);
require("node:dns").lookup("localhost", () =>
  console.log(JSON.stringify({ hashed, env: process.env.UV_THREADPOOL_SIZE ?? null })));
`;

const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => {
  const child = NodeChildProcess.spawnSync(process.execPath, [...args, "-e", lookupBehindHashes], {
    encoding: "utf8",
    env,
  });
  expect(child.stderr).toBe("");
  return JSON.parse(child.stdout) as { hashed: number; env: string | null };
};

describe("threadPoolPreload", () => {
  const { UV_THREADPOOL_SIZE: _, ...env } = process.env;

  it("enlarges the pool without leaving the variable to children", () => {
    expect(run([], env).hashed).toBeGreaterThan(0);
    expect(run(["--import", threadPoolPreload], env)).toEqual({ hashed: 0, env: null });
  });

  it("keeps a size the user set", () => {
    const result = run(["--import", threadPoolPreload], { ...env, UV_THREADPOOL_SIZE: "4" });
    expect(result.hashed).toBeGreaterThan(0);
    expect(result.env).toBe("4");
  });
});
