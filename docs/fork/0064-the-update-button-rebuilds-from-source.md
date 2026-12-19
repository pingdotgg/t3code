# 0055: The update button rebuilds a local build from its checkout

- PR: [TrogonStack/t3code#290](https://github.com/TrogonStack/t3code/pull/290)
- Status: active

## What you can do now

- Build the macOS app from a checkout of this fork and keep it current from inside the app. The
  update pill checks the fork's `main` branch for commits the running build lacks, and lists
  their subjects as the release notes.
- Click Update to rebase the checkout's branch onto those commits, rebuild the app, stage it and
  run your own checks on the staged bundle. Restart puts the rebuilt app in place of the running
  one and keeps the previous bundle beside the build output.
- Name paths that a person must read before they ship, such as telemetry or build scripts. An
  incoming change under one of them stops the update and says which files to read.
- Keep local commits on top of `main`. The checkout's branch is rebased, not replaced.

## Why

This fork publishes no signed releases, so the stock updater has nothing to offer a local build.
Its users run the app they built, and the only way to pick up a merged pull request was a manual
pull, build and reinstall. The app already has a check, download and restart flow, so a local
build now drives that flow with git and the build script instead of a release feed.

## Upstream considerations

Not a candidate as is: upstream ships signed builds through a release feed. The desktop change is
one new updater implementation picked when the build carries `source-update.json`, and one line
in the main process wiring, so a sync rarely touches it. The build script gains four small hooks
that stage the configuration; a conflict there is a few lines.
