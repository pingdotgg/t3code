# Brand assets

| Folder     | Holds                                                                              |
| ---------- | ---------------------------------------------------------------------------------- |
| `brand/`   | Source files: logo, app icon, mascot and moods, palette, brand guide, font licence |
| `prod/`    | Icons for release builds: Pine tile, white D, yellow cap                           |
| `nightly/` | Icons for nightly builds: yellow tile, Pine mark                                   |
| `dev/`     | Icons for development builds: Mist tile, Pine mark                                 |

Run `vp run icons:brand` on a Mac to redraw every icon from `brand/icon/dum-e-app-icon.svg`, then commit the result. It also copies the development web icons to `apps/web/public`. File names such as `black-` predate the brand and stay because the build scripts use them.

The Mac installer backgrounds in `apps/desktop/resources/dmg/` are drawn by hand and repeat the logo from `brand/logo/`.

The owner's full kit also has GIFs, PNG exports, boards and web fonts. Those are not in this repository.
