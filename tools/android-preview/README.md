# Android preview build

Builds the preview app (`com.t3tools.t3code.preview`) that runs on our phones, from any ref of this fork, and installs it.

```sh
# on the PC
SHA=$(git ls-remote https://github.com/gils-studio/t3code.git main | cut -f1)   # raw.githubusercontent caches branch URLs for minutes
# a fresh temp file: a fixed /tmp name can belong to another user and stop curl (exit 23)
fleet job start pc --name t3-apk --secret GH_TOKEN -- "f=\$(mktemp) && curl -fsSL https://raw.githubusercontent.com/gils-studio/t3code/$SHA/tools/android-preview/build.sh -o \$f && bash \$f $SHA"
fleet job wait t3-apk --until 'APK /' --timeout 1h   # about 25 minutes; prints APK <path>
fleet pull pc t3code-apk-out t3-preview-<sha>.apk --to ~/.claude/outbox/t3code
fleet phone install s23-gerrit ~/.claude/outbox/t3code/t3-preview-<sha>.apk
fleet phone install s25-nils   ~/.claude/outbox/t3code/t3-preview-<sha>.apk
```

- Linux nodes only. On Windows the React Native build fails on MAX_PATH.
- The work tree is `~/fleet/work/t3code-apk`. It is kept between builds, so `node_modules` and Gradle caches are reused. Other builds should not share it; a second `build.sh` waits for the first (lock `~/fleet/work/t3code-apk.lock`).
- The APK is signed with Expo's prebuild debug keystore, the same key as the installed app. The script refuses an APK with a different signer, because installing it would force an uninstall and wipe the app's data.
- `fleet phone install` waits while the app is open on a personal phone, or the phone is away, and installs it later.
- A ref that lacks commits of the current `main` is refused (exit 3): a queued build of an older sha would undo fixes on the phones (#254). Merge `main` into the branch first; `T3_APK_ALLOW_BEHIND_MAIN=1` overrides.
- The APK's versionCode is the commit count of the built ref (Expo's default is 1 for every build), so fleet's personal phones, which never take a lower versionCode than the installed one, cannot be rolled back by a build that finishes late (#254, home ADR 0011). A deliberate rollback: `fleet phone install … --downgrade`.
- Gradle gets a 6 GB heap where at least 10 GB of RAM are free, else 4 GB: R8 runs out of 2.5 GB (#188, #260). `T3_APK_GRADLE_HEAP=3072m` overrides.
- Node 24 and JDK 17 come from the fleet toolbox (`~/fleet/tools/node24` or `node`, `~/fleet/tools/jdk17`); override with `T3_APK_NODE_BIN` and `T3_APK_JAVA_HOME`. Fleet jobs run as the user `fleet`, which has no git login: pass `--secret GH_TOKEN` so the clone and fetch work.
