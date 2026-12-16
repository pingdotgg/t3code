---
name: web-platform
description: Ship web frontends that are fast, secure and compatible, covering Core Web Vitals, bundle size, rendering strategy, browser support, security headers and end-to-end tests. Use when building or changing a web app, site or frontend build; when performance, SEO, caching or browser compatibility matter; or before releasing a frontend.
paths:
  [
    "*.tsx",
    "*.jsx",
    "*.vue",
    "*.svelte",
    "*.astro",
    "*vite.config*",
    "*next.config*",
    "*webpack*",
    "*.html",
    "*wrangler*",
    "*worker*",
  ]
---

# Web platform

The `ui-ux` skill covers states and accessibility. This one covers what the browser and network
do to the result: what loads, how fast, on which browsers, under which security policy.

## Activate when

- Adding routes, pages, data fetching, client state, a framework feature or a build-tool change.
- Changing caching, headers, service workers, edge functions or the deployment target.
- A change can affect bundle size, first load, interaction latency, SEO or browser support.

## Inputs and assumptions

- The supported browser list (`browserslist` or `AGENTS.md`), performance budgets, and the rendering
  model already in use (static, SSR, SPA, islands). Don't switch models as a side effect.
- The package manager and lockfile in the repository; no new runtime dependency without a reason and
  its size measured.

## Outputs

- The change, with its effect measured: bundle size before and after for touched entry points, and
  Core Web Vitals (LCP, INP, CLS) from a lab run on the changed pages where the stack can produce them.
- End-to-end tests (Playwright or the project's tool) for the changed workflow, run in at least one
  Chromium and one WebKit or Firefox engine when the support matrix includes them.
- Correct cache headers and asset fingerprinting for new assets; security headers kept or tightened.

## Permissions and restrictions

Do not weaken the Content-Security-Policy, add `unsafe-inline`/`unsafe-eval`, or load third-party
scripts, fonts or analytics without approval and a privacy review. Do not ship secrets to the client
bundle (anything in the bundle is public). Do not deploy to production without authorization.

## Workflow

1. Map routes, rendering mode, data loading and the build pipeline; note budgets from `AGENTS.md`.
2. Prefer the platform: semantic HTML, forms that work before JavaScript where feasible, native
   elements over custom widgets, CSS over JS for layout and animation.
3. Load less: split by route, lazy-load below-the-fold and rarely used code, size images responsively
   with explicit dimensions (prevents CLS), preload only what the first view needs.
4. Keep interactions responsive: no long tasks on input; move heavy work off the main thread or
   defer it; debounce expensive handlers.
5. Treat data as untrusted: escape output, validate on the server, use the framework's safe rendering
   paths; never build HTML from strings.
6. Measure: production build, bundle analysis, a Lighthouse or WebPageTest lab run on changed pages;
   compare with the baseline, not with intuition. Record numbers with device/throttling settings.
7. Run unit tests, the e2e suite, and an accessibility check (axe) on changed pages.

## Verification

- The production build succeeds; bundle size and lab Web Vitals for changed pages are recorded, with
  the regression budget respected or the regression approved.
- E2E tests pass on the engines in the support matrix; failures on one engine are bugs, not flakes,
  until repeated runs show otherwise.
- Response headers (CSP, HSTS, `X-Content-Type-Options`, caching) checked on a preview deployment or
  local production server.

## Failure and escalation

- No way to measure Web Vitals in this environment: report size deltas and mark vitals unverified.
- A dependency is the only way to ship the feature: state its size, license and maintenance status,
  and ask before adding it.
- A security header blocks a needed resource: narrow the policy for that origin; never disable it.

## Done when

The production build, tests and accessibility checks pass, size and performance changes are measured
against budgets, headers are intact, and nothing was deployed without authorization.
