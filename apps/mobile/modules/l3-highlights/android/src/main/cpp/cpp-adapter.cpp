#include <fbjni/fbjni.h>
#include <jni.h>

#include "l3highlightsOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return facebook::jni::initialize(vm, [] { margelo::nitro::l3highlights::registerAllNatives(); });
}
