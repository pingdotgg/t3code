set(T2H_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(T2HighlightsLexer STATIC
  "${T2H_LEXER}/t2_highlights.c"
  "${T2H_LEXER}/Vendor/highlights/highlights.c"
  "${T2H_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${T2H_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(T2HighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(T2HighlightsLexer
  PUBLIC "${T2H_LEXER}/include"
  PRIVATE
    "${T2H_LEXER}"
    "${T2H_LEXER}/Vendor"
    "${T2H_LEXER}/Vendor/highlights"
    "${T2H_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(T2HighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(T2HighlightsLexer PRIVATE -O2)

target_link_libraries(T2Highlights T2HighlightsLexer)
