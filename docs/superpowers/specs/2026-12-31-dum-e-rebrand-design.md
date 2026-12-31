# Dum-E rebrand design

**Status:** approved. Covers [PLAN.md](../../../PLAN.md) item 2, "Branding".

Items marked **(decided)** were chosen by the owner. Items marked **(proposed)** are the author's calls and can be changed on review.

## What and why

Dum-E still wears a placeholder "D" and the black, white and blue look it inherited. The owner supplied a finished brand kit and wants a proper rebrand of the whole project **(decided)**.

The kit's logo is a character. The D wears a cap that slides down to become a beak, and it has moods. So the rebrand does two jobs:

1. Everything a person sees looks like Dum-E.
2. One live mascot in the sidebar shows what all the agents are doing.

**It works when:** no placeholder mark or blue accent is left on any screen, and a glance at the sidebar tells the owner whether an agent needs them.

## Not included

- Renaming anything. That is finished.
- New layouts, beyond the sidebar header.
- A mascot on each thread row, in the Dock icon, the tray or the browser tab.
- Playing the joke moods (Angry, Meltdown, Coffee first, Side-eye, Guilt trip, Under control, Shipped it, Watching, In love, Party, Hard at work).
- New sounds.
- Changing the five other built-in themes.

**It has failed if** the mascot moves constantly or distracts from work, state is shown only by the mascot, or text becomes harder to read than today.

## Approaches

| Approach                                 | For                                                   | Against                                                              |
| ---------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------- |
| **New base look, all at once (decided)** | Startup, sign-in, error and desktop screens all match | The old look goes; one large change                                  |
| Dum-E as a selectable default theme      | Old look stays available                              | Screens outside the theme system stay blue; two defaults to maintain |
| New base look in two stages              | Look arrives sooner, smaller reviews                  | Still logo until stage two                                           |

The work can be several commits, but ships as one change.

## Colours

The brand colours are Pine `#0B3B36`, White `#FFFFFF`, Yolk `#FFD23F` and Mist `#E4EFEA`. Coral `#F0525A` and Sky `#8FD0FF` are for mascot moods only, never interface colours.

Light mode is a white reading area with a Mist sidebar. Dark mode is "Deep Pine" **(both decided from mockups)**. Exact values not in the kit are **(proposed)**:

| Role                            | Light     | Dark      |
| ------------------------------- | --------- | --------- |
| Page background                 | `#FFFFFF` | `#071F1C` |
| Sidebar                         | `#E4EFEA` | `#051916` |
| Cards, messages, composer, code | `#EFF5F2` | `#0D2925` |
| Selected row                    | `#CADDD5` | `#0B3B36` |
| Borders                         | `#CFDFD8` | `#1B3B36` |
| Main text                       | `#0B3B36` | `#E4EFEA` |
| Secondary text                  | `#435E58` | `#9DB8B0` |
| Buttons, links, focus           | `#0B3B36` | `#FFD23F` |
| Text on buttons                 | `#FFFFFF` | `#0B3B36` |
| Error text                      | `#A81E27` | `#FF8087` |
| Success text                    | `#0F6642` | `#5FD39A` |
| Warning text                    | `#8F4400` | `#FFA25C` |

Rules:

- Text must reach 4.5:1 contrast on every surface it appears on, including selected rows.
- Yolk is never text, a link or a thin icon on a light surface: it has 1.4:1 contrast on white. There it appears only as a fill with Pine text or a Pine outline.
- Links in running text, such as chat, are always underlined, as in the mockups. Light-mode links share the main text colour, so the underline is what marks them. Chat links use the "Info" blue today and must stop doing so.
- In light mode, Yolk in the interface means "needs you". Mascot art, icons and the installer are exempt.
- Warnings move from amber towards orange, so they are not mistaken for Yolk.
- "Info" and the "modified file" colour stay blue, because they carry meaning. The accent does not.
- Diff, syntax and terminal text colours keep their current schemes. Their backgrounds follow the new surfaces.
- Hover, pressed and other in-between shades are left to the builder, within these rules.

**Where the colours live.** They replace the base values in `apps/web/src/index.css`, including the separate `[data-app-sidebar]` block. These places keep their own copies and must change with them:

