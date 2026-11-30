# pstack for T3 Code

T3 Code owns its pstack skills, playbooks, personas, and helpers in `content/`. They use T3's
composer, provider routing, and delegation directly. Changes belong in this repository,
including changes to `automate-maintainer` and `automate-team`.

The pack derives from [Lauren Tan's pstack](https://github.com/cursor/plugins/tree/main/pstack)
under the [MIT license](content/LICENSE). `content/UPSTREAM.json` records the reviewed upstream
revision for attribution and future comparisons. It does not control which native files ship or
whether an edited pack is refreshed.

Edit `content/` and the native runtime together. `content/roles.json` defines role defaults;
setup instructions do not define executable configuration through Markdown formatting.
`pack.json` records the pack format, version, and executable helpers so archive extraction
cannot silently remove their executable permissions. Runtime identity comes from the actual
delivered content, including file paths and executable flags.

From the repository root:

```sh
vp test run packages/pstack
vp test run apps/server/src/pstack
```

Review upstream changes against the recorded revision and apply the relevant changes directly
to this package. Preserve native tool contracts, provider choices, and custom skills; review new
host-specific instructions before adopting them. Update the provenance only after that review.
Builds and runtime use the committed native content without another repository checkout,
content-rewriting pass, or network fetch.
