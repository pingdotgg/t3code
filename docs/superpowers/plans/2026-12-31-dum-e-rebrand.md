# Dum-E Rebrand Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every placeholder mark and the inherited blue look with the Dum-E brand, and add one live mascot in the sidebar that sums up all agents.

**Architecture:** Brand sources live in `assets/brand/`, and one script draws every icon from them. The base colours change in place, in CSS and in the shared palette that mirrors it. The mascot is a pure state summary in `packages/client-runtime` plus one SVG component in `apps/web`, which desktop wraps.

**Tech Stack:** React 19, Tailwind CSS 4, Effect atoms, Electron, Vite+ (`vp`), `sips` for drawing images.

**Spec:** [Dum-E rebrand design](../specs/2026-12-31-dum-e-rebrand-design.md)

## Global Constraints

- Pine `#0B3B36`, White `#FFFFFF`, Yolk `#FFD23F`, Mist `#E4EFEA`. Coral `#F0525A` and Sky `#8FD0FF` appear only in mascot moods.
- Text reaches 4.5:1 on every surface it appears on, including selected rows.
- On light surfaces Yolk is only a fill with Pine text or a Pine outline. Never text, a link or a thin icon.
- Diff, syntax and terminal text colours do not change. "Info" and "modified file" stay blue.
- Code, diffs and terminals keep their monospace font.
- The five other built-in themes do not change.
- Nothing loops. A pose change plays once, in under 1.2 seconds. Reduced motion switches instantly.
- The sidebar header holds only the mascot and the name, plus the existing desktop back and forward buttons.
- Interface text goes through `<T>`, `gt` or `msg`. The mascot's joke quotes are not used.
- Existing icon paths stay the same. No new runtime dependency except `@fontsource-variable/outfit`.
- `brand-source/` is never committed. `TRADEMARK.md` and `LICENSE` do not change.
- Never write to `~/.dume/userdata`. Never run a repo-wide `vp run check` on this Mac.
- Do not push, open a PR or start a GitHub workflow without the owner's go-ahead at that step.

## Review Focus

1. **Old saved settings:** settings that still hold `environmentIdentificationMode: "nightly-artwork"` must load without resetting anything else. Pinned in Task 5.
2. **An offline machine:** a thread that was "working" when its machine dropped must not keep the mascot working. Pinned in Task 7.
3. **Helper agents:** a parent and its subagents must count as one thread, not several. Pinned in Task 7.
4. **One question answered as another arrives:** the count stays at 1, but the mascot must still chirp for the new one. Pinned in Tasks 7 and 8.
5. **Another theme selected:** in Blossom, Grove, Ocean, Ember or Iris, "needs you" rows keep today's colours, and the mascot stays readable. Pinned in Tasks 4 and 8.

## Setup for every task

`vp` is a project dependency and is not installed globally. If Node 26.15.1 and pnpm 12.26.0 are missing, install them into a scratch folder:

```bash
npm i --prefix "$TOOLS" node@26.15.1 pnpm@12.26.0
export PATH="$TOOLS/node_modules/.bin:$PWD/node_modules/.bin:$PATH"
```

Then run `pnpm install --frozen-lockfile` from the worktree root. Before Task 1, run `vp test run apps/web/src/themePalette.test.ts packages/contracts/src/settings.test.ts packages/client-runtime/src/state/threadShell.test.ts` and record the result as the baseline.

For screenshots, use the `test-dume-app` skill with isolated state and the free Replay (dev) agent. Only the primary agent starts dev servers. Take the "before" set (spec, "How it will be checked") before Task 2.

---

### Task 1: Brand sources, icons and installer art

**Files:**

- Create: `assets/brand/` with `logo/*.svg` (5), `icon/dum-e-app-icon.svg`, `icon/dum-e-app-icon-square.svg`, `mascot/loop.svg`, `mascot/moods/*.svg` (18), `palette.json`, `palette.css`, `brand-guide.pdf`, `Outfit-LICENSE.txt`, all copied from `brand-source/`
- Create: `scripts/generate-brand-icons.ts`
- Delete: `scripts/generate-placeholder-icons.ts`
- Modify: `package.json:18`, `assets/README.md`, `assets/prod/logo.svg`, every file in `BRAND_ASSET_PATHS`, the six public icons in `apps/web/public/`
- Modify: `apps/desktop/resources/dmg/dmg-background-latest.svg`, `dmg-background-nightly.svg`

**Interfaces:**

