set(T3P_ZSTD "${CMAKE_CURRENT_LIST_DIR}/../Vendor/zstd")

# The zstd stream decoder behind cpp/T3ZstdFrameDecoder.hpp: zstd 1.5.7's single-file decoder.
add_library(T3PlatformZstd STATIC "${T3P_ZSTD}/zstddeclib.c")

target_include_directories(T3PlatformZstd PUBLIC "${T3P_ZSTD}/include")

# Unoptimized, the decoder is several times slower, so Debug builds use -O2 too.
target_compile_options(T3PlatformZstd PRIVATE -O2)

target_link_libraries(T3Platform T3PlatformZstd)
