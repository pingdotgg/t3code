// swift-tools-version: 6.4

import Foundation
import PackageDescription

let name = "T3Highlights"
let generated = "nitrogen/generated"
let nitroDependencies: [Target.Dependency] = [
  .product(name: "NitroModules", package: "nitro-core")
]
let cxxSettings: [CXXSetting] = [
  .define("DEBUG", .when(configuration: .debug)),
  .define("NDEBUG", .when(configuration: .release)),
  .disableWarning("nullability-extension"),
]
// The implementation is C++ (cpp/); Swift only carries the generated module file.
let swiftSources = ["\(generated)/apple/swift"]
// apps/mobile's lexer (modules/t3-highlights), linked rather than copied: @pierre/highlights
// compiled from WebAssembly with wasm2c. The flags follow its podspec.
let lexerSettings: [CSetting] = [
  .headerSearchPath("."), .headerSearchPath("Vendor"), .headerSearchPath("Vendor/highlights"),
  .headerSearchPath("Vendor/wasm2c"),
  // Plain malloc memory with explicit bounds checks: no guard-page signal handlers.
  .define("WASM_RT_USE_MMAP", to: "0"), .define("WASM_RT_MEMCHECK_BOUNDS_CHECK", to: "1"),
  .define("WASM_RT_SKIP_SIGNAL_RECOVERY", to: "1"),
  // Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
  .unsafeFlags(["-O2"]),
]
let bridgeSources = ["c++", "T3Highlights-Swift-Cxx-Bridge.cpp", "T3HighlightsAutolinking.cpp"]
// Handwritten C++ in cpp/ is shared with Android and compiles with the generated shared C++.
let userCxxSources = ["cpp"].filter(exists)
let cxxSources = ["\(generated)/shared/c++"] + userCxxSources
func userHeaderSearchPaths(relativeTo targetPath: String) -> [CXXSetting] {
  let packageDirectory = URL(fileURLWithPath: Context.packageDirectory)
  let targetComponents = packageDirectory.appendingPathComponent(targetPath).standardizedFileURL.pathComponents
  return userCxxSources.map { source in
    let sourceURL = packageDirectory.appendingPathComponent(source)
    var isDirectory: ObjCBool = false
    FileManager.default.fileExists(atPath: sourceURL.path, isDirectory: &isDirectory)
    let directory = isDirectory.boolValue ? sourceURL : sourceURL.deletingLastPathComponent()
    let headerComponents = directory.standardizedFileURL.pathComponents
    let commonCount = zip(targetComponents, headerComponents).prefix { $0.0 == $0.1 }.count
    let relativeComponents =
      Array(repeating: "..", count: targetComponents.count - commonCount)
      + headerComponents.dropFirst(commonCount)
    return .headerSearchPath(relativeComponents.isEmpty ? "." : relativeComponents.joined(separator: "/"))
  }
}

// Bare-host integration. Nitrogen generates the bindings; this manifest owns the targets.
let package = Package(
  name: name,
  platforms: [.iOS(.v16), .macOS(.v13)],
  products: [
    .library(name: name, targets: ["\(name)Cxx", name, "\(name)SwiftBridge"])
  ],
  dependencies: [
    .package(path: "../nitro-core")
  ],
  targets: [
    .target(
      name: "\(name)Lexer",
      path: "lexer",
      exclude: ["Vendor/simde/LICENSE", "Vendor/wasm2c/LICENSE"],
      sources: ["t3_highlights.c", "Vendor/highlights/highlights.c", "Vendor/wasm2c/wasm-rt-impl.c", "Vendor/wasm2c/wasm-rt-mem-impl.c"],
      publicHeadersPath: "include",
      cSettings: lexerSettings
    ),
    .target(
      name: "\(name)Cxx",
      dependencies: [.target(name: "\(name)Lexer")] + nitroDependencies,
      path: ".",
      exclude: excludes(in: ".", keeping: cxxSources),
      sources: cxxSources,
      publicHeadersPath: "\(generated)/shared/c++/include",
      cxxSettings: cxxSettings + userHeaderSearchPaths(relativeTo: ".")
    ),
    .target(
      name: "\(name)AppleCxx",
      dependencies: [.target(name: "\(name)Cxx")] + nitroDependencies,
      path: "\(generated)/apple/\(name)AppleCxx",
      cxxSettings: cxxSettings
    ),
    .target(
      name: name,
      dependencies: [.target(name: "\(name)AppleCxx")] + nitroDependencies,
      path: ".",
      exclude: excludes(in: ".", keeping: swiftSources),
      sources: swiftSources,
      cxxSettings: cxxSettings,
      swiftSettings: [
        // UIKit implementations run synchronously on the host's main thread.
        .swiftLanguageMode(.v5),
        .unsafeFlags(["-strict-concurrency=minimal"]),
        .enableUpcomingFeature("InternalImportsByDefault"),
        .enableUpcomingFeature("MemberImportVisibility"),
        .interoperabilityMode(.Cxx),
        .unsafeFlags(["-Xfrontend", "-clang-header-expose-decls=has-expose-attr-or-stdlib"]),
        .unsafeFlags([
          "-Xfrontend", "-clang-header-expose-module",
          "-Xfrontend", "NitroModules=NitroModules-Swift.h",
        ]),
      ]
    ),
    .target(
      name: "\(name)SwiftBridge",
      dependencies: [.target(name: name), .target(name: "\(name)AppleCxx")] + nitroDependencies,
      path: "\(generated)/apple",
      exclude: excludes(in: "\(generated)/apple", keeping: bridgeSources) + ["c++/include"],
      sources: bridgeSources,
      publicHeadersPath: "c++/include",
      cxxSettings: cxxSettings + userHeaderSearchPaths(relativeTo: "\(generated)/apple") + [
        .unsafeFlags(["-I${GENERATED_MODULEMAP_DIR}", "-fno-modules"])
      ]
    ),
  ],
  // Under C11, wasm2c makes its stack depth counter thread-local, which costs a TLS lookup per
  // lexer call. The lexer is serialized by a lock (cpp/HybridT3Highlights.cpp), so gnu99 it is.
  cLanguageStandard: .gnu99,
  cxxLanguageStandard: .cxx20
)

func exists(_ path: String) -> Bool {
  FileManager.default.fileExists(
    atPath: URL(fileURLWithPath: Context.packageDirectory).appendingPathComponent(path).path
  )
}

func excludes(in path: String, keeping sources: [String]) -> [String] {
  var parents: Set<String> = [""]
  for source in sources {
    var components = source.split(separator: "/").dropLast()
    while !components.isEmpty {
      parents.insert(components.joined(separator: "/"))
      components = components.dropLast()
    }
  }
  let root = URL(fileURLWithPath: Context.packageDirectory).appendingPathComponent(path)
  return parents.sorted().flatMap { parent in
    let entries =
      (try? FileManager.default.contentsOfDirectory(
        atPath: root.appendingPathComponent(parent).path)) ?? []
    return entries.sorted().compactMap { entry in
      let entryPath = parent.isEmpty ? entry : "\(parent)/\(entry)"
      return entry.hasPrefix(".") || sources.contains(entryPath) || parents.contains(entryPath)
        ? nil : entryPath
    }
  }
}
