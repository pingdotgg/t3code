set(T3_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")

# libghostty-vt.so ships through the app's jniLibs and is dlopen'd by T3TerminalJni.cpp on
# first terminal use, so it is deliberately not linked here (that would load it at launch).
target_include_directories(
  T3Terminal
  PRIVATE "${T3_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(T3Terminal log)

# T3Terminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops T3TerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/T3TerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${T3_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE dl log)
