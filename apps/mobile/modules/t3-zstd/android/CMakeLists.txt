cmake_minimum_required(VERSION 3.22.1)

project(t3zstd LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(T3_ZSTD_ROOT "${CMAKE_SOURCE_DIR}/..")

add_library(
  t3zstd SHARED
  src/main/cpp/cpp-adapter.cpp
  "${T3_ZSTD_ROOT}/Vendor/zstd/zstddeclib.c"
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/t3zstd+autolinking.cmake)

target_include_directories(
  t3zstd
  PRIVATE "${T3_ZSTD_ROOT}/cpp" "${T3_ZSTD_ROOT}/Vendor/zstd/include"
)

# Unoptimized, the decoder is several times slower, so Debug builds use -O2 too.
target_compile_options(t3zstd PRIVATE -O2)

target_link_options(
  t3zstd PRIVATE "-Wl,-z,common-page-size=16384" "-Wl,-z,max-page-size=16384"
)