- Consumes: `BRAND_ASSET_PATHS`, `DEVELOPMENT_PUBLIC_ICON_OVERRIDES` from `scripts/lib/brand-assets.ts`; `encodePngIco`, `WINDOWS_ICON_SIZES` from `scripts/lib/icon-export.ts`
- Produces: `vp run icons:brand`, which redraws every committed icon

- [ ] **Step 1: Copy the sources** listed above. Leave GIFs, PNGs, boards and `.woff2` files behind.

- [ ] **Step 2: Write `scripts/generate-brand-icons.ts`**

Compose one SVG string per output from the kit icon's two mark paths, write it to a temporary folder, and convert it with `sips -s format png -z <size> <size>`. This was tried on the kit icon at 1024px and keeps transparency. Fail with a clear message when not on macOS. Keep the channel list and size loop of the script it replaces.

| Channel     | Tile      | D         | Cap       |
| ----------- | --------- | --------- | --------- |
| production  | `#0B3B36` | `#FFFFFF` | `#FFD23F` |
| nightly     | `#FFD23F` | `#0B3B36` | `#0B3B36` |
| development | `#E4EFEA` | `#0B3B36` | `#0B3B36` |

| Output                                 | Shape                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| macOS PNG                              | 824×824 body centred in 1024×1024, transparent margin, corner radius 22% of the body |
| Universal, Windows, favicons, 192, 512 | Full-bleed tile, corner radius 22%                                                   |
| Apple touch                            | Full-bleed square, no rounding, fully opaque                                         |

- [ ] **Step 3: Replace the `icons:placeholder` script** in `package.json` with `"icons:brand": "node scripts/generate-brand-icons.ts"`, delete the old script and run `vp run icons:brand`.

Expected: `git status` lists all 27 channel files and the six public icons, and nothing else under `assets/dev`, `assets/nightly` or `assets/prod` except `logo.svg`.

- [ ] **Step 4: Replace `assets/prod/logo.svg`** with the kit's `dum-e-app-icon.svg`.

- [ ] **Step 5: Redraw both installer backgrounds.** Keep the 640×432 view box, the text, the arrow and the icon drop positions. Latest: Mist background, Pine text and arrow, `dum-e-logo-on-light` at top left. Nightly: Yolk background, Pine text and arrow, `dum-e-logo-on-yolk` at top left, no sky art. Convert each with the `sips` command in `stageDesktopDmgBackground` and look at the result.

- [ ] **Step 6: Look at the icons** at 16, 32, 180 and 1024 pixels for all three channels. The cap and the hole in the D must both be visible at 16px. Compare production with the kit's `favicon-16.png`.

- [ ] **Step 7: Rewrite `assets/README.md`**: what each folder holds, how to redraw icons, which colour is which build, and that the owner's full kit is not in the repository.

- [ ] **Step 8: Check and commit**

Run: `vp run check scripts/generate-brand-icons.ts scripts/lib package.json`
Expected: no errors.

```bash
git add assets scripts package.json apps/web/public apps/desktop/resources/dmg
git commit -m "feat: replace placeholder icons with Dum-E artwork"
```

---

### Task 2: Base colours

**Files:**

- Modify: `apps/web/src/index.css:1313-1484` (`:root` and `[data-app-sidebar]`, light and dark)
- Modify: `packages/shared/src/themePalettes.ts:113-240` (`DUME_LIGHT_THEME_COLORS`, `DUME_DARK_THEME_COLORS`), `packages/shared/src/themeColors.ts:23-31`, `packages/shared/src/themePreview.ts:9-21`
- Modify: `apps/web/src/themePalette.ts:429-439`, `apps/web/src/components/settings/ThemePreviewCircles.tsx:39-58`
- Modify: `apps/web/index.html:15-34`, `:396-405`, `:493-515`, `apps/web/public/manifest.webmanifest`, the `theme-color` meta tag
- Modify: `apps/desktop/src/window/DesktopWindow.ts:193`, `apps/desktop/src/app/DesktopStartupRecovery.ts:264`, `apps/desktop/src/window/frontend.css`, `apps/desktop/src/preview/Annotation.css`, `apps/desktop/src/preview/Manager.ts:135-153`, `apps/web/src/browser/annotationTheme.ts`
- Regenerate: `apps/desktop/src/preview/AnnotationStyles.generated.ts`

**Interfaces:**

- Produces: the CSS tokens below. Later tasks use `--primary`, `--sidebar`, `--foreground` and `--background`.

- [ ] **Step 1: Set the base tokens.** Use these values in `index.css` and the matching roles in `DUME_*_THEME_COLORS`.

