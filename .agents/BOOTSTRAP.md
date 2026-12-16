# Bootstrap: finish setting up Invincible in this repository

You (the agent) were asked to install Invincible. The installer copied the kit into `.agents/`; these
steps make it real for this repository. Work through them in order, use evidence from the
repository for every value, and stop to ask where a step says so. Read `.agents/STANDARD.md` first:
its rules apply from step 1.

## 1. Check the toolchain

Run `./.agents/bin/eng doctor`. Note which scanners (gitleaks, semgrep, osv-scanner, actionlint) are
missing; do not install system tools without asking, but tell the user which ones the full profile
needs.

## 2. Make the gate real

Open `.agents/engineering.json`. The installer guessed `fast` and `full` commands from the build files.

- Confirm each command exists in the build files or CI; replace guesses with the repository's real
  lint, typecheck, test and build commands. Never invent one.
- Run `./.agents/bin/eng verify --profile fast`. If it fails, record whether the failure was already
  there (a pre-existing failure the user should know about) or comes from a wrong command (fix the
  command). Do not edit tests or loosen checks to get green.
- For Apple projects the commands are `./.agents/bin/eng apple test --platform <p>`; run each once.
  When the Xcode project or package is not at the repository root, pass `--project <path>.xcodeproj`
  or `--workspace <path>.xcworkspace`, or keep the repository's own commands (for example
  `swift test --package-path <dir>`).

## 3. Fill the charter

`AGENTS.md` is the repository's charter. Replace each TODO with a fact you can point to (README,
manifests, CI, docs, code) or `TBD`. Do not invent owners, budgets, platforms or policies. Keep
existing content; the installer only appended a marked section. List the TBDs for the user: threat
model, data ownership and release approvals must be answered by a person before shipping.

## 4. Map the code

Run `./.agents/bin/eng map --tokens 2048` and `./.agents/bin/eng detect`. Use them to fill the
repository map and invariants in `AGENTS.md`, and to name the skills in `.agents/skills/` that fit this
stack (for example `apple-platforms`, `android-platform`, `web-platform`, `backend-services`).

## 5. Check the agent wiring

If the repository formats or lints JSON or Markdown, run its formatter on the files the installer
wrote (`.claude/settings.json`, `.gemini/settings.json`, `.codex/hooks.json`, `CLAUDE.md`) before the
gate: the installer cannot know the house style, and a lint failure there is yours to fix, not a
reason to loosen the linter.

The installer wired the agents it found (`--agents`). Confirm the files it reported exist
(`CLAUDE.md`, `.claude/settings.json`, `.codex/hooks.json`, `.gemini/settings.json`, ...). Tell the user
that two agents ignore a repository's hooks until it is trusted: Codex needs two separate approvals.
It ignores project-local configuration (including `.codex/hooks.json`) until the project is trusted
(`codex exec --trust`). Even then it skips each hook until that exact hook is trusted, which is done
with `/hooks` in the interactive CLI. Project trust alone is not enough: in a live check, Codex ran
`git add -A` with no warning. Also, and Gemini CLI restricts untrusted folders (it overrides the approval mode there), so they should
trust the folder for its hooks to apply reliably.

## 6. Record the baseline

Run `./.agents/bin/eng verify --profile full` if the scanners are installed, otherwise the fast
profile, and `./.agents/bin/eng evidence fresh`. Report: the evidence id and verdict, pre-existing
failures, skipped or blocked checks, and the TBDs from step 3.

## 7. Offer, don't assume

Ask before any of these, each separately:

- committing the setup (stage explicit paths only: `.agents/`, `AGENTS.md`, `CLAUDE.md`, agent config
  files; never `git add -A`);
- adding CI (`./.agents/bin/eng init --ci` writes `.github/workflows/agent-verify.yml`; review its
  toolchain step for this stack);
- installing missing scanners or simulator runtimes.

When every step is done or explicitly deferred, the repository is ready: every later task follows
`.agents/STANDARD.md`, and the stop gate keeps the evidence honest.
