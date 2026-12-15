Build the home screen of "Infinite Arch Factory," the desktop cockpit for Randy Archambault's software factory. It is a page inside a T3 Code fork (`apps/web`). Read the full spec in `factory/FACTORY-SPEC.md` first.

Copy: use the section names and labels from the spec's checklist (Foreman, Jobs, Crews, Team, Needs you, PRs and merges, Bake-offs, Spec chat, Projects, Macs) and the real data in `~/Code/.factory-fixtures/factory-snapshot.json` (kept outside the repo because this fork is public). Same sections in every version. Change layout, type, spacing, framing and motion only. The line "Every arch opens onto another path." appears once, quietly, in the header or footer.

Conversion goal: Randy acts on what needs him. The primary call to action on every version is the Needs you inbox: its count and first item are visible without scrolling at 1440 and at 390, and answering or opening an item is one click.

Intent: Randy opens the app between meetings. Within 3 seconds he should know: what is building right now, who is building it (crew and model), what is blocked, and what needs him. It should feel like a calm, trustworthy almanac kept by a good foreman, not a stock dashboard. Dense where it has to be (jobs, PRs), quiet everywhere else.

Guardrails. Always: light only, cream #F2EDE3 ground, forest #15201A for text, antique gold #7A5F18 as the single accent; Cormorant Garamond for display, Inter for body and data, tabular numbers; ruled lines, small caps labels and times as marginalia; real data from the snapshot, with empty and error states designed too (no jobs, crew capped, probe failed, other Mac snapshot stale); every crew name and exact model id visible on each job; WCAG AA; visible focus; 44px targets; phone first at 390px; prefers-reduced-motion respected. Build inside the T3 web app with its `components/ui` primitives and Tailwind, following `docs/internals/10_web-ui.md`.
Never: a dark theme or dark panels; gradients, purple, glossy 3D, emoji; T3 Code name, logo or icons; fake numbers or made-up jobs presented as real; controls for another Mac; showing keys or tokens; em dashes; orange or Oswald (the sister brand's).

IMAGES. No photographs on this screen. You may generate non-photographic supporting art only: contour linework, ruled paper texture, small illustrated marks, an Infinite Arch monogram built from type. Save each generated asset's prompt next to it. Pick each direction's assets ONCE and share them between both builds in the bake-off.

BAKE-OFF: impeccable vs taste. Build every direction twice, once with each design skill, so the skills compete on the same brief.

- impeccable: `.agents/skills/impeccable/`. Builds go in factory/bakeoff/impeccable/v1/ ... impeccable/v5/.
- taste: the design-taste-frontend skill (install with `npx skills add https://github.com/Leonxlnx/taste-skill --skill "design-taste-frontend"`). Builds go in factory/bakeoff/taste/v1/ ... taste/v5/.
  Keep it fair. Same data and generated assets for both builds of a direction, so the skill is the only variable. Each build uses only its own design skill: no peeking at the other build, and no borrowing from it. Same copy, intent, guardrails and direction brief for both. Do NOT blend directions. Each version commits fully to its own aesthetic.

--- DIRECTION 1 (v1): The Almanac ---
Aesthetic: a farmer's almanac for software. Dated entries, two-column ledger pages, small caps section heads, gold rules between sections, the day's weather replaced by the day's crew conditions (live, capped, reset times), jobs listed like the day's tasks with marginal notes.
Hero: today's date set large in Cormorant, under it one sentence of conditions ("4 crews live, 2 capped, 3 jobs building, 2 need you") and the Needs you list.

--- DIRECTION 2 (v2): Expedition Map ---
Aesthetic: each project is a route on a light contour map, jobs are waypoints along it, merged work is the trail behind, blocked jobs are marked camps. Generated contour linework in forest ink, gold for the current position. Lists sit beside the map for density.
Hero: the map of active projects with the Needs you camps marked in gold, the job list on the right.

--- DIRECTION 3 (v3): The Foreman's Ledger ---
Aesthetic: a bound ledger on the foreman's desk. Ruled columns for job, seat, crew, model, state; stamps for PASS, BLOCK and MERGED in gold; a crew roster page like a shift sheet; entries in ink. The densest direction.
Hero: the open ledger page of today's jobs, with the Needs you stamp column first.

--- DIRECTION 4 (v4): Ma ---
Aesthetic: Japanese restraint. One thing per band, wide yohaku, a vertical rhythm, very small type, a single thin gold rule. Only what needs Randy is large; everything else is quiet until he looks for it.
Hero: the Needs you items alone in a field of cream, the working-now count small in a corner.

--- DIRECTION 5 (v5): Workshop Board ---
Aesthetic: a cream pegboard in a craftsman's shop. Columns for queued, building, review, needs you, merged; each job a tag hung by its seat with the crew and model stamped on it; the team roster as name plates above the board.
Hero: the board itself with the Needs you column first and highlighted in gold.

When done:

1. Screenshot all ten builds at 1440, 768 and 390.
2. Judge every pair with neutral tools that belong to neither side: web-design-guidelines findings, Lighthouse (performance and accessibility), a check that every spec section and every job, crew and model from the snapshot appears, and a count of guardrail misses.
3. Cross-check: run impeccable's critique on the taste builds and taste's audit on the impeccable builds.
4. Make a blind sheet: for each direction, show the two builds side by side as A and B, with the order randomized and the skill names hidden. Put the key in a separate file.
5. For each pair, write two sentences on what each gets right for Randy glancing between meetings and one sentence on each one's biggest risk.
6. Score every direction on clarity at a glance, density, look, phone feel, readability, speed, accessibility and data fidelity. Then give a winner per direction, an overall winner, and your best single version of the ten.

Randy picks, from the blind sheet first, then the key.
