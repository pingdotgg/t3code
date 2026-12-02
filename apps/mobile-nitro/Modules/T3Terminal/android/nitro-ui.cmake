set(T3_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(T3_GHOSTTY_JNILIBS "${T3_REPO_ROOT}/apps/mobile/modules/t3-terminal/android/src/main/jniLibs")

add_library(t3-ghostty-vt SHARED IMPORTED)
set_target_properties(
  t3-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${T3_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  T3Terminal
  PRIVATE "${T3_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(T3Terminal t3-ghostty-vt log)
