# Mobile forked dependencies

Change a tarball in this directory through its fork, never with a pnpm patch: `.pnpmfile.cjs` fails the install when `patchedDependencies` names one, since the next tarball would drop the patch without a trace. Native clients need rebuilding whenever either dependency changes.

## Changing a fork

The `Fork archives` check in CI accepts an archive only when the fork's own `T3 archive` workflow built and signed it from the fork's T3 branch, so the fork change is reviewed and merged first:

1. Open a pull request on the fork against its T3 branch (named below). Bump the version when the change is one you want to tell apart in the app. Its `T3 archive` check builds an unsigned archive to test with: `gh run download <run id> -R <fork>`.
2. Open the T3 Code pull request with that archive and link the fork's pull request. Only `Fork archives` fails; that is expected until step 4.
3. Merge the fork's pull request with a merge commit, not a squash.
4. The branch's `T3 archive` run publishes a signed archive in a `t3-build-<commit>` release. Replace the one from step 1 with it (`gh release download t3-build-<commit> -R <fork>`), keep its file name, and run `vp i`.

A maintainer does steps 3 and 4. To let CI accept another fork, add it to `.github/scripts/fork-archives.cjs`.

## `react-native-screens`

Built from the [T3 Screens fork](https://github.com/pingdotgg/react-native-screens) (`t3/main`, version `5.0.0-t3.N`). Each tarball includes compiled JS, declarations, native source, and `t3-fork.json` recording its version, source commit, and upstream base.

To follow upstream, sync `main`, merge it into a branch off `t3/main`, bump `5.0.0-t3.N`, pin `t3Fork.upstreamCommit`, and open that as the fork pull request. To build an archive locally, run `yarn pack:t3 <directory>` from a clean checkout with Node 24.

The same iOS binary supports iPhone, iPad, and Duo; Duo support requires a binary built with the iOS 27.1 SDK (an OTA cannot add native APIs).

## `react-native-enriched-markdown`

Built from the [`t3/mobile-tarball-compact` branch](https://github.com/pingdotgg/enriched-markdown/tree/t3/mobile-tarball-compact). It carries one commit per change on top of upstream, including [read-aloud text highlighting](https://github.com/software-mansion/enriched-markdown/pull/1218) and the fix for wrapping invalid inline math. Its `t3-fork.json` records the exact source commit and upstream base. React block renderers, signed image sources, the `onLinksChange` link list (`renderers`, `resolveImageSource`, `onLinksChange`), the iOS streaming memory bounds, `onSelectionCopy`, `copyLinksAs` ([#962](https://github.com/software-mansion/enriched-markdown/pull/962)), iOS Copy as Markdown keeping bold spans whole, line breaks in copied table cells written as `<br>` ([#1144](https://github.com/software-mansion/enriched-markdown/pull/1144)), iOS tiled code blocks ([#1238](https://github.com/software-mansion/enriched-markdown/pull/1238)), opaque iOS long-pressed blockquote previews ([#1232](https://github.com/software-mansion/enriched-markdown/pull/1232)), inline link icons ([#1242](https://github.com/software-mansion/enriched-markdown/pull/1242)), and iOS `ui-monospace` resolution ([#1251](https://github.com/software-mansion/enriched-markdown/pull/1251)) are upstream. Other patches still carried by the fork are development-host autolinks ([#961](https://github.com/software-mansion/enriched-markdown/pull/961)) and hash-route link fragments ([mity/md4c#454](https://github.com/mity/md4c/pull/454), arriving through [md4c#7](https://github.com/software-mansion-labs/md4c/pull/7)), `md4cFlags.preserveWindowsPaths`, which keeps backslashes in Windows drive paths in prose ([#1105](https://github.com/software-mansion/enriched-markdown/pull/1105), after [mity/md4c#477](https://github.com/mity/md4c/pull/477)), GitHub's strikethrough rules for `~` ([md4c#6](https://github.com/software-mansion-labs/md4c/pull/6)), `\(…\)` and `\[…\]` math delimiters ([#1043](https://github.com/software-mansion/enriched-markdown/pull/1043), [md4c#4](https://github.com/software-mansion-labs/md4c/pull/4)), and Android measuring text in the span order its view draws it, so code blocks nested in list items no longer make a reply overlap the next message ([#1145](https://github.com/software-mansion/enriched-markdown/pull/1145)).

The fork also keeps how T3 Code looked before the upstream sync to `c5fe047d`, where upstream changed it: the iOS wrap button next to copy ([#1364](https://github.com/software-mansion/enriched-markdown/pull/1364)), code block header buttons without press or fade animations and with the Android icons as they were ([#1091](https://github.com/software-mansion/enriched-markdown/pull/1091) is carried for its copy checkmark only), a heading's top margin collapsing into the block above on iOS ([#1261](https://github.com/software-mansion/enriched-markdown/pull/1261)), and the inline code background's corners and edges ([#1262](https://github.com/software-mansion/enriched-markdown/pull/1262)). Native builds also highlight without `locals.scm` ([#1290](https://github.com/software-mansion/enriched-markdown/pull/1290)), which tracked scopes over the whole block on the main thread. Take one of these from upstream only as its own change.

Rebase the patch stack when updating upstream and drop fixes that have landed there. Cherry-pick outstanding fixes from `fork/t3-mobile` and squash follow-up commits into the patch they fix. When you replace the archive, also update its path in `pnpm-workspace.yaml`'s `allowBuilds`.
