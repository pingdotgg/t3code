// Saves and restores a slot's code. What the remote already has is never copied: only unpushed commits and uncommitted work.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile),
  BIG = 10e6,
  SMALL = 200e3;
const DATE = "2000-01-01T00:00:00Z"; // fixed, so unchanged work gives the same commit id and is not sent again
const ID = {
  GIT_AUTHOR_NAME: "T3 Cloud",
  GIT_AUTHOR_EMAIL: "cloud@t3.local",
  GIT_COMMITTER_NAME: "T3 Cloud",
  GIT_COMMITTER_EMAIL: "cloud@t3.local",
  GIT_AUTHOR_DATE: DATE,
  GIT_COMMITTER_DATE: DATE,
};
export const git = async (cwd, args, env = {}, quiet = false) => {
  try {
    return (
      await run("git", args, {
        cwd,
        maxBuffer: 5e7,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
      })
    ).stdout.replace(/\n$/, "");
  } catch (e) {
    if (quiet) return null;
    throw new Error(`git ${args[0]}: ${(e.stderr || e.message).trim().slice(0, 400)}`);
  }
};
const isRepo = (dir) => fs.existsSync(path.join(dir, ".git"));

/** Writes work.json, work.bundle and small ignored files into `out`. Returns a key that changes only when the work does. */
export async function save(dir, out) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  if (!isRepo(dir)) return null;
  const trees = [],
    skipped = [],
    n = { i: 0 };
  for (const block of (await git(dir, ["worktree", "list", "--porcelain"])).split("\n\n")) {
    const at = /^worktree (.*)/m.exec(block)?.[1];
    if (!at || /^prunable|^bare/m.test(block) || !fs.existsSync(at)) continue;
    const i = n.i++,
      index = path.resolve(at, await git(at, ["rev-parse", "--git-path", "index"])),
      tmp = `${out}/index${i}`,
      head = await git(at, ["rev-parse", "-q", "--verify", "HEAD"], {}, true),
      parent = head ? ["-p", head] : [];
    const staged = fs.existsSync(index) ? await git(at, ["write-tree"], {}, true) : null; // null while a merge has conflicts
    if (fs.existsSync(index)) fs.copyFileSync(index, tmp);
    const loose = (await git(at, ["ls-files", "-o", "--exclude-standard", "-z"]))
        .split("\0")
        .filter(Boolean),
      big = loose.filter((f) => {
        try {
          return fs.lstatSync(path.join(at, f)).size > BIG;
        } catch {
          return false;
        }
      });
    skipped.push(...big.map((f) => path.join(at, f)));
    await git(at, ["add", "-A", "--", ".", ...big.map((f) => `:(exclude,literal)${f}`)], {
      GIT_INDEX_FILE: tmp,
    });
    const files = await git(at, ["write-tree"], { GIT_INDEX_FILE: tmp });
    fs.rmSync(tmp, { force: true });
    const snap = await git(at, ["commit-tree", files, ...parent, "-m", "files"], ID),
      ix = staged && (await git(at, ["commit-tree", staged, ...parent, "-m", "index"], ID));
    await git(at, ["update-ref", `refs/t3cloud/files${i}`, snap]);
    if (ix) await git(at, ["update-ref", `refs/t3cloud/index${i}`, ix]);
    const ignored = (
      await git(at, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"])
    )
      .split("\0")
      .filter((f) => {
        try {
          return (
            f &&
            !f.endsWith("/") &&
            fs.lstatSync(path.join(at, f)).isFile() &&
            fs.lstatSync(path.join(at, f)).size < SMALL
          );
        } catch {
          return false;
        }
      })
      .slice(0, 200);
    for (const f of ignored) {
      const to = path.join(out, `ignored${i}`, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(at, f), to);
    }
    trees.push({
      path: at,
      branch: /^branch refs\/heads\/(.*)/m.exec(block)?.[1] ?? null,
      head,
      files: snap,
      index: ix,
      middle: ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"].filter((x) =>
        fs.existsSync(path.join(path.dirname(index), x)),
      ),
    });
  }
  const stashes = (
    (await git(dir, ["reflog", "show", "refs/stash", "--format=%H %gs"], {}, true)) ?? ""
  )
    .split("\n")
    .filter(Boolean)
    .map((l) => [l.slice(0, 40), l.slice(41)]);
  for (const [i, [sha]] of stashes.entries())
    await git(dir, ["update-ref", `refs/t3cloud/stash${i}`, sha]); // only the newest stash has a name of its own
  const refs = Object.fromEntries(
    (
      await git(dir, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
        "refs/tags",
        "refs/t3",
        "refs/t3cloud",
      ])
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ")),
  );
  const remote = await git(dir, ["remote", "get-url", "origin"], {}, true),
    config = fs.readFileSync(
      path.resolve(dir, await git(dir, ["rev-parse", "--git-common-dir"]), "config"),
      "utf8",
    );
  await git(dir, [
    "bundle",
    "create",
    "-q",
    `${out}/work.bundle`,
    "--all",
    ...(remote ? ["--not", "--remotes=origin"] : []),
  ]);
  for (const r of Object.keys(refs))
    if (r.startsWith("refs/t3cloud/")) await git(dir, ["update-ref", "-d", r]); // leave no trace in the user's repo
  fs.writeFileSync(
    `${out}/work.json`,
    JSON.stringify({ remote, config, trees, refs, stashes, skipped }),
  );
  return JSON.stringify([trees.map((t) => [t.files, t.index, t.branch, t.head]), refs]);
}

