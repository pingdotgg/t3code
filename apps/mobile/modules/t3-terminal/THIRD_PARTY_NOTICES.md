# Third-Party Notices

## Ghostty / libghostty

The iOS terminal renderer vendors `GhosttyKit.xcframework`, a libghostty build produced from
VVTerm's custom-I/O and live-padding Ghostty branch.

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored source branch: https://github.com/Yash-Singh1/ghostty/tree/t3code/custom-io-ordered-feed
- Vendored revision: `cf8edc23f3a6a87a96e41a90013e89e987d34980`
- Based on: https://github.com/wiedymi/ghostty/tree/vvterm/custom-io-padding
- Reference integration: https://github.com/vivy-company/vvterm
- License: MIT

Ghostty's MIT license applies to the vendored framework. Keep this notice in sync when updating
`Vendor/libghostty`.

## Ghostty / libghostty-vt

The Android terminal renderer vendors upstream `libghostty-vt` shared libraries and C headers.
The web terminal vendors a WebAssembly build from the same revision and uses the same C ABI.
The opt-in iOS renderer uses the iOS slices of the official
[`libghostty-vt` 1.0.2 XCFramework](https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip).

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored revision: `573c4a21e02311ae87844af26b6a7a179f82858e`
- License: MIT

Ghostty's MIT license applies to the vendored Android, iOS, and web libraries. Keep this notice and the
artifacts in sync when updating the repository-root `native/libghostty-vt`.
