# Mobile experiments

`vp run mobile:experiment` tells you whether version B of the mobile app launches or reconnects faster than version A on a given phone. It builds both versions and runs them in alternating pairs on that phone. It stops when the result is clear or when it reaches the pair limit.

## Start

```sh
vp run mobile:experiment run --a origin/main --b HEAD --device <id> --hosts 5
```

This starts five temporary test machines on your computer and compares cold launches. You need no account.

- `--a` is the baseline and `--b` is the change. Use `.` for your working tree, including uncommitted changes.
- `--device` takes an ID from `adb devices`, `xcrun devicectl list devices` or `xcrun simctl list devices booted`.
- `--delay 40,40,200` adds round-trip delay in ms to each test machine. The last value applies to the rest.
- `--offline 2` makes the last two test machines stop responding after pairing.
- To compare two code paths in one commit, read `globalThis.__t3Experiment?.variant` in temporary code and pass `--a .:off --b .:on`.
- Run `vp run mobile:experiment` alone to see all options.

## Scenarios

Choose one with `--scenario`. Times start when the process starts, or when the app comes back to the foreground.

| Scenario         | What happens                                                                    | Deciding time          |
| ---------------- | ------------------------------------------------------------------------------- | ---------------------- |
| `cold` (default) | The app is stopped and launched.                                                | `allCurrentVisible`    |
| `expired`        | A cold launch where saved tokens read as expired. The app renews them for real. | `allCurrentVisible`    |
| `thread`         | A cold launch from a link to a thread.                                          | `threadCurrentVisible` |
| `resume`         | The app goes to the background. On return, all connections drop.                | `allCurrent`           |

- `allCurrent`: every reachable machine has up-to-date thread rows.
- `allCurrentVisible`: `allCurrent`, and the first frame is on screen.
- `threadCurrentVisible`: the linked thread is up to date, and the first frame is on screen.

Without `--hosts`, `thread` needs `--thread <environment>/<thread>`. Each `resume` run is the median of three returns. Use `--metric` to decide on another time, such as `allConnected`.

A and B share the app's saved data. When the other version ran last, the tool does one extra launch that it does not measure. This way, a version never starts a measured run with data the other version saved in a different format. Users pay that cost only once, after an update. The extra launch makes `cold`, `expired` and `thread` experiments about 50% longer. `resume` skips it, because each run's own launch does the same job.

## Phone setup

**With `--hosts`**, the tool installs a separate app, `com.t3tools.t3code.experiment`, next to T3 Code Dev. It removes that app at the end. This works on every platform, including a phone where someone is signed in. If a run crashes, the next run with `--hosts` removes the leftover app and any test machines iOS kept saved.

**Without `--hosts`**, the tool uses the machines that T3 Code Dev on the phone is signed in to. It replaces T3 Code Dev during the run.

- Android phones and simulators get their original app back, with its data and sign-in.
- An iPhone keeps the test build, because iOS does not let the tool copy the original app. Outside an experiment, the test build behaves like the normal app.

In both modes, a run sends no command that changes a thread. Messages the app had queued stay in the queue.

If a run with `--hosts` is killed, its test machines stop on their own. They leave a `t3-hosts-*` folder in the system temp folder. On Android, the `adb reverse` ports also stay until the phone reconnects.

### Android

- Turn on USB debugging. Install the Android SDK. macOS and Linux both work.
- To build, use JDK 17 or newer. Gradle can download JDK 17 if it needs it.
- The phone reaches test machines over USB through `adb reverse`.
- `run` detects 32-bit phones.
- After a killed run, the next run restores the "stay awake" setting. The next run without `--hosts` also restores the saved original app.

### iPhone

- Connect the iPhone with a cable and set Auto-Lock to Never.
- Use an Xcode version that supports its iOS. Set `DEVELOPER_DIR` to choose one.
- The iPhone reaches test machines over the cable. On the local network, iOS would ask a person for permission.
- For `--hosts`, the Mac needs an existing wildcard development profile to sign the separate app. The tool registers nothing with Apple. If a team other than T3's owns the profile, set `T3_EXPERIMENT_APPLE_TEAM=<team id>` before you build.

### Several phones, slow phones and simulators

