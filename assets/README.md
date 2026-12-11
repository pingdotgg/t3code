# ROCC icons

The ROCC icon pack supplies the frog launcher artwork, the close-up browser favicon and the vector wordmark. The source assets and platform exports live in `branding/rocc/`. The target paths for development, nightly and production builds are in `scripts/rocc-rebrand.json`.

Use `vp run icons:export` to copy the icon assets to their shipping locations. Run `vp run icons:check` to verify those copies. Run `node scripts/rocc-rebrand.ts --apply` after changing the wordmark or its placement rules.

Apple Icon Composer projects use the transparent frog on a charcoal background. iOS also has an opaque PNG fallback. Android adaptive icons use a padded foreground, while notifications and themed launchers use the single-colour R from the wordmark. Web installs use separate regular and maskable PWA icons.