| Token                                                      | Light                | Dark                 |
| ---------------------------------------------------------- | -------------------- | -------------------- |
| background, chrome, toolbar, terminal background           | `#FFFFFF`            | `#071F1C`            |
| card, secondary, muted, message surface, code background   | `#EFF5F2`            | `#0D2925`            |
| popover, toolbar control                                   | `#FFFFFF`            | `#12332E`            |
| accent (hover surface)                                     | `#E4EFEA`            | `#12332E`            |
| foreground and every main text role                        | `#0B3B36`            | `#E4EFEA`            |
| muted foreground, placeholder, secondary label, muted icon | `#435E58`            | `#9DB8B0`            |
| border                                                     | `#CFDFD8`            | `#1B3B36`            |
| input border                                               | `#B9CEC5`            | `#28504A`            |
| primary, focus ring, update, message action                | `#0B3B36`            | `#FFD23F`            |
| primary foreground                                         | `#FFFFFF`            | `#0B3B36`            |
| error foreground                                           | `#A81E27`            | `#FF8087`            |
| success foreground                                         | `#0F6642`            | `#5FD39A`            |
| warning, warning foreground                                | `#F97316`, `#8F4400` | `#FF8A3D`, `#FFA25C` |
| sidebar                                                    | `#E4EFEA`            | `#051916`            |
| sidebar row hover, sidebar control                         | `#D8E7E0`            | `#0A2A26`            |
| sidebar row active and selected                            | `#CADDD5`            | `#0B3B36`            |

Leave `--info*`, `--read-aloud-*`, `--diff-*`, search match, and the `--error` and `--success` fills unchanged. Set the terminal cursor and selection from the primary colour instead of blue. In `[data-app-sidebar]`, repeat the same values; do not leave any `zinc`, `neutral` or `#000` value there.

- [ ] **Step 2: Remove the black overrides.** `getStandardThemeColors("dark")` returns `DUME_DARK_THEME_COLORS` decoded, with no `canvas` override. `STANDARD_WEB_PAINTED_COLORS` drops the values that now match the shared palette; delete it if it becomes empty.

- [ ] **Step 3: Update the other copies** in the file list. Startup and first-window backgrounds are `#FFFFFF` and `#071F1C`. The startup accent is `#0B3B36` light and `#FFD23F` dark. The web manifest uses `#0B3B36` for both colours. Rebuild the annotation styles with `node apps/desktop/scripts/build-preview-annotation-css.mjs`.

- [ ] **Step 4: Check contrast with a temporary script** in the scratch folder, not committed. Read the final values from `DUME_LIGHT_THEME_COLORS` and `DUME_DARK_THEME_COLORS`, take success from `index.css` because the shared palette has no such role, and test main text, muted text, error, warning, update and success against canvas, surface, popover, sidebar, row hover and row active.

Expected: every pair is at least 4.5. If one fails, darken (light) or lighten (dark) the text colour, never the surface.

- [ ] **Step 5: Search for leftovers**

```bash
git grep -nE '0\.217 264|0\.21 264|#4f46e5|#818cf8|#1b4ed8|#8b9cff|#161616' -- apps packages ':!*.test.*'
```

Expected: only `apps/server/src/project/ManagedProjectFolders.ts`, which is a set of folder colours and stays.

- [ ] **Step 6: Run the affected tests and fix expectations** that name the old values.

Run: `vp test run apps/web/src/themePalette.test.ts apps/web/src/hooks/useEnvironmentTheme.test.ts packages/shared/src/themeCss.test.ts apps/desktop/src/window/DesktopWindow.test.ts`
Expected: PASS.

- [ ] **Step 7: Look at it.** In light and dark: home, a thread with a diff and code, settings, a dialog, a menu, the terminal, a toast. Then select Blossom and Ocean and confirm they look as before.

- [ ] **Step 8: Commit** as `feat: make Dum-E colours the base look`.

---

### Task 3: Outfit

**Files:**

- Modify: `apps/web/package.json:32`, `pnpm-lock.yaml`, `apps/web/src/main.tsx:6`, `apps/web/src/epubPreviewMain.tsx:5`
- Modify: `apps/web/src/index.css:213`, `apps/web/src/appearanceFonts.ts:13`, `apps/web/index.html` (body font), `apps/web/src/components/sidebar/SidebarThreadRow.tsx:722-725`

- [ ] **Step 1: Swap the package.** Remove `@fontsource-variable/inter`, add `@fontsource-variable/outfit` at `^6.0.1`, and update both imports.

- [ ] **Step 2: Set the default stack** in all three places to `"Outfit Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`. Outfit comes first: today macOS uses the system font before Inter.

