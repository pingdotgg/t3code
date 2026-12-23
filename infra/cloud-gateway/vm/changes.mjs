// What a sub-agent changed and nobody has pushed, as one patch its parent can apply on another machine.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
const MAX = 8_000_000;
export async function changes(cwd, git) {
  if (!fs.existsSync(path.join(cwd, ".git"))) return null;
  const index = path.join(os.tmpdir(), `changes-${randomUUID()}`),
    out = `${index}.patch`,
    env = { GIT_INDEX_FILE: index };
  try {
    const sent = await git(
      cwd,
      ["rev-parse", "-q", "--verify", `refs/t3/cloud-work/${path.basename(cwd)}`],
      {},
      true,
    ); // started from its parent's own code: only what it did on top counts
    const own = ((await git(cwd, ["rev-list", "HEAD", "--not", "--remotes"], {}, true)) ?? "")
        .split("\n")
        .filter(Boolean),
      base =
        sent || own.length
          ? sent ||
            (await git(cwd, ["rev-parse", "-q", "--verify", `${own.at(-1)}^`], {}, true)) ||
            null
          : "HEAD";
    if (!base) return null; // the oldest commit no remote has, and what it stands on
    await git(cwd, ["read-tree", "HEAD"], env);
    await git(cwd, ["add", "-A"], env);
    const stat = (await git(cwd, ["diff", "--cached", "--shortstat", base], env)).trim();
    if (!stat) return null;
    await git(cwd, ["diff", "--cached", "--binary", "--full-index", `--output=${out}`, base], env);
    const patch = fs.readFileSync(out);
    return patch.length > MAX ? { stat, tooBig: true } : { stat, patch };
  } finally {
    for (const f of [index, out]) fs.rmSync(f, { force: true });
  }
}
