# Desktop reference updates

Run `scripts/radar.sh` from `apps/conn-gpui` to see changes to Threadbear and Rune since
the commits in `references.pin`. The report lists security and data-loss fixes first.

```sh
scripts/radar.sh --repo threadbear
git -C .refs/threadbear show <commit>
scripts/radar.sh --bump threadbear
```

Advance a pin after reviewing how its changes affect the capabilities in [scope.md](scope.md).
Provider audits use the repository’s separate `audit-t3-providers` skill.
