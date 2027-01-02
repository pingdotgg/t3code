# Mobile experiments

`vp run mobile:experiment` answers one question: does commit B make the mobile app faster than commit A on this phone? It builds both, alternates them on the phone, checks every run, and stops when the answer is clear. "Not enough evidence" is a real answer. Do not turn it into a win.

```sh
# 5 test machines on this computer, one of them slow. Needs no account.
vp run mobile:experiment run --a origin/main --b HEAD --device <id> --hosts 5 --delay 40,40,40,40,200

# The machines the phone is signed in to
vp run mobile:experiment run --a origin/main --b . --device <id> --scenario resume
```

`.` is the working tree with uncommitted changes. To compare two code paths of one commit, read `globalThis.__t3Experiment?.variant` in throwaway code and pass `--a .:off --b .:on`. Run the command without arguments for every option.

## Scenarios

- **cold** ends the app and starts it. Times count from the start of the process, so the launcher's animation is not in them.
- **expired** is a cold launch whose saved tokens all read as expired, as after an hour away. The app renews them for real.
- **thread** is a cold launch from a link to a thread. Signed-in phones need `--thread <environment>/<thread>`.
- **resume** leaves the app, comes back, and drops every connection on return, as a longer absence does. Each run is the median of three returns.

For more machines, change `--hosts`. `--offline 2` turns two of them off after pairing.

## Phones

Pass `--device` several times to use identical phones at once. Each phone is compared with itself, and phones of one model count together. A phone that is in use makes the command wait for its turn. Agents that do not use this command do not see that lock, so also follow whatever your lab uses.

|                     | With `--hosts`                               | Without                                                                                       |
| ------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Android             | Installs a separate app and removes it after | Replaces T3 Code Dev and puts the old one back. Data and sign-in stay                         |
| iPhone or simulator | Needs a phone without T3 Code Dev            | Replaces T3 Code Dev. An iPhone keeps the test build, because iOS cannot hand out the old one |

- **Android** needs USB debugging and the Android SDK. Test machines are reached over USB, not Wi-Fi. The Moto e15 is 32-bit, which the command detects.
- **iPhone** needs Auto-Lock set to Never and an Xcode that supports its iOS. It reaches test machines over the local network.
- Simulators and emulators prove that an experiment works. Never quote their times.
- Runs never change a thread: the recorder does not send those commands. Without a running experiment, a test build is the plain app.

## What makes a run invalid

The command stops, or repeats the pair, when the installed app or its bundle is not the one asked for, the app restarted, lost the screen, never opened the linked thread, or left no complete recording, a machine is missing, the phone is throttling or in Low Power Mode, or nothing was expired or dropped in a scenario that needs it. It waits for a phone above `--max-temp`. Three invalid pairs end the experiment, and its numbers must not be used.

It also stops when machines run different T3 versions or resend their whole config after the warm-up. That means the app and the machines are from different commits, which once hid real gains. `--allow-skew` measures it anyway.

## Reading the report

- **allCurrentVisible** decides a cold launch: the first frame is on screen and every machine that is on has current rows. **allConnected** comes later and is not something a person sees.
- The 95% interval holds for the whole experiment, although it looks at the data several times. It holds for the deciding time only. Other rows are there to spot a regression, and with this many one can look different by chance.
- **p90** is the slow tail. With under 24 pairs its interval is rough.
- A time that never came counts as the whole wait, and the report says how often.
- Socket times are when JS handled a message, so they include the time JS was busy.
- `report <directory>` prints a finished experiment again from its recordings.

## Builds

Builds, checkouts and test machines are cached in `~/.cache/t3-experiment` (`T3_EXPERIMENT_CACHE`), shared by all worktrees. Delete it only when no experiment is running: it also holds the app that a run will put back.

A commit that changes only JS reuses the native app, and both commits go into one installed app, so runs alternate without an install. Commits with different native code or images become two apps. The command then reinstalls and warms up between them, which is slower.

To keep builds away from the computer that times the phones, build elsewhere and copy the folder:

```sh
vp run mobile:experiment build --target android --abi armeabi-v7a --a origin/main --b HEAD --out /tmp/builds
vp run mobile:experiment run --builds /tmp/builds --device <id>
```

Add `--hosts 1` to `build` when the run will use `--hosts`, because Android then needs the separate app.

## How it stays out of the app

No file in `apps/mobile` knows about this. [`build.ts`](build.ts) checks each commit out into the cache and adds [`recorder/`](recorder) there, to `index.ts` and the generated `ios/` and `android/` projects. Store builds and the native fingerprint do not change. When app code the recorder uses moves, type checking fails here, and a build fails instead of recording nothing.