- Repeat `--device` to use several phones of one platform. Each pair runs on one phone. Phones of the same model share one result.
- If another experiment holds a phone, the tool waits. Other tools ignore this lock, so reserve shared phones as usual.
- On a phone with 2 GB of memory, pairing 20 test machines takes minutes. A launch takes about 15 to 25 s, so set `--hold 60`. A system update check can also keep the phone busy.
- Results on slow phones vary widely. On a 2 GB Android phone, two identical versions differed by up to about ±0.5 s after 8 pairs. To detect a 0.3 s gain, allow more pairs with `--max-pairs`. If differences of that size do not matter to you, raise `--worthwhile`.
- Turn off automatic system updates on test phones. An update during an experiment can change the phone's speed.
- Use simulators and emulators only to check that an experiment works. Their times are not evidence of speed.
- To run `thread` with `--hosts` on an iOS simulator, use one without T3 Code Dev. Both apps use the same link scheme, so the link can open the wrong app and stop the run as invalid.

## Read the result

Each phone model gets one answer. The difference is B minus A in ms, so a negative number means B is faster.

- **B is faster** or **B is slower**: the 95% interval is entirely on one side of zero.
- **No meaningful difference**: the whole interval is within `--worthwhile` (default 50 ms).
- **Inconclusive**: the interval is too wide to tell. Report it as inconclusive.

The 95% interval accounts for the tool checking the data several times. It is valid only for the deciding time. Use the other rows to look for regressions. With many rows, one can look different by chance.

- The difference comes from the pairs, so it can differ from B's median minus A's median.
- p90 shows the slow runs. Its interval is approximate.
- If an event never happens, the tool counts the full wait. The report shows how often this happened for the deciding time.
- Socket events are timed when JS handles them, so they include time when JS was busy.

Recordings and `report.md` go to `.t3/mobile-experiment/`. Run `vp run mobile:experiment report <directory>` to print a report again.

## Invalid runs

An invalid pair is discarded and repeated. A problem in the extra launch also counts. Causes:

- The phone ran a different app or bundle than expected.
- The recording is missing or incomplete.
- The app restarted, iOS prewarmed it, or it was off screen or covered.
- The number of saved machines changed, or no machine answered.
- The phone was throttling or in Low Power Mode.
- The phone restarted during the experiment, for example for a system update. The experiment continues.
- The link did not open the thread, no tokens were expired, or there was no connection to drop.
- The version or config check failed (see below).

The experiment is marked **INVALID** if a warm-up fails, one phone has three invalid pairs, the phone is locked, or the run is stopped. Discard all numbers from an invalid experiment. On Android, the tool waits up to 15 minutes for a battery hotter than `--max-temp` to cool.

### Version and config checks

- **Version check:** fails when machines run different T3 versions.
- **Config check:** fails when more than a third of the checked machines resend their full config. With one or two machines, a single resend fails it. A few machines change their own config from time to time. If the app and the machines come from different commits, nearly all machines resend it, which can hide a real gain.

`--old-hosts <n>` allows up to n machines on a different version from the majority. The config check skips those machines and still covers the rest. `--allow-skew` disables both checks.

## Builds and cache

You can build on one computer and run on the computer connected to the phones:

```sh
vp run mobile:experiment build --target android --a origin/main --b HEAD --hosts 1 --out /tmp/builds
# Copy /tmp/builds to the other computer, then:
vp run mobile:experiment run --builds /tmp/builds --device <id> --hosts 5
```

- Add `--hosts 1` to `build` if the run will use `--hosts`, so that it builds the separate app. Omit it in both commands otherwise.
- `--target` is `android`, `ios` or `ios-simulator`. For a 32-bit Android phone, add `--abi armeabi-v7a` to `build`.
- A run with `--hosts` still needs A's commit (or `--hosts-ref`) in the local repo to start the test machines.

If only JS changed, both commits share one native app and runs alternate without reinstalling. Different native code, images or fonts produce two apps, and the tool reinstalls and warms up between runs.

All worktrees share the cache in `~/.cache/t3-experiment` (change it with `T3_EXPERIMENT_CACHE`). During a run it also holds an Android phone's original app. Delete the cache only when nothing is running and no killed run is waiting for recovery.

## How it works

[`build.ts`](build.ts) checks out each commit in the cache and adds the [`recorder/`](recorder) there. Nothing in `apps/mobile` changes, so store builds and the native fingerprint stay the same. If app code that the recorder depends on moves, the recorder's type check or the build fails.
