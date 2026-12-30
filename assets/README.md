# Placeholder icons

Every icon here is a plain "D" drawn by `vp run icons:placeholder`: blue for development, purple for nightly, black for production. The development web icons are also copied to `apps/web/public`. `apps/web/src/components/dumeWordmarkPath.ts` holds the same shape for the web app, and `apps/desktop/resources/dmg/` and `prod/logo.svg` repeat it.

When the real logo is ready, replace these files at the same paths and sizes, then delete `scripts/generate-placeholder-icons.ts`. Also restore the macOS 26 icon catalog: compile an Icon Composer project to `Assets.car` with Xcode's `actool`, ship it through `extraResources` and set `CFBundleIconName` in `scripts/build-desktop-artifact.ts`. Without it, macOS 26 can draw the app icon on a grey tile.
