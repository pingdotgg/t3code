# Rename to Dum-E Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename navcode / T3 Code to Dum-E everywhere, without changing behaviour.

**Architecture:** Hand-edit the few places a text replace would get wrong, then run one ordered, self-checking rename script over tracked files and paths. Fix what type checks and tests find, add placeholder branding, then rename the GitHub repo and local folder last.

**Tech Stack:** Node 26.15.1, pnpm 12.26.0, Vite+ (`vp`), TypeScript, Effect, Electron, Rust helpers in `native/`.

**Spec:** the decisions agreed in chat on 2026-12-30, recorded in Global Constraints. Roadmap: [PLAN.md](../../../PLAN.md).

## Global Constraints

| What                              | New name                                 |
| --------------------------------- | ---------------------------------------- |
| App name in prose and UI          | `Dum-E`                                  |
| GitHub repo, local folder         | `prnvtripathi/dum-e`, `dum-e`            |
| CLI, server npm package           | `dume`                                   |
| Packages                          | `@dume/*`                                |
| Data folder, worktree dev state   | `~/.dume`, `<worktree>/.dume`            |
| Environment variables             | `DUME_*`                                 |
| Project file                      | `dume.json`                              |
| URL schemes                       | `dume://`, `dume-thread://`              |
| Desktop app id                    | `com.dume.app` (dev: `com.dume.app.dev`) |
| Linux desktop entry, D-Bus prefix | `com.dume.App`                           |
| Background service                | `dume.service`, `com.dume.service`       |
| MCP server and tools              | `dume`, `dume_thread_read` and so on     |
| Identifiers                       | `DumeX`, `dumeX`, `DUME_X`               |

- One PR. No compatibility aliases, no reading of `~/.navcode`, no data migration.
- `LICENSE`, `TRADEMARK.md`, `third-party-licenses/` and `patches/` stay byte-identical. The README keeps its "unofficial fork of T3 Code" statement.
- References to upstream (`pingdotgg/t3code`) in comments and test data stay.
- Never point the app at a domain we do not own. Where a host is needed, use the reserved `dume.invalid`.
- Placeholder branding only. No T3 logo may remain in anything we ship.
- This Mac has 16 GB of RAM. Never run a repo-wide `vp run check` locally (about 12 GB); check by path and let CI run the whole.
- Do not push, open a PR, merge, rename the repo or move the folder without the user's go-ahead at that step.

## Review Focus

1. **Linux AppImage:** its mount folder uses the first six characters of the file name, so `/tmp/.mount_T3-Cod*` becomes `/tmp/.mount_Dum-E-*`. If the cleanup pattern misses it, agents inherit a dead `PATH` entry. Pinned in Task 3.
2. **Thread links:** links move from `app.t3.codes` to `app.dume.invalid`. Copy, paste and open must still work with that reserved host. Pinned in Task 3.
3. **Existing `~/.navcode`:** the renamed app must create `~/.dume` and leave the old folder untouched. Pinned in Task 3.
4. **Paths with spaces:** "T3 Code" had a space, so tests using it also proved quoting. "Dum-E" has none. Pinned in Task 3.
5. **Agent tools:** the UI and permission rules must recognise `mcp__dume__dume_*` as the app's own tools in both Claude's and Codex's spelling. Pinned in Task 3.

## Setup for every task

`vp` is a project dependency and is not installed globally here. If Node 26.15.1 and pnpm 12.26.0 are missing, install them into a scratch folder, not globally:

```bash
npm i --prefix "$TOOLS" node@26.15.1 pnpm@12.26.0
export PATH="$TOOLS/node_modules/.bin:$PWD/node_modules/.bin:$PATH"
```

Then run `pnpm install --frozen-lockfile`. CI on `main` was green at `aaac4f251d`, the base for this branch.

---

### Task 1: Rename script

**Files:**

- Create: `scripts/rename-to-dume.mjs` (temporary, deleted in Task 6)

**Interfaces:**

- Produces: `node scripts/rename-to-dume.mjs --self-test | --dry-run | --write | --check`. `--write` edits file contents and moves paths with `git mv`. `--check` lists old names that remain and exits 1 if any are not allowed.

- [ ] **Step 1: Write the self-test cases**

