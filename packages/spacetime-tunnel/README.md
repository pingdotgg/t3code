# Spacetime tunnel (experimental)

This package lets T3 Connect carry a host's traffic through SpacetimeDB instead of a Cloudflare
Tunnel. It is turned on with the `spacetime_tunnels` feature flag and stays off by default.

- `module/` is the SpacetimeDB module. Each tunnel is one database holding the host as owner, the
  clients it allows in, and a `frame` event table that carries the traffic.
- `src/protocol.ts` is the format of the traffic, shared by host and client.
- `src/spacetime.ts` is the host side's connection to a tunnel database
  (`apps/server/src/spacetime/` serves the host through it).
- `src/client.ts` is the client side: stand-ins for `fetch` and `WebSocket` that send requests for a
  tunnel origin (`https://<database>.tunnel.invalid`) through its database.
- `src/files.ts` is a **stub** for SpacetimeDB File Storage, described below.

## File storage stub

`src/files.ts` stands in for SpacetimeDB File Storage, which does not exist yet. Replace it once
File Storage ships.

### What File Storage is

File Storage is described in the File Storage API proposal (SpacetimeDBPrivate,
`proposals/00XX-file-storage-api.md`, draft). A database's files are immutable blobs in object
storage:

- Uploading a file returns a `FileRef`, a read capability. Uploads go to
  `POST /v1/database/:db/files`, and the module's `allow_upload` hook decides who may upload.
- Anyone holding the `FileRef` loads the bytes straight from SpacetimeDB's gateway at `url(fileRef)`.
  The gateway handles ranges, caching and the file's content type.
- The bytes never pass through reducers or tables.

### Why the tunnel needs it

The browser itself loads a host's images, videos, PDFs and downloads, through `<img src>`,
`<video src>`, iframes and links. It cannot reach a tunnel origin, and nothing can route those loads
through the tunnel the way the stand-in `fetch` routes requests.

With File Storage, the host uploads a file once and the browser loads it from SpacetimeDB like any
other URL.

### What the stub does instead

Every link the web client asks a host for goes through `createAssetEnvironmentAtoms` in
`packages/client-runtime/src/state/assets.ts`. The web client passes it `loadableAssetUrl`, which
leaves ordinary links alone. For a tunnel origin's link, it calls `TunnelFiles`:

- `publish` downloads the whole file through the tunnel's frames and keeps it as a `Blob`. It returns
  a stub `FileRef`.
- `url` returns a `blob:` URL for that `Blob`.

Compared with File Storage, the stub has these limits:

- The whole file sits in the page's memory before it shows, so a large video waits for its download
  to finish. The page keeps at most 300 files and drops the oldest.
- Every byte travels as frames. Each time the client renews a link, about every 30 minutes, the file
  downloads again.
- A `blob:` URL works only in the page that made it. The desktop app's browser panel cannot open
  one.
- An HTML file shown this way cannot load files it links to by relative path.
- EPUB previews and PDFs opened in the browser panel only recognize host links (`/api/assets/...`),
  so they do not open from a `blob:` URL.
- Only the web client has a stub. Mobile clients cannot use tunnels yet.

### How to replace it

Keep the `TunnelFiles` interface, and write a `makeTunnelFiles` to use in place of
`makeStubTunnelFiles`:

1. **Module:** add an `allow_upload` hook that lets in only the database's owner, the host.
2. **Host:** add a route the client can call through the tunnel. Given an asset link, it uploads that
   file to its tunnel database's File Storage and answers with the `FileRef`.
3. **`publish`:** calls that route.
4. **`url`:** becomes File Storage's `url(file_ref)`, a local operation with no network call:
   `${server}/v1/database/${database}/${fileRef}`.

Then delete the stub's blob cache. The links the client hands out become ordinary `https://` URLs,
which lifts every limit in the list above.