- the boot script and styles in `apps/web/index.html`, and `apps/web/public/manifest.webmanifest`
- the first window colour in `apps/desktop/src/window/DesktopWindow.ts`, and `apps/desktop/src/window/frontend.css`
- `apps/desktop/src/preview/Annotation.css` (then regenerate `AnnotationStyles.generated.ts`), `apps/desktop/src/preview/Manager.ts` and `apps/web/src/browser/annotationTheme.ts`
- the default preview in `packages/shared/src/themePreview.ts`

**Existing choices.** Someone who picked another built-in or custom theme keeps it, and can switch to the base look in Settings. There is no migration. The base look is listed as "Dum-E" **(proposed)**. The mascot must be readable in every theme.

## Font

Outfit replaces the current interface font everywhere, including chat text **(proposed; shown in the mockups)**. Code, diffs and terminals keep their monospace font.

- Use the full variable Outfit package (`@fontsource-variable/outfit`, SIL Open Font License), because the kit has no semi-bold and the app uses it often. It replaces Inter, so the app still loads one interface font.
- Bundle it. Never load it from the network.
- Characters Outfit lacks fall back to the system font.
- The font setting in Appearance still overrides it.
- If Outfit has no equal-width digits, counters and timers that change in place must not shift the text around them.

## Logo and icons

**Logo use** follows the kit: the full logo only at 48px wide or more, otherwise the D mark; all-Pine on yellow; the cap always on the D's right shoulder, and the beak pointing right.

| Place                                         | Mark                                    |
| --------------------------------------------- | --------------------------------------- |
| Sidebar header                                | Live mascot and the name "Dum-E"        |
| Startup, sign-in and pairing                  | Full logo                               |
| Small in-app marks (timeline, lifecycle rows) | One-colour D with its cap               |
| README                                        | Full logo, with light and dark versions |

**App icons.** Builds are told apart by tile colour **(proposed)**:

| Build       | Tile | Mark              |
| ----------- | ---- | ----------------- |
| Production  | Pine | White D, Yolk cap |
| Nightly     | Yolk | All Pine          |
| Development | Mist | All Pine          |

- Every file listed in `scripts/lib/brand-assets.ts` is replaced, plus the public copies and `assets/prod/logo.svg`. Paths stay the same, even where a name like `black-` is out of date, to avoid touching every build script.
- One repeatable script draws all three sets from the kit's SVGs and replaces `scripts/generate-placeholder-icons.ts`. Its output is committed. It must not add a runtime dependency.
- macOS icons keep the standard transparent margin. Windows icons keep all current sizes.
- Both Mac installer backgrounds are redrawn: Mist with Pine text for production, Yolk with Pine text for nightly.

**Layered Mac icon.** Restore the macOS 26 icon catalog by compiling it on a GitHub Mac runner with Xcode 26, because the owner's Mac has no Xcode. The flat `.icns` still ships as the fallback for older macOS. If the runner cannot compile it, the rest of the rebrand ships without it, and it stays open in PLAN.md.

## Sidebar header

The header shows only the mascot and the name, with no subheading or other text **(decided)**.

- Remove the nightly and development artwork and the optional text label from the header. Remove the setting that controls them, along with the matching artwork on the composer button, because nothing else would use it **(proposed)**. Saved settings that contain the old value must still load.
- The back and forward buttons in the desktop header stay. They are controls, not text.
- The mascot is about 36px, so the header keeps its current height and still clears the Mac window buttons **(proposed)**. The mockup drew it at 48px.
- In light themes the mascot sits on a Pine tile **(decided)**. In dark themes it has no tile.
- At phone width the logo and name are hidden today. Show both in the slide-out sidebar, beside its toggle **(proposed)**.
- When the sidebar is closed, the mascot is hidden with it. It does not move elsewhere **(proposed)**.
- Clicking still goes home. Hovering or focusing shows the state in words, such as "1 needs you" or "3 working". Screen readers get the same words in the link's label, without an announcement on each change.

## The live mascot

One mascot sums up threads from every connected machine **(decided: one mascot, all agents)**. It ignores archived, snoozed and settled threads. The first matching row wins **(order proposed)**:

