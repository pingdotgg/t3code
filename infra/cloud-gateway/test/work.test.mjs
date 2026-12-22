// Break a checkout in every way we claim to carry, save it, restore it elsewhere, compare.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { save, restore } from "../vm/work.mjs";
import { kindOf } from "../vm/rules.mjs";
const T = fs.mkdtempSync(path.join(os.tmpdir(), "work-")),
  sh = (cwd, c) =>
    execFileSync("bash", ["-ec", c], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "a",
        GIT_AUTHOR_EMAIL: "a@a",
        GIT_COMMITTER_NAME: "a",
        GIT_COMMITTER_EMAIL: "a@a",
      },
    });
const clone = async (url, dir) => sh(T, `git clone -q "${url}" "${dir}"`);
const look = (d) =>
  sh(
    d,
    `git status --porcelain=v1 -uall; echo --; git log --oneline --branches --not --remotes --format=%H%s -- . ':!nothing' | grep -v 'files$\\|index$' | sort || true; echo --; git branch --format='%(refname) %(objectname) %(upstream)'; echo --; git diff --cached; echo --; git diff; echo --; git stash list --format=%gs; echo --; find . -path ./.git -prune -o -type f -printf '%p %m ' -exec sha1sum {} \\; | sort`,
  );
test("a messy checkout comes back the same", async () => {
  sh(
    T,
    `git init -q --bare remote.git; git clone -q remote.git seed 2>/dev/null; cd seed; printf 'node_modules\\n.env\\ndist/\\n' > .gitignore; for i in 1 2 3 4; do seq $i 40 > f$i.txt; done; mkdir -p src; echo x > "src/a b.txt"; git add -A; git commit -qm base; git push -q origin HEAD:main; git --git-dir=../remote.git symbolic-ref HEAD refs/heads/main`,
  );
  const slot = path.join(T, "slot/project");
  fs.mkdirSync(path.dirname(slot));
  await clone(`${T}/remote.git`, slot);
  sh(
    slot,
    `git config user.name me; git checkout -qb work; echo one >> f1.txt; git commit -qam 'unpushed commit'; git branch side; echo st0 >> f2.txt; git stash -q; echo st >> f2.txt; git stash push -q -m 'my note'; echo staged >> f2.txt; git add f2.txt; echo unstaged >> f2.txt; echo un >> f3.txt; rm f4.txt; echo new > "untracked é.txt"; chmod +x "untracked é.txt"; ln -s f1.txt link; echo SECRET=1 > .env; mkdir -p node_modules/x dist; echo big > node_modules/x/i.js; echo d > dist/o.js; git worktree add -q ../wt -b feature; cd ../wt; echo wt >> f1.txt; echo wtnew > n.txt; git add n.txt`,
  );
  const before = [look(slot), look(path.join(T, "slot/wt"))],
    out = path.join(T, "out"),
    key = await save(slot, out);
  assert.equal(await save(slot, path.join(T, "out2")), key, "same work, same key");
  assert.deepEqual([look(slot), look(path.join(T, "slot/wt"))], before, "saving changes nothing");
  fs.rmSync(path.join(T, "slot"), { recursive: true });
  fs.mkdirSync(path.join(T, "slot"));
  await restore(slot, out, clone);
  const drop = (s) =>
    s
      .split("\n")
      .filter((l) => !/node_modules|dist\/o/.test(l))
      .join("\n");
  assert.equal(look(slot), drop(before[0]));
  assert.equal(look(path.join(T, "slot/wt")), drop(before[1]));
  assert.ok(fs.statSync(`${out}/work.bundle`).size < 5000, "only unpushed work is copied");
  // Restoring over an older local folder must also win.
  sh(slot, `echo junk > junk.txt; echo zzz >> f3.txt; git checkout -q -f side`);
  await restore(slot, out, clone);
  assert.equal(look(slot), drop(before[0]));
});
test("a repo with no remote, and a folder that is not a repo", async () => {
  const d = path.join(T, "solo");
  sh(T, `mkdir solo; cd solo; git init -q; echo 1 > a; git add a; git commit -qm one; echo 2 > b`);
  const b = look(d),
    out = path.join(T, "o3");
  await save(d, out);
  fs.rmSync(d, { recursive: true });
  await restore(d, out, clone);
  assert.equal(look(d), b);
  fs.mkdirSync(path.join(T, "plain"));
  assert.equal(await save(path.join(T, "plain"), path.join(T, "o4")), null);
});
test("kinds", () => {
  const b = (c) => kindOf("Bash", { command: c });
  for (const c of [
    "ls -la",
    "git status && git diff",
    "cat a | grep b",
    "cd x && rg foo",
    "git log --oneline 2>/dev/null | head -5",
    "sed -n 1,5p a",
  ])
    assert.equal(b(c), "read", c);
  for (const c of [
    'git add -A && git commit -m "x; y"',
    "mkdir -p a && touch a/b",
    "npm test 2>&1 | tail -20",
    "npm ci && npm run build",
  ])
    assert.equal(b(c), "local", c);
  for (const c of [
    "git push",
    "npm publish",
    "npm run deploy",
    "npm test && git push",
    "ls; curl x",
    "echo $(rm -rf a)",
    "cat a > b",
    "ls | xargs rm",
    "find . -delete",
    "git commit --amend",
    "echo hi & curl x",
    "sed -i s/a/b/ f",
    "cat a || curl b",
    "echo `curl x`",
    "ls\ncurl x",
  ])
    assert.equal(b(c), "outside", c);
  assert.equal(kindOf("mcp__mail__send", {}), "outside");
  assert.equal(kindOf("Edit", {}), "local");
  assert.equal(kindOf("Read", {}), "read");
});
