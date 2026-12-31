# Type benchmarks

Measures the type-checking cost of children bound with `children` on `Component.define` against the same shapes written inline with `h`, as on `main`.

Run from the repository root:

```sh
node packages/effect/benchmark/ui/types/run.mjs [--main] [--lsp] [--sessions <n>] [--json <file>] [--base <file>]
```

Counts are instantiations from `tsc --singleThreaded --extendedDiagnostics` (TypeScript 7) with the Effect plugin off. `--singleThreaded` makes the count independent of how files are split across checker threads.

| Flag            | Effect                                                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--lsp`         | Also times `tsc --lsp --stdio` on the 100-wide owner: diagnostics after an edit and a completion at `h.`, the median of 10 edits, for each of `--sessions` sessions that measure the inline owner and then the bound one. |
| `--main`        | Writes only the inline fixtures, for a checkout of `main`.                                                                                                                                                                |
| `--json <file>` | Writes the results to `file`.                                                                                                                                                                                             |
| `--base <file>` | Reads a `--main` run's `--json` and compares with it.                                                                                                                                                                     |

The script exits non-zero when a fixture fails to type-check or a bound shape goes over its ceiling.

## Fixtures

The fixtures are written to `tmp`. `owner` and `deep` are written twice: `inline-*` declares each child in the view with `h`, as on `main`, and `bound-*` binds each child in `children` with `Component.child` or `Component.childMany` and places it with `h.children`.

| Shape    | What it is                                                                                                                                                                                                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leaves` | 100 components, each with props, a Model, a message and one event.                                                                                                                                                                                                                                                                                                                 |
| `owner`  | One component over all 100: a third always there, a third behind a condition and a third from a list, every one with props and an `onEmit` handler. The bound owner binds the first third with `Component.child`, the second with `model.selected !== null && Component.child(...)` and the lists with `Component.childMany` over `model.order`, and places them all in one `div`. |
| `deep`   | A chain of components, each one the child of the one above, 8 and 16 long. In the bound chain each level binds the one below in `children` and places it with `h.children.below()`.                                                                                                                                                                                                |

A file that only imports the library measures what the library itself costs a file that uses it. The deep chains are reported with that cost taken off.

For `--lsp`, each edit adds a comment line at the top of the owner, so the completion position moves down a line with every edit. The script answers requests the server sends, such as `workspace/configuration`.
