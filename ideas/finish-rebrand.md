# Finish the rebrand

The web app now uses the Jump logo, the Jump icons and the "Jump Control Plane" name. These remain, and TRADEMARK.md requires them before we distribute a build:

- **Copy.** Many settings, dialog and update messages still say "T3 Code", in every language.
- **Desktop and mobile icons.** They're built from the Icon Composer sources in `assets/`. `vp run icons:check` will flag the hand-made web icons until those sources are replaced.
- **Desktop and mobile identity.** The product name and app ID in `scripts/build-desktop-artifact.ts`, `apps/desktop` and `apps/mobile/app.config.ts`.
- **Links.** The download and mobile links in `apps/web/src/branding.ts` still point to t3.codes.

Leave internal identifiers alone, such as `~/.t3`, the `t3` CLI and the `t3-code` MCP name. Renaming them breaks existing setups, and users never see them.
