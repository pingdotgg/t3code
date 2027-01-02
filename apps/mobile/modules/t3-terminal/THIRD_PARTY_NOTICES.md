# Third-Party Notices

## Ghostty / libghostty-vt

The Android terminal renderer vendors upstream `libghostty-vt` shared libraries and C headers.
The web terminal vendors a WebAssembly build from the same revision and uses the same C ABI.
The iOS terminal renderer vendors the iOS slices of the official
[`libghostty-vt` 1.1.0 XCFramework](https://release.files.ghostty.org/libghostty-vt/1.1.0/ghostty-vt-1.1.0.xcframework.zip).

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored revision: `58deb5fb92503433c9da25047f9e7932b0ef1a2c`
- License: MIT

Ghostty's MIT license applies to the vendored Android, iOS, and web libraries. Keep this notice and the
artifacts in sync when updating the repository-root `native/libghostty-vt`.