| Pose                         | When                                                             | Words                                |
| ---------------------------- | ---------------------------------------------------------------- | ------------------------------------ |
| Needs you: beak open         | A thread waits for an approval, an answer or an action           | "1 needs you"                        |
| Dropped it: cap on the floor | A thread failed and has not been opened since                    | "1 failed"                           |
| Working: beak on             | A thread is preparing, working or waiting on its own work        | "3 working"                          |
| Done: cap tossed             | A thread finished and has not been opened since                  | "2 finished"                         |
| Ready: cap on                | None of the above, and something happened in the last 30 minutes | "Ready"                              |
| Asleep: eye closed           | None of the above for 30 minutes, or no machine is connected     | "Nothing running" or "Not connected" |

- A thread stopped by a usage limit does not count as failed. With nothing else going on, the mascot sleeps and the words say "1 waiting for its usage limit".
- A machine that is offline contributes nothing until it reconnects.
- These rules reuse the existing thread states in `packages/client-runtime/src/state/threadStatus.ts`. The summary is a pure function beside them, shared by web and desktop.
- State must never depend on the mascot alone. Thread rows keep their own indicators, and a row that needs you is marked in Yolk.
- In the base look, all three "needs you" states (approval, answer, action) use one marker: a Yolk fill with Pine text or icon, in both modes **(proposed)**. Today approval uses the warning colour and the other two a fixed indigo, with a second copy in `Sidebar.logic.ts`. Both become one shared colour role. Other themes keep their current colours for it.

**Movement**

- A change of pose plays once, in under about 1.2 seconds, then stops completely. Nothing loops, unlike the kit's SVG files.
- Opening the app shows the current pose without playing it.
- Several changes in quick succession go straight to the newest pose.
- If a second thread needs you while the mascot already shows "Needs you", it chirps once more.
- With reduced motion on, poses switch instantly.
- It is drawn as one inline SVG using the kit's shapes. It re-renders only when the pose or words change, not on every thread update.

## Quiet moments

The mascot also appears where there is no work to interrupt **(decided)**. The pose for each is **(proposed)**. These are still images, except where noted:

| Screen                                       | Mascot                                                                                                                      |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Startup                                      | Full logo, no movement                                                                                                      |
| Welcome                                      | Ready, blinking once on arrival, with the tagline, above the existing headline. No full logo, so the character appears once |
| Sign-in and pairing                          | Full logo                                                                                                                   |
| Home with no projects or threads             | Ready                                                                                                                       |
| Empty archive, scheduled tasks and workflows | Asleep                                                                                                                      |
| Startup failure and unexpected error         | Dropped it                                                                                                                  |
| Page or thread not found                     | Confused                                                                                                                    |

Small empty lists inside panels, such as pull request filters or search results, keep their plain icons.

**Words.** "Smart agents. Dumb simple." appears on the welcome screen and in the README **(proposed)**. Button labels, errors and settings stay plain and literal. The mascot's joke quotes are not used.

## Files from the kit

- Commit the source files the project needs to `assets/brand/`: logo and icon SVGs, mascot and mood SVGs, palette, the brand guide PDF and the font licence.
- Do not commit the GIFs, PNG exports, boards or web font files. They are about 13 MB and can be exported again.
- `brand-source/` is never committed. The owner's full kit must be copied somewhere safe before this worktree is deleted.

Update `assets/README.md`, `PLAN.md` item 2, and any user docs that mention the removed setting. `TRADEMARK.md` stays, because it covers T3's marks.

## Constraints

- Web and desktop ship together, and it must work against remote machines without extra data being sent.
- No constantly running animation, following [AGENTS.md](../../../AGENTS.md).
- Interface text goes through the existing `gt-react` helpers.
- Keep `~/.dume/userdata` read-only while testing.

## How it will be checked

- A focused test for the mascot's order of states, including offline machines, usage limits, snoozed threads and failures already opened. A test that old saved settings still load.
- A contrast check of the final text and surface pairs in both modes.
- Before and after screenshots, light and dark, of: startup, welcome, sign-in, home, an open thread with a diff, settings, an error page, and the narrow mobile-width layout.
- The mascot driven through all six poses with the free Replay agent, plus reduced motion.
- A search confirming the placeholder mark and old blue accent are gone.
- Icons viewed at 16px, and in the Dock on macOS. Windows and Linux icons are checked from the built files, since no such machine is available here.

## Left to the builder

In-between shades, component structure, how SVGs are turned into images, exact easing, spacing around the mascot, and the order of commits.