- [ ] **Step 3: Recheck icon alignment.** `TopStatusIcon` is nudged by half a pixel for Inter. Compare against Outfit at 2x zoom, and keep, change or remove the nudge along with its comment.

- [ ] **Step 4: Verify in the app**: semi-bold text is not synthesised; a running timer does not shift its neighbours (Outfit has equal-width digits, confirmed); a thread title in Japanese and one in Cyrillic still render; a custom font in Settings still wins; no font request leaves the server.

- [ ] **Step 5: Check and commit**

Run: `git grep -n 'Inter Variable\|fontsource-variable/inter' -- apps packages` and expect no output. Run `vp run check apps/web/src/appearanceFonts.ts apps/web/src/main.tsx`.
Commit as `feat: use Outfit for interface text`.

---

### Task 4: "Needs you" colour and chat links

**Files:**

- Modify: `apps/web/src/index.css` (new role; `.chat-markdown a` at `:2314` and `:2358`)
- Modify: `apps/web/src/components/sidebar/SidebarThreadRow.tsx:756-776`, `:841-866`
- Modify: `apps/web/src/components/Sidebar.logic.ts:1268-1290`
- Test: `apps/web/src/components/Sidebar.logic.test.ts`

**Interfaces:**

- Produces: these tokens, each with a matching Tailwind colour utility

| Token                                                    | Base light | Base dark | Other themes, light / dark  |
| -------------------------------------------------------- | ---------- | --------- | --------------------------- |
| `--attention` (label fill)                               | `#FFD23F`  | `#FFD23F` | transparent                 |
| `--attention-foreground` (answer, action on the fill)    | `#0B3B36`  | `#0B3B36` | indigo-600 / indigo-300     |
| `--attention-approval-foreground` (approval on the fill) | `#0B3B36`  | `#0B3B36` | `var(--warning-foreground)` |
| `--attention-text` (answer, action with no fill)         | `#0B3B36`  | `#FFD23F` | indigo-600 / indigo-300     |
| `--attention-approval-text` (approval with no fill)      | `#0B3B36`  | `#FFD23F` | amber-600 / amber-300       |
| `--attention-dot` (answer, action)                       | `#FFD23F`  | `#FFD23F` | indigo-500 / indigo-300     |
| `--attention-approval-dot`                               | `#FFD23F`  | `#FFD23F` | amber-500 / amber-300       |

- [ ] **Step 1: Add the tokens** to `:root` and its dark variant, and the last column under `html[data-theme-id]:not([data-theme-id=""])`.

- [ ] **Step 2: Use it for approval, input and action.** In `ThreadTopStatusLabel` these three get a rounded label with a Yolk fill and Pine text and icon. The row height must not change in any of the five `variant`s. In `resolveThreadStatusPill`, approval uses `text-attention-approval-text` and `bg-attention-approval-dot`, and "Needs you" and "Awaiting Input" use `text-attention-text` and `bg-attention-dot`. In the base light look the dots get a Pine outline. Update existing assertions in `Sidebar.logic.test.ts` that name the old classes. Add no new test.

- [ ] **Step 3: Restyle links in chat.** Colour `var(--primary)`, always underlined, with `text-underline-offset: 3px`. Keep the existing exclusions for file links and context chips. In other themes links keep their current colour and get the underline too.

- [ ] **Step 4: Verify in the app** with Replay threads in all three states, in light, dark and Blossom, for every row style: card, slim, folder, folder-multiline and outline. Check links inside a reply, a table and a user message.

- [ ] **Step 5: Test and commit**

Run: `vp test run apps/web/src/components/Sidebar.logic.test.ts`
Expected: PASS. Commit as `feat: mark waiting threads in yellow and underline chat links`.

---

### Task 5: Remove the header artwork setting

**Files:**

- Delete: `apps/web/src/components/SidebarStageBackdrop.tsx`, after moving `useEnvironmentStageLabel` to `apps/web/src/hooks/useEnvironmentStageLabel.ts` if anything outside this task still uses it
- Modify: `packages/contracts/src/settings.ts:208-218`, `:474-476`
- Modify: `apps/web/src/components/sidebar/SidebarChrome.tsx`, `AppSidebarLayout.tsx:334-335`, `chat/ComposerPrimaryActions.tsx:314`, `:355`, `:536`, `settings/AppearanceSettingsPanel.tsx`, `settings/SettingsPanels.tsx:507`, `:748`, `settings/settingsSearch.ts:437`, `hooks/useSettings.ts:402-432`
- Modify: `apps/web/src/themePalette.ts:148`, `:519`, `packages/shared/src/themePalettes.ts` (`sidebarArtwork`), `apps/web/src/index.css` (`--stage-*`, `--sidebar-stage-fade`, `sidebar-stage-backdrop`)
- Test: `packages/contracts/src/settings.test.ts`, plus the mocks in `ComposerPrimaryActions.browser.test.tsx`, `useQueuedRunEdit.browser.test.tsx`, `DesktopClientSettings.test.ts` and `themePalette.test.ts`