| Input                                                                                              | Output                                          |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `mcp__t3-code__t3_thread_read`                                                                     | `mcp__dume__dume_thread_read`                   |
| `T3.workflow`                                                                                      | `Dume.workflow`                                 |
| `T3ProjectFile t3Home hasT3Mcp T3CODE_HOME`                                                        | `DumeProjectFile dumeHome hasDumeMcp DUME_HOME` |
| `refs/t3/x ~/.t3/x ~/.navcode/x bin/t3.cmd`                                                        | `refs/dume/x ~/.dume/x ~/.dume/x bin/dume.cmd`  |
| `com.t3tools.T3Code.desktop com.t3tools.t3code`                                                    | `com.dume.App.desktop com.dume.app`             |
| `T3 Code (Nightly)`, `T3’s`                                                                        | `Dum-E (Nightly)`, `Dum-E’s`                    |
| `/tmp/.mount_T3-Codold123`                                                                         | `/tmp/.mount_Dum-E-old123`                      |
| `urn%3At3%3Aparams`, `urn:t3:params`                                                               | `urn%3Adume%3Aparams`, `urn:dume:params`        |
| `raw.githubusercontent.com/prnvtripathi/navcode/main/apps/server/src/provider/model-manifest.json` | same path under `prnvtripathi/dum-e`            |
| `github.com/pingdotgg/t3code/pull/1`, `getUint32`, `uint32_t`, `attempt3`, `T3 Tools`              | unchanged                                       |
| any 60+ character base64 run                                                                       | unchanged                                       |

- [ ] **Step 2: Run `node scripts/rename-to-dume.mjs --self-test`.** Expected: FAIL, script not implemented.

- [ ] **Step 3: Implement it with exactly these rules**

Read `git ls-files -z`. Skip symlinks, binary files (a NUL byte in the first 8,000), itself and:

```js
const SKIP =
  /^(\.repos\/|patches\/|third-party-licenses\/|apps\/web\/deps\/|apps\/desktop\/resources\/dmg\/|docs\/superpowers\/|LICENSE$|TRADEMARK\.md$|README\.md$|PLAN\.md$|pnpm-lock\.yaml$|scripts\/rename-to-dume\.mjs$)/;
```

Mask every `KEEP` match, apply `RULES` in order, then unmask. Apply the same function to paths.

```js
const KEEP =
  /(?<![A-Za-z0-9+/])(?![A-Za-z0-9+/]*(?:t3tools|t3code|navcode))[A-Za-z0-9+/]{60,}|t3\.(?:chat|gg|tools)|T3 (?:Connect|Chat|Tools)|(?:github\.com[/:]|raw\.githubusercontent\.com\/|(?<![\w-]))(?:pingdotgg|t3tools)\/t3code(?![\w-])/g;

const RULES = [
  [/%3At3%3A/g, "%3Adume%3A"],
  [/T3%20Code/g, "Dum-E"],
  [/Namespace T3\b/g, "Namespace Dume"], // PowerShell: a hyphen is not a valid namespace
  [/\[T3\.Env\]/g, "[Dume.Env]"],
  [/\/com\/t3tools\//g, "/com/dume/"],
  [/mount_T3-(?:Cod)?/g, "mount_Dum-E-"],
  [/mount_T3(?=[a-z/])/g, "mount_Dum-E"],
  [/t3dev(?![a-z])/g, "dumeDev"],
  [/__t3(?=(?:[a-z]|ok)(?![a-z]))/g, "__dume_"],
  [/prnvtripathi\/navcode/g, "prnvtripathi/dum-e"],
  [/com\.t3tools\.T3Code/g, "com.dume.App"],
  [/com\.t3tools\.t3code/g, "com.dume.app"],
  [/com\.t3tools(?!\w)/g, "com.dume"],
  [/com\.navcode\.service/g, "com.dume.service"],
  [/snap-shot@t3\.codes/g, "snap-shot@dume"],
  [/app\.t3\.codes/g, "app.dume.invalid"],
  [/(?<![\w.])t3\.codes/g, "dume.invalid"],
  [/@t3tools\//g, "@dume/"],
  [/T3CODE_/g, "DUME_"],
  [/T3-Code/g, "Dum-E"],
  [/T3 Code/g, "Dum-E"],
  [/t3[-_]code(?![a-z])/g, "dume"],
  [/T3Code/g, "Dume"],
  [/t3Code/g, "dume"],
  [/t3code/g, "dume"],
  [/\.navcode/g, ".dume"],
  [/navcode/g, "dume"],
  [/(?<![A-Za-z0-9])T3(?=_)/g, "DUME"],
  [/(?<![A-Za-z0-9_$])T3(?=\.[a-z])/g, "Dume"],
  [/(?<![A-Za-z0-9_$])T3(?![A-Za-z0-9_])/g, "Dum-E"],
  [/(?<![A-Z0-9])T3(?=[A-Z][a-z])/g, "Dume"],
  [/(?<=[a-z])T3(?![A-Za-z0-9])/g, "Dume"],
  [/(?<![A-Za-z0-9])t3(?![0-9a-z])/g, "dume"],
];
```

