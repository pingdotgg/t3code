# TraceDecay symbol search

**Find symbol** searches the Git checkout of the current thread in the web and desktop composer. The client sends only the search text. The server returns up to ten names, kinds and relative locations from a sample of files. An empty result can miss declarations outside that sample. The built-in search and code intelligence tools stay available.

## Set up the server

Use a regular Node process with Git installed. The server needs a matching TraceDecay package for macOS on Apple silicon, Linux x64 with glibc, or Windows x64 with MSVC. Remote clients need no native files.

Keep the package outside the web root. Its directory must contain `federation-artifacts.json` and `plugin-artifacts/installed/`. Obtain the SHA-256 digest of `federation-artifacts.json` separately from a trusted build. Anyone who controls both the package and the digest can run code on the server.

The plugin selects one compatible Node-API variant. It verifies the inventory, worker script, compressed addon and expanded addon before launch. It stages `engine.mjs` and a read-only `engine.node` in a private directory. The package must include the expanded size and digest in the addon's `gzip` field.

## Run the local pilot

From the repository root, build both remotes. Copy only the browser files to the web root and serve the Node remote on loopback. On Windows, use `py -3` if Python is installed through the Windows launcher.

```sh
vp run --filter @t3tools/plugin-tracedecay-search build:federation
node -e "require('node:fs').cpSync('packages/plugin-tracedecay-search/dist/federation/web', 'apps/web/public/federation/tracedecay-search', { recursive: true })"
python3 -m http.server 3105 --bind 127.0.0.1 --directory packages/plugin-tracedecay-search/dist/federation/node
```

In a second terminal, set the absolute package path and the trusted digest. Use the same feature selection for the web build and server. If other features are enabled, append this entry to their `plugins` array.

On macOS or Linux, run these commands.

```sh
export T3_TRACEDECAY_PACKAGE_DIR=/absolute/path/to/package
export T3_TRACEDECAY_PACKAGE_SHA256='<trusted SHA-256>'
export T3CODE_FEATURE_PLUGINS="$(node packages/plugin-tracedecay-search/scripts/selection.ts)"
vp run dev --no-seed --home-dir "$(mktemp -d)"
```

On Windows, run these commands in PowerShell.

```powershell
$env:T3_TRACEDECAY_PACKAGE_DIR = 'C:\TraceDecay\package'
$env:T3_TRACEDECAY_PACKAGE_SHA256 = '<trusted SHA-256>'
$env:T3CODE_FEATURE_PLUGINS = node packages/plugin-tracedecay-search/scripts/selection.ts
vp run dev --no-seed --home-dir (New-Item -ItemType Directory -Path (Join-Path $env:TEMP (New-Guid))).FullName
```

For the original Apple silicon pilot, leave both package variables unset and set `T3_TRACEDECAY_V12_DIR` to the trusted v12 directory with `engine.mjs` and `engine.node.gz`. Setting either package variable disables this fallback.

## Check the result

Open a saved thread with `orchestration:read` and `filesystem:read` in a Git project. Choose **Find symbol**, enter a declaration name and press Enter. Escape closes the dialog and cancels the search. The plugin runs one worker at a time. A concurrent search, an unsupported checkout or a failed integrity check makes search unavailable.

To test that state, unset the package and v12 variables and restart the server. To remove the action, remove this feature from `T3CODE_FEATURE_PLUGINS`, restart the web build and server, and stop the artifact server.
