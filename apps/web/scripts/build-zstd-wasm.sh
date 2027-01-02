#!/usr/bin/env bash
# Rebuilds the web client's zstd decoder from the source the mobile apps compile.
# Requires emscripten (built with 6.0.13).
set -euo pipefail

web_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
zstd_dir="${web_dir}/../mobile/modules/t3-zstd/Vendor/zstd"
out_dir="${web_dir}/src/connection/zstd"

emcc -O3 "${out_dir}/zstdStream.c" "${zstd_dir}/zstddeclib.c" -I"${zstd_dir}/include" \
  --no-entry -sSTANDALONE_WASM -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=1MB -sSTACK_SIZE=64KB \
  -sEXPORTED_FUNCTIONS=_malloc,_free -o "${out_dir}/zstdStream.wasm"
chmod 0644 "${out_dir}/zstdStream.wasm"
