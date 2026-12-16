#include <jni.h>
#include <cstdint>
#include <mutex>
#include <string>

#include "T3HighlightsLibrary.h"
#include "t3_highlights.h"

namespace {
// The lexer's memory is process-global and every caller shares it.
std::mutex lexerMutex;
} // namespace

extern "C" __attribute__((visibility("default"))) int64_t t3_highlights_tokenize_locked(
    const uint8_t* source, size_t length, uint8_t language, T3HighlightsSink sink, void* context) {
  std::lock_guard lock(lexerMutex);
  const uint32_t* records = nullptr;
  const int64_t count = t3_highlights_tokenize(source, length, language, &records);
  if (count < 0) return count;
  // The records live in the lexer's memory until its next run.
  sink(context, records, static_cast<size_t>(count));
  return count;
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_margelo_nitro_app_t3highlights_T3HighlightsNative_nativeTokenize(
    JNIEnv* env, jclass /*clazz*/, jbyteArray utf8Source, jint languageId) {
  if (utf8Source == nullptr || languageId <= 0 || languageId > UINT8_MAX) {
    return nullptr;
  }
  const jsize len = env->GetArrayLength(utf8Source);
  if (len <= 0) {
    return env->NewIntArray(0);
  }
  std::string buffer(static_cast<size_t>(len), '\0');
  env->GetByteArrayRegion(utf8Source, 0, len, reinterpret_cast<jbyte*>(buffer.data()));
  if (env->ExceptionCheck()) {
    return nullptr;
  }

  std::lock_guard lock(lexerMutex);
  const uint32_t* records = nullptr;
  const int64_t count = t3_highlights_tokenize(
      reinterpret_cast<const uint8_t*>(buffer.data()),
      buffer.size(),
      static_cast<uint8_t>(languageId),
      &records);
  if (count < 0) {
    return nullptr;
  }
  const jsize outLen = static_cast<jsize>(count);
  jintArray result = env->NewIntArray(outLen);
  if (result == nullptr) {
    return nullptr;
  }
  if (outLen > 0 && records != nullptr) {
    env->SetIntArrayRegion(result, 0, outLen, reinterpret_cast<const jint*>(records));
  }
  return result;
}
