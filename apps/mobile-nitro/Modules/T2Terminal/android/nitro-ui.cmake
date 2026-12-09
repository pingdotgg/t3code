set(T2_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(T2_GHOSTTY_JNILIBS "${T2_REPO_ROOT}/apps/mobile/modules/t2-terminal/android/src/main/jniLibs")

add_library(t2-ghostty-vt SHARED IMPORTED)
set_target_properties(
  t2-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${T2_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  T2Terminal
  PRIVATE "${T2_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(T2Terminal t2-ghostty-vt log)

# T2Terminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops T2TerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/T2TerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${T2_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE t2-ghostty-vt log)
