# Design resources

A starting list for when the design system doesn't cover something: an icon, a font, a motion asset,
an effect, or a reference for a layout. The design system in `AGENTS.md` comes first. Use this list
only to fill a gap, and record the source and license of anything you add in the PR.

## Rules for using anything here

- **License first.** Before you add an asset or code to a repository, read its license page and quote
  the license name in the PR. If the license is missing, unclear, paid or personal-only, ask the owner
  first. Free to view does not mean free to ship.
- **Galleries are for reference, not for copying.** Learn the pattern (hierarchy, spacing, states),
  then build it with the project's own tokens and components. Never reproduce someone else's page or
  brand.
- **Dependencies need a measured reason.** A component library or animation runtime is a dependency
  like any other. Check its size, upkeep and accessibility, and prefer the platform or the design
  system when either already does the job.
- **Effects still meet accessibility.** Glass, shaders, gradients and motion must keep text contrast
  at WCAG AA. They must also respect reduced motion and reduced transparency, and have a static
  fallback.

Licenses are as the sites stated them on 2026-12-10. Check again before you use one.

## Usable in code

| Resource                                                             | What it is                                                                                      | License (as stated)                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [iconoir.com](https://iconoir.com)                                   | 1,600+ open-source icons. Ships as SVG, React, React Native, Vue, Flutter and CSS               | MIT                                                                  |
| [liquidglass.onemorethink.dev](https://liquidglass.onemorethink.dev) | WebGL2 glass React components (button, tabs, dialog and more), installed through the shadcn CLI | MIT                                                                  |
| [neaticons.com](https://neaticons.com)                               | 8,500+ icons in SVG, React (npm) and MCP                                                        | 201 free icons; the rest need a paid personal license. Read /license |
| [designbookmark.com/m](https://designbookmark.com/m)                 | Animated UI components to copy and paste; many are paid                                         | No license stated for the components. Ask first                      |
| [uiverse.io](https://uiverse.io)                                     | Community HTML/CSS UI elements                                                                  | Not checked (the fetch was blocked)                                  |
| [rive.app](https://rive.app)                                         | Interactive vector animation with runtimes for web, iOS and Android                             | Not checked                                                          |
| [lottiefiles.com](https://lottiefiles.com)                           | Lottie animations and players                                                                   | Varies per file; not checked                                         |
| [shadergradient.co](https://shadergradient.co)                       | Moving 3D gradients for React, Figma and Framer                                                 | Not checked                                                          |
| [unicorn.studio](https://unicorn.studio)                             | No-code WebGL effects and motion, embeddable                                                    | Not checked                                                          |

## Type and color

| Resource                                         | Use                                                             |
| ------------------------------------------------ | --------------------------------------------------------------- |
| [fontshare.com](https://fontshare.com)           | Free fonts. Check each family's license before you self-host it |
| [typescale.com](https://typescale.com)           | Builds a modular type scale; turn it into the project's tokens  |
| [realtimecolors.com](https://realtimecolors.com) | Try a palette on a real layout, then measure its contrast       |

## References only (no code to take)

| Resource                                                                   | Use                                                           |
| -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [land-book.com](https://land-book.com)                                     | Landing page gallery                                          |
| [footer.design](https://footer.design)                                     | Footer patterns                                               |
| [darkmodedesign.com](https://darkmodedesign.com)                           | Dark interfaces                                               |
| [cosmos.so](https://cosmos.so)                                             | Visual inspiration boards                                     |
| [slidshift.com](https://slidshift.com)                                     | Company decks. They belong to their companies                 |
| [djectstudio.com](https://djectstudio.com)                                 | Paid Figma and Framer kits. Mostly Figma files                |
| [shotreel.app](https://shotreel.app), [shotbase.com](https://shotbase.com) | Tools for marketing shots, video and screenshots (not assets) |

## Apple's own material

On iOS, iPadOS and macOS 26 and later, use the system's Liquid Glass (SwiftUI `glassEffect`, the
glass button styles and system bars) instead of a hand-made blur. See `apple-platforms`.