- [ ] **Step 1: Write the test** in `settings.test.ts`, using the client settings decoder that file already uses:

```ts
it("loads settings saved before the header artwork setting was removed", () => {
  const decoded = decodeClientSettings({
    environmentIdentificationMode: "nightly-artwork",
    confirmThreadArchive: true,
  });
  expect(decoded.confirmThreadArchive).toBe(true);
  expect(decoded).not.toHaveProperty("environmentIdentificationMode");
});
```

- [ ] **Step 2: Run it.** `vp test run packages/contracts/src/settings.test.ts`. Expected: FAIL on the second assertion.

- [ ] **Step 3: Remove the setting and everything that only it used**, following the file list. The header's sidebar toggle and history buttons use the `ghost` style. If nothing else uses the `media-navigation` button style, keep it only for `ExpandedImageDialog.tsx`. A custom theme file that still contains `sidebarArtwork` must import without an error.

- [ ] **Step 4: Confirm nothing is left**

```bash
git grep -nE 'nvironmentIdentification|StageBackdrop|stage-(art|night|fade)|sidebarArtwork' -- apps packages
```

Expected: only the new test, and any test proving that old theme files still import.

- [ ] **Step 5: Test and commit**

Run: `vp test run packages/contracts/src/settings.test.ts apps/web/src/themePalette.test.ts apps/desktop/src/settings/DesktopClientSettings.test.ts` and `vp run check packages/contracts/src/settings.ts apps/web/src/components apps/web/src/hooks`
Expected: PASS, no errors. Commit as `refactor: remove the sidebar header artwork setting`.

---

### Task 6: Logo, mark and mascot components

**Files:**

- Create: `apps/web/src/components/brand/brandPaths.ts`, `DumeLogo.tsx`, `DumeMark.tsx`, `Mascot.tsx`, `mascot.css`
- Delete: `apps/web/src/components/DumeWordmark.tsx`, `dumeWordmarkPath.ts`
- Modify: `chat/TimelineToolActivityIcon.tsx:7`, `:224`, `chat/V2LifecycleRow.tsx:85`, `:194`, `ui/standalone-page.tsx`, `sidebar/SidebarChrome.tsx:21`, `:201`

**Interfaces:**

- Produces:

```ts
export type MascotPose =
  | "ready"
  | "working"
  | "needs-you"
  | "failed"
  | "done"
  | "asleep"
  | "confused";
export function Mascot(props: {
  readonly pose: MascotPose;
  /** Changing it replays the current pose's one-time movement. */
  readonly playKey?: string | number;
  /** "auto" adds the Pine tile in light mode only. */
  readonly tile?: "auto" | "always" | "none";
  readonly className?: string;
}): React.ReactElement; // decorative: aria-hidden
export function DumeLogo(props: { readonly className?: string }): React.ReactElement; // role="img", label "Dum-E"
export function DumeMark(props: React.SVGProps<SVGSVGElement>): React.ReactElement; // one colour, currentColor
```

- [ ] **Step 1: Add the shared shapes** to `brandPaths.ts`, copied from the kit: the D outline without its eye, the two cap halves, the joined cap and the full logo's shapes. `DumeLogo` draws letters in `currentColor` and accents in `#FFD23F`, view box `-6 -14 546 200`. `DumeMark` is the D with its eye cut out plus the cap, view box `-6 -14 142 200`.

- [ ] **Step 2: Build `Mascot`.** One inline SVG, view box `-34 -22 228 228` with the tile and `-8 -22 200 208` without. The pose is a `data-pose` attribute and CSS moves the parts. Resting values come from the kit's mood files:

