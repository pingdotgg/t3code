# Release runbook

The release workflow (`.github/workflows/release.yml`) publishes to [GitHub Releases](https://github.com/luinbytes/l3code/releases). Releases use plain semantic versions with a `v` prefix. Push the release tag to build its exact commit, or dispatch the workflow with the version to rebuild.

## Verify the release artifacts

1. Check that the release includes the Linux AppImage, `latest-linux.yml`, and the Linux x64 CLI archive with its checksum. SSH bootstrapping and server updates use the CLI archive.
2. Launch the AppImage and verify that a previous fork release can update to it in place.
3. If the build includes a macOS DMG, verify installation and launch manually. macOS builds are unsigned and use manual updates.
4. Exercise a remote server update and database migration before handing off the release. Keep the old database in `scripts/fixtures/desktop-launch` to check forward migrations.

Keep `engines.node` exact in the root `package.json`: standalone CLI builds require the pinned Node version. See [desktop artifact prerequisites](./00_development.md#desktop-artifacts) for local packaging.

## Windows payload topology and update validation

Local Windows builds package the server and its native modules in `resources/server.asar` and `resources/server.asar.unpacked`. Pass the matching Linux CLI archive via `--wsl-runtime` to embed it with its checksum for WSL. The desktop packager checks archive layout and native module loading. Keep unpacking limited to required files to keep installer blockmaps small.

## Build the sites

Set `L3CODE_SITE_URL` to the deployment origin for canonical links and sitemaps. Leave it unset for local builds. Run `vp run build` in `apps/marketing` to build both sites. The docs are served at `/docs` in the marketing output.
