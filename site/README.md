# SimplyCode website

A dependency-free static site, separate from the inherited T3 Code marketing app.
Requires Node.js 24 or newer; no workspace install is needed to build it.

```sh
node site/build.mjs
```

Serve `site/dist` with any static server. All local URLs are relative, so the
same output works at `/simplycode/` on GitHub Pages or at a preview's root.

```sh
node --test site/releases.test.mjs
node site/build.mjs --refresh
```

`--refresh` reads the actual latest non-prerelease GitHub release. It accepts
`GITHUB_TOKEN` to avoid anonymous API rate limits and fails the build if the
release cannot be fetched. Without the flag, the build uses the checked-in,
verified release snapshot. Missing installers are never assigned download URLs.
The browser also refreshes available downloads, keeping the generated links if
GitHub is unavailable.

The **SimplyCode website** workflow checks PRs and publishes main to GitHub Pages.
It also rebuilds on release publication/edits, after a successful **Release**
workflow (including releases published with `GITHUB_TOKEN`), and daily for assets
uploaded later.
In repository **Settings → Pages → Build and deployment**, select **GitHub Actions**
as the source before the first deployment.

The Inter font is distributed under the SIL Open Font License in `assets/OFL.txt`.