| Pose      | Cap                                                                    | Eye (x, y, w, h, radius) | Other               |
| --------- | ---------------------------------------------------------------------- | ------------------------ | ------------------- |
| ready     | 31°                                                                    | 30, 95, 50, 50, 25       |                     |
| working   | 90°, scale .84                                                         | 39, 95, 50, 50, 25       |                     |
| needs-you | 90°, scale .84, halves ±12°                                            | 39, 95, 50, 50, 25       | two hops of 9 units |
| failed    | hidden; cap on the floor at `translate(118 154) rotate(110) scale(.9)` | 28, 93, 54, 54, 27       |                     |
| done      | 8°, lifted and tilted as in `done.svg`                                 | 33, 87, 50, 50, 25       | one hop             |
| asleep    | 44°                                                                    | 24, 107, 62, 26, 13      |                     |
| confused  | as in `confused.svg`, with its question marks                          | as in the file           |                     |

The eye takes the colour behind it: Pine on a tile, otherwise `var(--sidebar)` by default through a `--mascot-eye` variable that callers can set. Each transition is 500ms or less and each hop animation has a fixed count. Do not play anything on first mount. Under `prefers-reduced-motion: reduce` or the app's own reduced-motion setting, turn off all transitions and animations.

- [ ] **Step 3: Replace the old mark.** Small in-app marks use `DumeMark`. `StandalonePageHeader` uses `DumeLogo` at 28px high in place of the mark and text. The sidebar uses `DumeMark` for now; Task 8 replaces it.

- [ ] **Step 4: Verify** each pose on a temporary page, in light, dark and Iris, at 36px and 96px. In the browser's performance panel, confirm that no frames are painted two seconds after a pose change. Delete the temporary page.

- [ ] **Step 5: Check and commit**

Run: `git grep -n 'DumeWordmark\|DUME_WORDMARK' -- apps packages scripts` and expect no output. Run `vp run check apps/web/src/components/brand apps/web/src/components/ui/standalone-page.tsx`.
Commit as `feat: add the Dum-E logo and mascot components`.

---

### Task 7: Summing up all agents

**Files:**

- Create: `packages/client-runtime/src/state/agentMood.ts`, `agentMood.test.ts`
- Modify: `packages/client-runtime/package.json:185` (export `./state/agent-mood`)

**Interfaces:**

- Consumes: `resolveThreadListRowStatus`, `hasUnseenCompletion`, `effectiveSnoozed`
- Produces:

```ts
export type AgentMood = "needs-you" | "failed" | "working" | "done" | "ready" | "asleep";
export interface AgentMoodSummary {
  readonly mood: AgentMood;
  /** Threads behind the mood; 0 for ready, idle and disconnected. */
  readonly count: number;
  readonly asleepReason: "idle" | "usage-limit" | "disconnected" | null;
  /** Sorted keys of the threads that need the user, so a new one can be told from an old one. */
  readonly needsYouKeys: ReadonlyArray<string>;
}
export const AGENT_REST_AFTER_MS = 30 * 60 * 1_000;
export function summarizeAgentMood(input: {
  readonly threads: ReadonlyArray<AgentMoodThread>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly now: string;
}): AgentMoodSummary;
export function sameAgentMood(a: AgentMoodSummary, b: AgentMoodSummary): boolean;
```

`AgentMoodThread` is the `Pick` of `EnvironmentThreadShell` those helpers need, plus `id`, `environmentId`, `archivedAt`, `settledOverride`, `lineage` and `lastVisitedAt`.

- [ ] **Step 1: Write the tests** as one table in `agentMood.test.ts`. Build threads with a small local `thread(overrides)` helper. `now` is `2026-12-31T12:00:00.000Z`.

| Case                                                                     | Expected mood, count, reason |
| ------------------------------------------------------------------------ | ---------------------------- |
| One waiting for approval, one failed, two working                        | needs-you, 1                 |
| One waiting for an answer, one for an action                             | needs-you, 2                 |
| One unseen failure, two working                                          | failed, 1                    |
| A failure already opened, nothing else, ended 5 minutes ago              | ready, 0                     |
| One preparing, one working, one waiting on a child thread                | working, 3                   |
| One working, one unseen finish                                           | working, 1                   |
| Two unseen finishes                                                      | done, 2                      |
| Everything seen, last run ended 29 minutes ago                           | ready, 0                     |
| Everything seen, last run ended 31 minutes ago                           | asleep, 0, idle              |
| Only a usage-limited thread                                              | asleep, 1, usage-limit       |
| A usage-limited thread and one working                                   | working, 1                   |
| A working thread on a machine that is not live, plus a live idle machine | asleep, 0, idle              |
| No live machine, one cached working thread                               | asleep, 0, disconnected      |
| Working threads that are archived, snoozed or settled                    | asleep, 0, idle              |
| A working parent and two working subagents (unlisted lineage)            | working, 1                   |
| No threads, one live machine                                             | asleep, 0, idle              |