/** Puts it all back in the same place: branches, stashes, staged and unstaged changes, untracked and small ignored files. */
export async function restore(dir, from, clone) {
  if (!fs.existsSync(`${from}/work.json`)) return null;
  const w = JSON.parse(fs.readFileSync(`${from}/work.json`, "utf8"));
  if (!isRepo(dir)) {
    if (w.remote) await clone(w.remote, dir, true);
    else {
      fs.mkdirSync(dir, { recursive: true });
      await git(dir, ["init", "-q"]);
    }
  }
  await git(dir, [
    "fetch",
    "-q",
    "--no-tags",
    "--update-head-ok",
    `${from}/work.bundle`,
    "+refs/t3cloud/*:refs/t3cloud/*",
  ]);
  await git(dir, [
    "fetch",
    "-q",
    "--no-tags",
    "--update-head-ok",
    `${from}/work.bundle`,
    "+refs/*:refs/t3restore/*",
  ]);
  const common = path.resolve(dir, await git(dir, ["rev-parse", "--git-common-dir"]));
  fs.writeFileSync(path.join(common, "config"), w.config);
  await git(dir, ["checkout", "-q", "--detach"], {}, true); // so every branch may be set
  const have = (
    await git(dir, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/t3cloud"])
  )
    .split("\n")
    .filter((r) => r && !(r in w.refs));
  for (const r of have) await git(dir, ["update-ref", "-d", r]);
  for (const [r, sha] of Object.entries(w.refs)) await git(dir, ["update-ref", r, sha]);
  await git(dir, ["update-ref", "-d", "refs/stash"], {}, true);
  for (const [sha, text] of (w.stashes ?? []).toReversed())
    await git(dir, ["stash", "store", "-m", text, sha]);
  await git(dir, ["worktree", "prune"]);
  for (const [i, t] of w.trees.entries()) {
    if (i > 0 && !fs.existsSync(t.path))
      await git(dir, ["worktree", "add", "-q", "--no-checkout", "--detach", "-f", t.path, t.head]);
    await git(t.path, ["read-tree", "--reset", "-u", t.files]);
    if (i > 0 || !fs.existsSync(path.join(t.path, ".git", "t3new")))
      await git(t.path, ["clean", "-fdq"]);
    if (t.branch) await git(t.path, ["symbolic-ref", "HEAD", `refs/heads/${t.branch}`]);
    else await git(t.path, ["update-ref", "--no-deref", "HEAD", t.head]);
    if (t.index) await git(t.path, ["read-tree", t.index]);
    await git(t.path, ["update-index", "-q", "--refresh"], {}, true);
    if (fs.existsSync(`${from}/ignored${i}`))
      fs.cpSync(`${from}/ignored${i}`, t.path, { recursive: true, force: true });
  }
  for (const r of (await git(dir, ["for-each-ref", "--format=%(refname)", "refs/t3restore"]))
    .split("\n")
    .filter(Boolean))
    await git(dir, ["update-ref", "-d", r]);
  for (const r of Object.keys(w.refs))
    if (r.startsWith("refs/t3cloud/")) await git(dir, ["update-ref", "-d", r]);
  return w;
}
