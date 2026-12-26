/** A release of github.com/pingdotgg/audio.cpp, whose `T3 release` workflow builds these libraries. */
export const AUDIO_CPP_VERSION = "t3-2026.12.19-signed";

export type AudioCppRuntime = {
  readonly filename: string;
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
  /** The real library file inside the archive, not a version symlink. */
  readonly library: string;
  /** The session backend the build accelerates; every build can also run on the CPU. */
  readonly backend: "metal" | "vulkan" | "cpu";
  /** The oldest glibc the build loads on, from the versions its symbols require. */
  readonly minimumGlibc?: string;
};

const runtime = (
  name: string,
  size: number,
  sha256: string,
  library: string,
  backend: AudioCppRuntime["backend"],
  minimumGlibc?: string,
): AudioCppRuntime => {
  const filename = `audio-${AUDIO_CPP_VERSION}-lib-${name}`;
  return {
    filename,
    url: `https://github.com/pingdotgg/audio.cpp/releases/download/${AUDIO_CPP_VERSION}/${filename}`,
    size,
    sha256,
    library,
    backend,
    ...(minimumGlibc ? { minimumGlibc } : {}),
  };
};

// Linux and Windows load Vulkan as a plugin and otherwise run on the CPU. Intel Macs build
// without Metal, as upstream's do.
const RUNTIMES: Readonly<Record<string, AudioCppRuntime>> = {
  "darwin-arm64": runtime(
    "macos-arm64-metal.tar.gz",
    18_911_249,
    "37d9ae87c67f36c4953d1cd61ad9c0d75b9ef2c978c25a30303fb82a891c42a0",
    "libs/libaudiocpp.0.1.0.dylib",
    "metal",
  ),
  "darwin-x64": runtime(
    "macos-x64-cpu.tar.gz",
    20_226_509,
    "5fe651ea41a827906f181dad289c32455d5c1abf5f6292c62aa0503efa573be3",
    "libs/libaudiocpp.0.1.0.dylib",
    "cpu",
  ),
  "linux-x64": runtime(
    "linux-x64-vulkan.tar.gz",
    53_106_969,
    "f8d7a4c78de278fa972f20e9056ed42f5195620c138c7e347cc058024913d1ab",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "linux-arm64": runtime(
    "linux-arm64-vulkan.tar.gz",
    45_222_107,
    "6915591a52fdad26d7cb1facb307100fce97343d9bac8bff3ec729920437914e",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "win32-arm64": runtime(
    "windows-arm64-vulkan.zip",
    38_489_593,
    "a72813d7d403afcc16a5124189c2be02a59f80734dc8c103a76b0b892548f677",
    "libs/audiocpp.dll",
    "vulkan",
  ),
  "win32-x64": runtime(
    "windows-x64-vulkan.zip",
    37_905_668,
    "06cef7c5902f52ff06cc27a8cd58a42aa149fa12db14c97520d3b5f5e90cc715",
    "libs/audiocpp.dll",
    "vulkan",
  ),
};

/** eSpeak-ng's phoneme tables and dictionaries, for Kokoro, Piper, Kitten TTS, and Inflect. */
export const AUDIO_CPP_ESPEAK_DATA = {
  filename: `audio-${AUDIO_CPP_VERSION}-espeak-ng-data.bin`,
  url: `https://github.com/pingdotgg/audio.cpp/releases/download/${AUDIO_CPP_VERSION}/audio-${AUDIO_CPP_VERSION}-espeak-ng-data.bin`,
  size: 18_383_744,
  sha256: "8cefee629855d41581b709e660a88692aa989403dbc8b94fb6a6d9ae1d5dafa8",
};

export const audioCppRuntime = (platform: string, architecture: string) =>
  RUNTIMES[`${platform}-${architecture}`];
