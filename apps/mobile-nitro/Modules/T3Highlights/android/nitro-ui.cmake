set(T3H_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")
set(T3H_JNI "${CMAKE_CURRENT_LIST_DIR}/jni")

# The lexer is its own library so NitroUIRuntime does not map it at startup. HybridT3Highlights opens it
# on first use and T3HighlightsNative loads it, and both share its lock.
add_library(t3highlights SHARED
  "${T3H_LEXER}/t3_highlights.c"
  "${T3H_LEXER}/Vendor/highlights/highlights.c"
  "${T3H_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${T3H_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
  "${T3H_JNI}/T3HighlightsLibrary.cpp"
)

set_target_properties(t3highlights PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
  C_VISIBILITY_PRESET hidden
  CXX_VISIBILITY_PRESET hidden
  VISIBILITY_INLINES_HIDDEN ON
)

target_include_directories(t3highlights
  PRIVATE
    "${T3H_LEXER}/include"
    "${T3H_LEXER}"
    "${T3H_LEXER}/Vendor"
    "${T3H_LEXER}/Vendor/highlights"
    "${T3H_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(t3highlights PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(t3highlights PRIVATE -O2)

target_include_directories(T3Highlights PRIVATE "${T3H_JNI}")
# Gradle builds only NitroUIRuntime and what it depends on, so this puts the library in the APK.
add_dependencies(NitroUIRuntime t3highlights)