`--check` masks `KEEP`, then reports `t3`, `T3` and `navcode` (any case) outside an allowlist held in the script. Each allowlist entry has a comment saying why it is safe. Seed it with: `u?int32` and `float32` in any case, recorded provider ids (`evt_*`, `msg_*`), `attempt3*`, `edit3_*`, `greet3*`, `Digit3`, `ext3`, `fusermount3`, `out32`, Ghostty `VT3xx` constants, and sample `t3tools/*` repos in tests. Rename short leftovers such as `t3u-`, `FAKE_T3`, `T3SECRET` and `t3template` by hand in Task 3 instead of allowlisting them.

`--write` must fail before changing anything if two paths map to one target or a target already exists.

- [ ] **Step 4: Run `--self-test`, then `--dry-run`.** Expected: PASS, then about 4,700 files, 28,800 lines and 109 paths, with no path conflicts. This matches the in-memory dry run made for this plan.

- [ ] **Step 5: Commit** `chore: add the Dum-E rename script`

---

### Task 2: Hand edits the script cannot make

**Files:**

- Delete: `packaging/aur/`, `scripts/aur-release.test.ts` (they publish upstream's AppImages, and their workflow is gone)
- Delete: `apps/web/public/.well-known/apple-app-site-association.json`, `apps/web/public/.well-known/assetlinks.json` (they name upstream's mobile apps)
- Modify: `packages/shared/src/themePalettes.ts` and every `T3_CHAT_THEME` / `t3-chat` user in `apps/web`
- Modify: `scripts/scenarios/t3.ts:60`, `packages/shared/src/hostedApp.ts`, `packages/contracts/src/t3ProjectFile.ts`, `t3.json`, `docs/user/t3-json.md`
- Modify: `apps/desktop/src/window/DesktopFrontendPages.ts:13,40`, `scripts/build-desktop-artifact.ts:2841,4097,4098`, `apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml:9`

**Interfaces:**

- Produces: `BLOSSOM_THEME` (`id: "blossom"`, `label: "Blossom"`), and scenario type `DumeApp` in place of `T3`.

- [ ] **Step 1: Delete the four stale items.** Search for remaining references to each and remove them.
- [ ] **Step 2: Rename the T3 Chat theme.** `T3_CHAT_THEME` → `BLOSSOM_THEME`, id `t3-chat` → `blossom`, label → `Blossom`. Delete the `t3-chat-dark` legacy id from `apps/web/index.html`, `apps/web/src/themePalette.ts` and `packages/shared/src/themePalettes.ts`, along with its test cases, since there are no old settings to convert.
- [ ] **Step 3: Rename `interface T3 extends T3State` to `DumeApp`** and update its users. `Dum-E` is not a valid identifier.
- [ ] **Step 4: Replace links to upstream's services.**
  - `TERMS` → `https://github.com/prnvtripathi/navcode/blob/main/LICENSE` (the script renames the repo).
  - Liability text → `Use at your own risk. This software comes with no warranty.`
  - Package homepage → `https://github.com/prnvtripathi/navcode`; maintainer → `Dum-E <noreply@dume.invalid>`; author and metainfo developer name → `Dum-E`.
  - Remove `$schema` from `t3.json` and its docs example. Delete `T3_PROJECT_FILE_SCHEMA_URL`; describe the field as `URL of the JSON Schema for this file.` Keep the optional field so files that have it still load.
  - `hostedApp.ts` comment → `Link format only. The reserved .invalid host never resolves, so links open in the app and nowhere else.`
- [ ] **Step 5: Test.** Run `vp test run src/themeBoot.test.ts src/themePalette.test.ts` in `apps/web` and `vp test run src/t3ProjectFile.test.ts` in `packages/shared`, together. Expected: PASS.
- [ ] **Step 6: Commit** `refactor: drop upstream-only packaging, theme name and service links`

---

### Task 3: Run the rename

**Files:**

- Modify: about 4,700 tracked files; 109 paths move, including `oxlint-plugin-t3code/` → `oxlint-plugin-dume/`, `t3.json` → `dume.json`, `skills/t3-workflows/` → `skills/dume-workflows/` and `.agents/skills/test-t3-app/` → `.agents/skills/test-dume-app/`
- Test: `apps/desktop/src/shell/DesktopShellEnvironment.test.ts`, `packages/shared/src/threadLinks.test.ts`, `apps/desktop/src/app/DesktopEnvironment.test.ts`, `packages/shared/src/dumeMcpToolPresentation.test.ts`

**Interfaces:**

- Consumes: the script from Task 1.
- Produces: every new name in Global Constraints.

- [ ] **Step 1: Run `node scripts/rename-to-dume.mjs --write`, and commit only its output** as `refactor!: rename T3 Code and navcode to Dum-E`. Keeping it alone lets a reviewer reproduce it. This commit may not build.
- [ ] **Step 2: Refresh derived files.** Run `pnpm install --lockfile-only`, then `pnpm install`. Run `cargo metadata --format-version 1` for each `native/*/Cargo.toml` so each `Cargo.lock` picks up the new crate name. Expected: lockfile diffs contain only name changes, never version changes.
- [ ] **Step 3: Regenerate and format.** Run `vp run --filter @dume/source-control-github generate`, `vp run html-render:generate`, then `vp fmt` (the new scope sorts differently in imports).
- [ ] **Step 4: Check one area at a time,** never two at once: `vp run check apps/server`, then `apps/web`, `apps/desktop`, `packages`, `scripts evals oxlint-plugin-dume`. Fix the cause in source. Expected: clean.
- [ ] **Step 5: Review merged names.** These pairs became one name; confirm each still means one thing:
  - `T3_PROJECT_ROOT` (`TaskFolders.ts`) and `T3CODE_PROJECT_ROOT` (`projectScripts.ts`): both are the project folder.
  - `T3_RELEASE_BASE_URL` and `T3CODE_RELEASE_BASE_URL`: in `packages/ssh/src/tunnel.ts` the script's own shell variable now shares a name with the user's setting. Rename the shell variable to `DUME_ARCHIVE_BASE_URL`.
  - `T3_HOME` (test constant) and `T3CODE_HOME` (setting).
- [ ] **Step 6: Add or extend the Review Focus tests**

```ts
// DesktopShellEnvironment.test.ts: both mount entries are dropped, the unrelated one stays
PATH "/tmp/.mount_Dum-E-old123/usr/bin:/tmp/.mount_Other123/usr/bin" -> "/tmp/.mount_Other123/usr/bin"

// threadLinks.test.ts: a copied link parses back to the same thread
hostedThreadLink(ref) === "https://app.dume.invalid/threads/there/t1"; parsing it returns ref

// DesktopEnvironment.test.ts: production.stateDir with home "/Users/alice"
"/Users/alice/.dume/userdata" // and nothing resolves to ".navcode"

// dumeMcpToolPresentation.test.ts: resolves to the thread_read presentation
"mcp__dume__dume_thread_read" // plus the Codex spelling the existing test covers
```

For paths with spaces, find each test that used `T3 Code` as a folder or app path to prove quoting (start with `git grep -n "Dum-E" -- '*DesktopCliShim*' '*DesktopLinuxUrlHandler*' '*externalLauncher*'`) and change that folder to `Dum-E (Nightly)`.

- [ ] **Step 7: Run the suites.** The parts are independent, but each server shard is heavy, so run at most two at once: `vp test run --shard=N/4` for N = 1 to 4 in `apps/server`; `vp test run` in `apps/web` and in `apps/desktop`; `vp run --parallel --concurrency-limit 4 --filter './packages/*' --filter @dume/scripts test`; `cargo test --locked --manifest-path native/resource-monitor/Cargo.toml`. Expected: PASS. A byte-budget failure may be accepted only if names alone explain the difference; say so in the commit.
- [ ] **Step 8: Run `node scripts/rename-to-dume.mjs --check`.** Expected: exit 0.
- [ ] **Step 9: Commit** `fix: finish the Dum-E rename in generated files and tests`

---

### Task 4: Placeholder branding

**Files:**

- Create: `scripts/generate-placeholder-icons.ts`
- Rename: `apps/web/src/components/DumeWordmark.tsx`, `dumeWordmarkPath.ts` and `DumeAppIcon.tsx` already moved in Task 3; replace their contents
- Rename: `assets/prod/dume-black-*` → `assets/prod/black-*`, and update `scripts/lib/brand-assets.ts`
- Delete: `assets/{prod,nightly}/Assets.car`, `assets/{dev,nightly,prod}/app-icon.icon/`, `scripts/export-brand-icons.ts`, and the `icons:export` and `icons:check` scripts
- Modify: `scripts/build-desktop-artifact.ts:2745-2759`, `apps/web/src/components/sidebar/SidebarChrome.tsx`, `apps/web/src/components/ui/standalone-page.tsx`, `apps/desktop/resources/dmg/*.svg`, `assets/prod/logo.svg`, `assets/README.md`

**Interfaces:**

- Produces: `DUME_WORDMARK_PATH`, drawn in `viewBox="0 0 64 64"`, and `vp run icons:placeholder`.

- [ ] **Step 1: Set the mark.** A plain "D", used everywhere the T3 mark was:

```ts
export const DUME_WORDMARK_PATH = "M12 8H32A24 24 0 0 1 32 56H12ZM24 20V44H32A12 12 0 0 0 32 20Z";
```

- [ ] **Step 2: Write the icon generator.** It draws that shape in white on a rounded square, with no new dependency: compute pixel coverage directly, write PNG through `node:zlib`, and use `encodePngIco` for `.ico`. Backgrounds: dev `#2563eb`, nightly `#7c3aed`, prod `#161616`. It writes every PNG and ICO in `BRAND_ASSET_PATHS` at its current size, and copies the dev web set to `apps/web/public`. macOS icons keep the 824×824 body inset 100 px.
- [ ] **Step 3: Generate, then open one icon per channel and look at it.** Expected: a readable "D", correct dimensions, no T3 mark.
- [ ] **Step 4: Fix the split names.** The sidebar and standalone page show the mark followed by the word `Code`. Show the mark followed by `Dum-E`, with the mark `aria-hidden`. Replace the T3 mark in both DMG backgrounds, including any embedded image that shows it.
- [ ] **Step 5: Stop shipping `Assets.car`.** Remove its `extraResources` entry and `CFBundleIconName`. macOS 26 may show the icon on a grey tile until the real logo lands; PLAN.md tracks that.
- [ ] **Step 6: Rewrite `assets/README.md`** to cover only the generator and what the real logo must restore.
- [ ] **Step 7: Run** `vp run check scripts assets apps/web/src/components` and the scripts and web tests. Expected: PASS.
- [ ] **Step 8: Commit** `feat: use placeholder Dum-E branding`

---

### Task 5: Documentation

**Files:**

- Modify: `README.md`, `AGENTS.md`, `SECURITY.md`, `docs/**`, `.agents/skills/**`, `skills/dume-workflows/SKILL.md`, `evals/**/*.md`

- [ ] **Step 1: README.** Title `Dum-E`. Keep the unofficial-fork statement, the link to `pingdotgg/t3code` and the trademark sentence.
- [ ] **Step 2: AGENTS.md.** Describe Dum-E as a personal fork of T3 Code. Delete the sentences the script made untrue: "over 500,000 users who love", the roadmap claim, and "Most contributions will come from". Replace "A Rust rewrite is a later phase" with a link to PLAN.md, and allow PLAN.md as the one plan kept in the repo.
- [ ] **Step 3: Read every changed file in `docs/` and the skills.** Fix sentences that now claim upstream's history, services or install commands as ours. `docs/operations/00_development.md` must clone `prnvtripathi/dum-e`.
- [ ] **Step 4: Check links.** Every relative Markdown link in changed files must resolve. Expected: none broken.
- [ ] **Step 5: Commit** `docs: describe the project as Dum-E`

---

### Task 6: Prove it works

- [ ] **Step 1: Build.** `vp run build:desktop`. Expected: exit 0, with `apps/server/dist` and `apps/desktop/dist-electron` present.
- [ ] **Step 2: Check the CLI.** `node apps/server/dist/bin.mjs --help`. Expected: usage says `dume`, and no output contains `t3` or `navcode`.
- [ ] **Step 3: Check a fresh home.** Run the built server with `HOME` set to a scratch folder holding `.navcode/marker`. Expected: `.dume/userdata` appears, `.navcode` holds only `marker`, and it is unchanged.
- [ ] **Step 4: Check the service definition through tests, without installing it.** `vp test run src/cloud/bootService.test.ts` in `apps/server`. Expected: PASS with `dume.service` and `com.dume.service`.
- [ ] **Step 5: Walk the web app** using the `test-dume-app` skill and Replay (dev). Pair, open a project, run `showcase`, answer its approval, copy a thread link and paste it into a composer, switch to the Blossom theme, open Settings and the command palette. Expected: all work, no old name on screen, no console errors.
- [ ] **Step 6: Walk the desktop app** with `vp run dev:desktop`. Expected: window title, menu, About and dock icon show Dum-E, and a `dume://` link opens the app.
- [ ] **Step 7: Evals (ask first; they cost money).** The tool names models see have changed, and AGENTS.md asks for the relevant eval. Offer one case with one sample: `pnpm mcp-tool-use --case review-round-uses-thread-send --samples 1 --out runs/rename` from `evals/`. If the user declines, say in the PR that it was not run.
- [ ] **Step 8: Final gate.** Run `--check` once more (exit 0), save its allowlist for the PR text, then delete `scripts/rename-to-dume.mjs`.
- [ ] **Step 9: Run `vp run check:changed` only if memory allows;** nearly every file changed, so CI is the real check. Commit `chore: remove the rename script`

---

### Task 7: Pull request

- [ ] **Step 1: Ask the user for the go-ahead to push and open the PR.**
- [ ] **Step 2: Open it against the fork.** In this checkout `gh` defaults to upstream, so always name the repo: `gh pr create -R prnvtripathi/navcode --base main`. Title: `refactor!: rename to Dum-E`. Follow the PR template, with before and after screenshots. Tell reviewers which commit is script output.
- [ ] **Step 3: Get CI green,** including all four server shards, web, desktop, packages and the resource monitor.
- [ ] **Step 4: Build the release files without publishing.** Run the Release workflow by hand on the branch (`gh workflow run release.yml -R prnvtripathi/navcode --ref <branch>`). A manual run publishes nothing. Expected: every platform builds, with files named `Dum-E-*`.

---

### Task 8: Switch over

Each step changes something outside the branch. Ask before Steps 1, 2 and 4.

- [ ] **Step 1: Rename the GitHub repo just before merging.** The renamed code downloads its model list, installers and updates from `prnvtripathi/dum-e`, so that address must exist first.

```bash
gh repo rename dum-e -R prnvtripathi/navcode --yes
```

Then `git remote set-url origin https://github.com/prnvtripathi/dum-e.git`, remove the `upstream` remote, and run `gh repo set-default prnvtripathi/dum-e`. Expected: `gh repo view --json nameWithOwner` prints `prnvtripathi/dum-e`.

- [ ] **Step 2: Merge the PR.** Then confirm `https://raw.githubusercontent.com/prnvtripathi/dum-e/main/apps/server/src/provider/model-manifest.json` returns 200.
- [ ] **Step 3: Prepare the folder.** Ask the user to close every other session, terminal and editor using it. Run `git worktree list` and `git status --short` in each worktree. Stop if any has uncommitted work. The user should also run `t3 service uninstall` with the old CLI on any machine where navcode's service is installed.
- [ ] **Step 4: Move the folder as the last action of a turn.** From the parent folder, stopping at the first failure:

```bash
cd /Users/pranavtripathi/Documents/Projects && test ! -e dum-e && mv navcode dum-e && git -C dum-e worktree repair dum-e/.claude/worktrees/*
```

Then:

- Copy, do not move, Claude's memory to the new path's folder: `~/.claude/projects/-Users-pranavtripathi-Documents-Projects-navcode/memory` → `~/.claude/projects/-Users-pranavtripathi-Documents-Projects-dum-e/memory`. Old transcripts stay under the old name.
- Each worktree's `core.hooksPath` holds the old absolute path. Update it to `/Users/pranavtripathi/Documents/Projects/dum-e/.vite-hooks/_`.
- Move this session with `change_directory` to the new path. This is untested. If it fails, the folder is still fine: open a new session in `dum-e`.
- [ ] **Step 5: Verify from the new folder.** `git status`, `git fetch` and `git worktree list` succeed with no `navcode` paths, `pnpm install --frozen-lockfile` succeeds, and `vp run dev` starts.
- [ ] **Step 6: Update the saved project memory** to say Dum-E, and delete this plan file in the next PR.

**Undo:** before the merge, close the PR. After it, revert the merge commit and run `gh repo rename navcode -R prnvtripathi/dum-e`. The folder moves back with the same `mv` and `worktree repair`.