Add one more test for `sameAgentMood`: equal counts with different `needsYouKeys` are not the same.

- [ ] **Step 2: Run them.** `vp test run packages/client-runtime/src/state/agentMood.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `summarizeAgentMood` and `sameAgentMood`.** One pass over the threads. "Recent" is the newest of each thread's `latestRun` `completedAt`, `startedAt` or `requestedAt`. Do not use `updatedAt`, which also moves on renames.

- [ ] **Step 4: Run them again.** Expected: PASS. Then `vp run check packages/client-runtime/src/state/agentMood.ts`.

- [ ] **Step 5: Commit** as `feat: summarise all agents into one mood`.

---

### Task 8: The live mascot in the sidebar

**Files:**

- Create: `apps/web/src/state/agentMood.ts`, `apps/web/src/components/sidebar/SidebarMascot.tsx`, `sidebarMascot.logic.ts`, `sidebarMascot.logic.test.ts`
- Modify: `apps/web/src/components/sidebar/SidebarChrome.tsx:66-215`

**Interfaces:**

- Consumes: `summarizeAgentMood`, `sameAgentMood`, `Mascot`, `environmentThreadShells.quietThreadShellsAtom` and `delegatedUnderParentAtom`, `liveShellEnvironmentIdsAtom`, `filterVisibleThreadListThreads`, `useNowMinute`
- Produces:

```ts
export function useAgentMood(): AgentMoodSummary; // stable reference while sameAgentMood holds
export function agentMoodLabel(summary: AgentMoodSummary, gt: ReturnType<typeof useGT>): string;
export function nextPlayKey(
  playKey: number,
  previous: AgentMoodSummary,
  next: AgentMoodSummary,
): number;
```

- [ ] **Step 1: Test `nextPlayKey`:** it goes up by one when both moods are `needs-you` and `next.needsYouKeys` holds a key `previous` did not; unchanged when a key only leaves, when the mood changes, and when nothing changes. Run it and expect FAIL.

- [ ] **Step 2: Implement it and `agentMoodLabel`.** Exact words, plural-aware through `gt`: "1 needs you" / "2 need you", "1 failed", "3 working", "2 finished", "Ready", "Nothing running", "Not connected", "1 waiting for its usage limit" / "2 waiting for their usage limits". Run the test and expect PASS.

- [ ] **Step 3: Implement `useAgentMood`.** Filter with `filterVisibleThreadListThreads`, resolve last-visited times the way `ThreadStatusIndicators.tsx:1243` does, and re-evaluate on the minute tick. Return the previous object when `sameAgentMood` is true, so streaming output never re-renders the header.

- [ ] **Step 4: Rebuild the header brand.** `SidebarBrand` shows the mascot at 36px (32px where the title bar is 40px high) with `tile="auto"`, then "Dum-E" in bold. No other text. Remove `hidden md:flex`, so it also shows at phone width beside the toggle. The link's accessible label is "Dum-E home, " followed by the mood words, and hovering or focusing shows only the mood words in the shared tooltip. Do not add a live region. `SidebarBrandWidthProbe` measures the new width without subscribing to the mood.

- [ ] **Step 5: Verify in the app** with Replay threads:
  - all six poses, and a second question chirping once more
  - opening the app while threads are working shows the pose without movement
  - reduced motion
  - light, dark, Blossom and Iris
  - phone width, the sidebar closed and reopened, and the desktop app beside the Mac window buttons and in full screen
  - stopping a second connected server while its thread is working
  - React DevTools shows no header re-render while a thread streams

- [ ] **Step 6: Check and commit**

Run: `vp test run apps/web/src/components/sidebar/sidebarMascot.logic.test.ts` and `vp run check apps/web/src/components/sidebar apps/web/src/state/agentMood.ts`
Expected: PASS, no errors. Commit as `feat: show what all agents are doing with a live mascot`.

---

### Task 9: Quiet screens and README

**Files:**

- Modify: `apps/web/index.html:416-431`, `:693-694`, `apps/web/src/lib/bootError.ts:307-317`
- Modify: `onboarding/WelcomePage.tsx:377-415`, `NoProjectsHero.tsx`, `HostedEmptyState.tsx`, `PageEmptyState.tsx`, `workflows/WorkflowsEmpty.tsx`, `settings/ArchivedThreadsPanel.tsx:400`, `:491`, `settings/ScheduledTasksSettings.tsx:840`, `routes/__root.tsx:121`, `:264`
- Modify: `README.md`

- [ ] **Step 1: Startup.** Replace the image with the full logo as inline SVG, 200px wide, letters in `currentColor`. Startup progress and its text stay below it without overlapping. Startup failure shows the still "failed" mascot, 72px, above the heading. This code runs before React, so copy the resting shapes in as static SVG.

- [ ] **Step 2: Place the mascot**, 96px, `tile="auto"`:

| Screen                                                   | Pose     | Notes                                                                                           |
| -------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| Welcome                                                  | ready    | One blink on arrival. "Smart agents. Dumb simple." beside it, above the existing headline       |
| No projects                                              | ready    | Above "What should we work on?"                                                                 |
| No computer connected                                    | asleep   |                                                                                                 |
| Archive, scheduled tasks, workflows with nothing in them | asleep   | Give `PageEmptyState` and `WorkflowsEmpty` an optional `media` prop that replaces the icon tile |
| Unexpected error                                         | failed   | In `RootRouteErrorView`, above the title                                                        |
| Page not found                                           | confused |                                                                                                 |

`WorkflowsEmpty` is also used for load failures and "nothing selected". Those keep the plain icon, as do pull request, issue and search lists.

- [ ] **Step 3: README.** Replace the heading with a `<picture>` that uses `dum-e-logo-on-pine.svg` for dark and `dum-e-logo-on-light.svg` for light, alt text "Dum-E", and put the tagline under it. Keep the "unofficial fork" statement and the licence section unchanged.

- [ ] **Step 4: Verify** every screen in the table in light and dark, and at phone width. Trigger the startup failure by blocking the main script in the browser. Confirm that the setup action on the welcome page is visible without scrolling at 1280×800.

- [ ] **Step 5: Check and commit**

Run: `vp run check apps/web/src/components/onboarding apps/web/src/components/PageEmptyState.tsx apps/web/src/lib/bootError.ts apps/web/src/routes/__root.tsx`
Commit as `feat: add the logo and mascot to quiet screens`.

---

### Task 10: Docs and the full walk-through

**Files:**

- Modify: `docs/user/appearance.md`, `PLAN.md` item 2, `docs/internals/10_web-ui.md`

- [ ] **Step 1: Update the docs.** `appearance.md`: Dum-E is the base look, Outfit is the default font, and what each mascot pose means. Remove any mention of environment identification. `PLAN.md` item 2: done, except the layered Mac icon. `10_web-ui.md`: two rules only, that Yolk is never text on light surfaces and that the mascot never loops.

- [ ] **Step 2: Take the "after" set** of the same screens as the "before" set, in light and dark.

- [ ] **Step 3: Build the Mac app locally** and check the Dock icon, the installer window, the first window colour in light and dark, and the browser annotation tool.

- [ ] **Step 4: Run every focused test from Tasks 2 to 8 again**, then `vp run check:changed`, watching memory. If it nears the limit, stop it and check by path.

- [ ] **Step 5: Commit** as `docs: describe the Dum-E look`. Tell the owner to copy `brand-source/` somewhere safe before this worktree is removed.

---

### Task 11: Layered Mac icon

This needs the owner's go-ahead, because it pushes the branch and runs a GitHub workflow. If it fails, revert this task's commit and leave the item open in `PLAN.md`.

**Files:**

- Create: `assets/brand/mac/Dum-E.icon/` (`icon.json` and one SVG each for the D and the cap)
- Modify: `.github/workflows/release.yml:40`, `scripts/build-desktop-artifact.ts:2392-2421`, `:2713`, `:2741-2744`

- [ ] **Step 1: Read Apple's current Icon Composer and `actool` documentation**, and confirm that GitHub's `macos-26` runner includes Xcode 26. Do not rely on memory for the file format or the flags.

- [ ] **Step 2: Write the layered icon:** Pine background, the D as one layer and the cap as another. Production only; nightly and development keep flat icons.

- [ ] **Step 3: Compile it during the Mac build.** When `xcrun --find actool` succeeds and the build is production, compile to `Assets.car`, ship it in the app's `Resources` folder and set `CFBundleIconName`. Otherwise log one line and continue with `icon.icns`, which always ships.

- [ ] **Step 4: Confirm the fallback here.** This Mac has no Xcode. A local build must succeed with the flat icon.

- [ ] **Step 5: With approval, push the branch and run the Release workflow by hand on it.** By the runbook, a manual run publishes nothing. Install the resulting Mac app and check that its Dock icon has no grey tile, in light, dark and tinted appearance.

- [ ] **Step 6: Commit** as `feat: ship a layered macOS icon`, and close the item in `PLAN.md`.
