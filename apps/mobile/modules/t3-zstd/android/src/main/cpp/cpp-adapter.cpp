#include <fbjni/fbjni.h>
#include <jni.h>

#include "t3zstdOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return facebook::jni::initialize(vm, [] { margelo::nitro::t3zstd::registerAllNatives(); });
}
