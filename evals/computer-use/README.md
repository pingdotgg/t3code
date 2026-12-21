# Computer use bench

Measures how well an agent gets real desktop work done on macOS, Linux and Windows through a product's computer use: whether the task ends in the right state, how long it takes, how many tool and model calls it spends, how many tokens, and how often it takes the user's focus. T3 Code runs fully automatically. Any other product (Claude's or Codex's desktop apps, other agent apps) runs through the same tasks by hand, so the numbers compare like for like.

## What a task is

`tasks.ndjson` has one task per line: the app, a prompt, and three shell snippets. `setup` builds the starting state in a scratch folder (`$BENCH_DIR`, `~/.t3/scratch/computer-use-bench`, wiped before every sample), `check` exits 0 when the end state is right, and `cleanup` closes what the task opened. A task with an `answer` also needs that number in the agent's reply. Checks read files and app state, never the transcript, so every product is graded the same way.

Most tasks are ported from [macOSWorld](https://github.com/showlab/macOSWorld) (`source` names the original), keeping only those graded on real state: a check on which app is frontmost would fail an agent that correctly works in the background. Tasks marked `vmOnly` change system settings or touch Notes, Reminders and Contacts, which sync personal data, so they only run in a VM. The rest only touch the scratch folder and local apps, and nothing signs in, syncs, or sends anything. Add a task when a real run went badly or a kind of app is missing; give it a `kind` that names what it stresses.

## Run T3 Code

T3 Code (Beta) must be running with Computer Use on, because macOS grants Screen Recording and Accessibility to the app that started the driver. The runner starts its own server in `--out`, attaches it to that driver (`T3CODE_CUA_DRIVER_SOCKET`), sets the Computer Use default to `full` (protected apps stay blocked) so no approval prompt stops a run, and runs one thread per sample.

```sh
cd evals
pnpm computer-use --out runs/cub-opus                      # every task, Opus
node computer-use/run.ts --out runs/cub-sonnet --model claude-sonnet-5-5 --samples 3
node computer-use/run.ts --out runs/cub-calc --case calculator-arithmetic
```

The apps run in the background on your real desktop. Leave the Mac alone during a run if you want clean focus numbers.

## Run in a VM

Numbers you publish should come from a clean VM, not your own Mac. On Apple silicon:

```sh
brew install lume
lume pull macos-tahoe-cua:26.5.2 bench-base   # Cua's image: SIP off, SSH on, user lume/lume
lume clone bench-base cub && lume run cub --display none --detach
ssh-copy-id lume@<vm-ip>                       # the IP is in `lume ls`
computer-use/vm-setup.sh lume@<vm-ip> ~/Downloads/T3-Code-<version>-arm64.dmg
node computer-use/run.ts --vm lume@<vm-ip> --out runs/vm-opus
```

`vm-setup.sh` installs T3 Code, writes the macOS privacy grants T3 Code would hold (plus Automation for the SSH session that runs setup and checks), and starts T3 Code's driver. The runner forwards that driver's socket over SSH, so models and the server stay on the host while every click lands in the VM. Re-clone `bench-base` for a fresh start.

## Run on Linux

The Linux desktop is a Podman container: Xfce on Xvfb (X11), AT-SPI, and T3 Code's driver started the way T3 Code starts it on X11. Its tasks are in `tasks-linux.ndjson`, and `app` is the window's `WM_CLASS` class, which focus steals are counted by. Run the runner on the Linux host, where the agent's shell and Claude Code or Codex also run:

```sh
evals/computer-use/linux/setup.sh 0.83.0        # CUA_DRIVER_VERSION; rerun for a fresh desktop
node computer-use/run.ts --vm bench@127.0.0.1 --ssh-port 2222 --out runs/linux-opus
node computer-use/run.ts --vm bench@127.0.0.1 --ssh-port 2222 --provider codex --model gpt-6.1-sol --out runs/linux-sol
```

`--t3 <path>` runs a release build's `t3` (for example a preview's `t3-<version>-linux-x64/t3`) instead of this checkout's server, so a published build can be benched as shipped. Codex token counts come from its session files in `$CODEX_HOME` (default `~/.codex`).

## Run on Windows

Windows has no SSH route into the desktop: a process started over SSH lands in a session with no desktop, where computer use can't see or drive any window. So the whole runner runs on the Windows machine, in the logged-in user's session, and the server starts its own driver the way T3 Code does there. Its tasks are in `tasks-windows.ndjson`; `app` is the window's process name, and `|` separates the names Windows 11 and Windows Server use for the same app.

On a Windows machine with a user logged in at the desktop (an admin, over SSH), with a T3 Code release's `t3-<version>-win32-x64.zip` copied over:

```powershell
powershell -ExecutionPolicy Bypass -File computer-use\windows\provision.ps1 -T3Zip C:\bench\t3-<version>-win32-x64.zip
```

`provision.ps1` installs Node, Git for Windows and Claude Code, unpacks `t3`, and registers `cub-exec`, a scheduled task that runs `C:\bench\job.ps1` in the desktop session and writes `C:\bench\job.log`. Put the run in `job.ps1` (`node run.ts --t3 (Get-Content C:\bench\t3-path.txt) --out C:\bench\runs\opus`, with the provider's environment), then `Start-ScheduledTask cub-exec` and wait for the task to finish.

## Run another product

```sh
node computer-use/run.ts --arm manual --out runs/cub-claude-desktop
```

The runner prints each prompt and resets the scratch folder. Paste the prompt into the product, press Enter as you send it, and press Enter again when the agent says it is done (type its answer first if the task asks for one). The runner times it, watches the frontmost app, and runs the same check. Add `--vm lume@<vm-ip>` to grade it in the VM, with the product installed there (`lume run cub` opens a window onto the VM).

## What the results mean

`results.jsonl` has one row per sample and `summary.md` a table.

- **Pass**: setup worked, the check passed, the answer (if any) was right, the agent did not use the shell, and (for T3 Code) it used `computer_act` at least once. The prompt asks for the app's own interface; a shell `mv` would otherwise pass a Finder task, and a model can work out a calculator answer alone.
- **Time**: from sending the prompt to the reply, including model time.
- **computer_act / Other tools / Model calls**: round trips. Model calls dominate the time, so fewer and bigger batches are the main lever.
- **Tokens**: from Claude Code's transcript (cache read / cache write / output). Other providers and products don't report this yet.
- **Focus steals**: how many times the task's app came to the front. T3 Code delivers input in the background, so this should be 0.

A run costs roughly what its tokens say; one Opus sample of a short task reads about 200k cached tokens.
