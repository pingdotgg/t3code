# Bundle size

Measure small `effect/ui` clients with Vite against the packed `effect` package. Run from the repository root after `pnpm build`:

```sh
pnpm bundle-size-ui [--app <name>]... [--development] [--package <dir>] [--json <file>] [--base <file>] [--output <file>]
```

Each bundle must pass its happy-dom checks before its size is reported. The fixtures are:

- `effect-only.ts`: the Effect-only client baseline.
- `counter.ts`: a counter with increment and decrement buttons.
- `features.ts`: a Layer-provided component, a slot, a failure fallback, and a failure count.
- `menu.ts`: an `effect/ui/kit` menu with a trigger, positioner, popup, and item.

All three UI apps are measured by default. `Added gzip B` is each app's gzip size minus the separately bundled Effect-only client. The `Δ` columns compare the app with an earlier measurement supplied by `--base`.

| Option          | Effect                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------- |
| `--app`         | select `counter`, `features`, or `menu`; repeat to select multiple apps                   |
| `--development` | bundle without the `production` export condition, keeping development-only checks         |
| `--package`     | path to the built `effect` package directory to pack (defaults to `packages/effect`)      |
| `--json`        | write measurements as JSON for a later comparison                                         |
| `--base`        | compare with an earlier `--json` file; an older single-app file compares the counter only |
| `--output`      | write the Markdown section body (without heading) to a file                               |

If the `--base` file is missing, the report says `Base measurement unavailable.` and omits the delta columns. With an existing base file, app deltas are `n/a` when matching measurements are missing or invalid, or the development setting differs.

The report is printed to stdout and appended to `$GITHUB_STEP_SUMMARY` when that variable is set. CI includes it in the PR comment's **UI Bundle Size** section.
