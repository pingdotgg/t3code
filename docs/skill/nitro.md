# Nitro UI

From `apps/mobile-nitro`, locate the installed CLI with
`bun -p 'require.resolve("nitro-ui-cli/package.json")'`. Read the adjacent
`package-docs.md` and the relevant SDK package README before choosing an
API. Resolve optional packages relative to the CLI manifest when necessary.

For native implementations and performance work use the corresponding
native-code and performance references distributed with that CLI. Before
an SDK upgrade run `bun run nitro-ui upgrade --json` and follow the migration
instructions returned by the installed version.
