# T3 Code + SRP __VERSION__ — unofficial fork build

This is an **unofficial, opt-in fork** of [T3 Code](https://github.com/pingdotgg/t3code)
(MIT), maintained by Marcus Frossard Teixeira. It is not affiliated with or
endorsed by T3 Tools. Download it if you want to try the SRP integration;
the upstream project is the place for the official app.

## What this fork adds

Native integration of the **SRP — Smart Repository Protocol**
([protocol repository](https://github.com/DevSmartSrp/smart-repository-protocol),
[case study](https://github.com/DevSmartSrp/t3code/blob/main/SRP-CASE-STUDY.md)):
the repository declares its contracts, consumers, unknowns and approval
limits in `.srp/`, and T3 works under that declaration.

- Generator engine: collects repository evidence and proposes a `.srp/`
  declaration, generated with the AI already configured in T3; nothing is
  written without human approval.
- Process gates in agent context: consult the declaration before acting;
  no completion claim without fresh verification evidence.
- SRP panel and generator thread in the app; contract preflight warnings
  on checkpoint diffs (warning only, never a block).
- Devin command host (cloud API and SSH hosts) under the same SRP gate;
  connecting a Devin account requires your own keys in Settings.

## Unsigned builds — read before installing

These installers are **not code-signed or notarized**. Your OS will warn
you the first time; that warning is expected for this fork.

- **macOS (.dmg, Apple Silicon):** open the DMG, drag the app to
  Applications, then right-click the app → **Open** → **Open** again.
  If macOS still refuses, run
  `xattr -dr com.apple.quarantine /Applications/T3\ Code.app` in Terminal
  and open it normally.
- **Windows (.exe):** SmartScreen will show "Windows protected your PC".
  Click **More info** → **Run anyway**.
- **Linux (.AppImage):** `chmod +x` the file and run it.

## Honest limits

- Demonstration build: the comparative proof (T3 pure × T3+SRP) is a
  single run per task with a cheap model — evidence, not general
  validation.
- Devin connection is implemented but needs your own Devin account keys;
  SSH hosts are unverified against a real host.
- No auto-update channel for this fork; download new builds from this
  releases page.

Credit: SRP by Marcus Frossard Teixeira (CC BY 4.0 / Apache-2.0 as in the
protocol repository). T3 Code itself remains MIT, © its authors.
