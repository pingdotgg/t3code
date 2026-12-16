---
name: ui-ux
description: Build or change user interface with every state, accessible controls and visual evidence. Use when adding or changing screens, components, layouts, styles, copy or interactions in web, desktop or mobile apps; when fixing a visual or accessibility bug; or when a change needs before/after screenshots.
paths:
  [
    "*.tsx",
    "*.jsx",
    "*.vue",
    "*.svelte",
    "*.css",
    "*.scss",
    "*.html",
    "*View.swift",
    "*.storyboard",
    "*.xib",
    "*/res/layout/*.xml",
  ]
---

# UI and UX

Interfaces are done when real users can complete real workflows on every supported size, with a
keyboard and a screen reader, and screenshots prove it. Looking right in one happy-path screenshot
is not done.

## Activate when

- A screen, component, style, layout, animation or user-facing copy is added or changed.
- A visual, interaction or accessibility bug is reported.
- A design system token or shared component changes (also load `change-impact`).

## Inputs and assumptions

- The design system: tokens, components and patterns named in `AGENTS.md`. Use them; do not invent
  parallel colors, spacing or components.
- Supported platforms, sizes, themes (light/dark), locales and input methods from `AGENTS.md`.
- The user workflow and acceptance criteria. If there is a design, it is the reference; deviations
  are stated.

## Outputs

- The change covering every relevant state: loading, empty, success, partial, error, offline,
  cancelled, permission denied, very long text, large datasets.
- Accessible markup or native semantics: labels, roles, focus order, visible focus, contrast that
  meets WCAG AA, reduced-motion respect, hit targets at least 44px on touch.
- Before and after screenshots at the supported sizes and themes, plus a short interaction check
  (keyboard path, screen reader announcement of the key control).
- Tests for behavior that can regress: component or end-to-end tests for the workflow.

## Permissions and restrictions

No fake data in production UI and no placeholder integrations presented as working. Do not remove
focus outlines, disable zoom, or hide content from assistive technology to make a design match. Do
not add a UI dependency for something the platform or design system already provides. Do not change
shared tokens or components without checking their other uses.

## Workflow

1. Map the workflow and its states before writing code; list which states exist today.
2. Find the existing components and tokens for each piece. Reuse first, extend second, create last.
   When the design system has a gap (an icon, font, animation or effect), take it from
   `references/resources.md` and follow that file's license and accessibility rules.
3. Implement the states, starting from the failure and empty states rather than the happy path.
4. Make it accessible as you build: semantic elements, labels, focus management on open/close,
   errors announced and tied to their fields, no information conveyed by color alone.
5. Check responsive behavior at the smallest and largest supported sizes; no horizontal scroll at
   phone width; text survives 200% zoom.
6. Run the app and capture before/after screenshots in each theme. Walk the workflow with only a
   keyboard. Spot-check with a screen reader where the platform has one.
7. Add or update the tests that pin the workflow; run the fast profile.

## Verification

- Screenshots were taken from the running build in this session, at each supported size and theme.
- Keyboard-only walkthrough completes the workflow; focus is always visible and logical.
- Automated accessibility checks pass where the stack has them (axe, platform inspector), and
  contrast of new colors is measured, not eyeballed.
- `eng verify --profile fast` passes, including the new tests.

## Failure and escalation

- The design conflicts with accessibility: ship the accessible version and flag the conflict to the
  owner with screenshots.
- Cannot run the UI in this environment: say so; the change is unverified until someone captures
  the screenshots and walkthrough.
- A shared component change breaks another screen: load `change-impact` and fix or scope it.

## Done when

Every relevant state exists, the workflow passes keyboard and assistive-technology checks,
before/after screenshots at supported sizes and themes are attached, and the tests and fast gate
pass.
