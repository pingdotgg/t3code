# Mobile forked dependencies

Change a tarball in this directory through its fork, never with a pnpm patch: `.pnpmfile.cjs` fails the install when `patchedDependencies` names one, since the next tarball would drop the patch without a trace. Native clients need rebuilding whenever either dependency changes.

## `react-native-screens`

Built from the [T3 Screens fork](https://github.com/pingdotgg/react-native-screens) (`t3/main`, version `5.0.0-t3.N`). Each tarball includes compiled JS, declarations, native source, and `t3-fork.json` recording its version, source commit, and upstream base.

To update, sync `main` with upstream, merge it and required branches into `t3/main`, bump `5.0.0-t3.N`, pin `t3Fork.upstreamCommit`, commit, tag `t3-v<version>`, and pack from a clean checkout with Node 24 and the fork's pinned Yarn:

```sh
yarn --cwd /tmp/t3-screens-fork pack:t3 /absolute/path/to/t3code/apps/mobile/deps
```

Push the commit and tag before submitting the app change, replace the old archive, update `apps/mobile/package.json`, and run `vp i`. The same iOS binary supports iPhone, iPad, and Duo; Duo support requires a binary built with the iOS 27.1 SDK (an OTA cannot add native APIs).

## `react-native-enriched-markdown`

Built from the [`t3/mobile-tarball-compact` branch](https://github.com/pingdotgg/enriched-markdown/tree/t3/mobile-tarball-compact). It carries one commit per change on top of upstream, including [read-aloud text highlighting](https://github.com/software-mansion/enriched-markdown/pull/1218) and the fix for wrapping invalid inline math. Its `t3-fork.json` records the exact source commit and upstream base. React block renderers, signed image sources, the `onLinksChange` link list (`renderers`, `resolveImageSource`, `onLinksChange`), the iOS streaming memory bounds, `onSelectionCopy`, `copyLinksAs` ([#962](https://github.com/software-mansion/enriched-markdown/pull/962)), iOS Copy as Markdown keeping bold spans whole, line breaks in copied table cells written as `<br>` ([#1144](https://github.com/software-mansion/enriched-markdown/pull/1144)), iOS tiled code blocks ([#1238](https://github.com/software-mansion/enriched-markdown/pull/1238)), opaque iOS long-pressed blockquote previews ([#1232](https://github.com/software-mansion/enriched-markdown/pull/1232)), inline link icons ([#1242](https://github.com/software-mansion/enriched-markdown/pull/1242)), and iOS `ui-monospace` resolution ([#1251](https://github.com/software-mansion/enriched-markdown/pull/1251)) are upstream. Other patches still carried by the fork are development-host autolinks ([#961](https://github.com/software-mansion/enriched-markdown/pull/961)) and hash-route link fragments ([mity/md4c#454](https://github.com/mity/md4c/pull/454), arriving through [md4c#7](https://github.com/software-mansion-labs/md4c/pull/7)), `md4cFlags.preserveWindowsPaths`, which keeps backslashes in Windows drive paths in prose ([#1105](https://github.com/software-mansion/enriched-markdown/pull/1105), after [mity/md4c#477](https://github.com/mity/md4c/pull/477)), GitHub's strikethrough rules for `~` ([md4c#6](https://github.com/software-mansion-labs/md4c/pull/6)), `\(…\)` and `\[…\]` math delimiters ([#1043](https://github.com/software-mansion/enriched-markdown/pull/1043), [md4c#4](https://github.com/software-mansion-labs/md4c/pull/4)), and Android measuring text in the span order its view draws it, so code blocks nested in list items no longer make a reply overlap the next message ([#1145](https://github.com/software-mansion/enriched-markdown/pull/1145)).

The current archive adds the [iOS table copy UTF-8 fix](https://github.com/software-mansion/enriched-markdown/pull/1346) to `cc403e25`. Drop this backport when the fork picks up the upstream fix.

To replace it, commit the fork changes, run `yarn install --immutable` and `yarn workspace react-native-enriched-markdown prepare` in the fork checkout, then `node scripts/pack-t3.mjs /path/to/t3code/apps/mobile/deps`. Rebase the patch stack when updating upstream and drop fixes that have landed there. Cherry-pick outstanding fixes from `fork/t3-mobile` and squash follow-up commits into the patch they fix. Rename the archive to include the first eight characters of the source commit, such as `react-native-enriched-markdown-1.2.0-t3.21-9bf24565.tgz`, so each build has a distinct dependency path without version bumps. Update the tarball path in `apps/mobile/package.json` and `pnpm-workspace.yaml`'s `allowBuilds`, and run `vp i` to update the lockfile.
