# AUR packaging

This directory contains packaging sources for `simplycode-bin` and
`simplycode-nightly-bin`. They require x86_64 and ARM64 desktop AppImages.
The SimplyCode preview does not publish Linux desktop assets or AUR packages.
For the Linux x64 CLI, see the [install guide](../../docs/user/install.md#command-line).

## Publishing

The inherited `.github/workflows/publish-aur.yml` job is restricted to the
upstream repository and is not part of SimplyCode's release workflow.
