## 2026-12-14 — Landings renumber the fork's own migrations

- When two branches add the same CodeShip migration number, the later landing renumbers its migration after main's and goes on, as it already did for upstream migrations.
- The renumbering also updates the paths that import the moved migration and the test stop points the branch adds up to it, each once. The landing stops when a later commit still names the old number.
