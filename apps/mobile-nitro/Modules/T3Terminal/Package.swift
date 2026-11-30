// swift-tools-version: 6.4

import Foundation
import PackageDescription

let name = "T3Terminal"
let generated = "nitrogen/generated"
let nitroDependencies: [Target.Dependency] = [
  .product(name: "NitroModules", package: "nitro-core"),
  .product(name: "ReactNitroRenderer", package: "react-nitro-renderer"),
]
let cxxSettings: [CXXSetting] = [
  .define("DEBUG", .when(configuration: .debug)),
  .define("NDEBUG", .when(configuration: .release)),
  .disableWarning("nullability-extension"),
]
let swiftSources = ["ios", "\(generated)/apple/swift"]
// apps/mobile's terminal surface (modules/t3-terminal), ported off Expo. It imports GhosttyKit, a
// plain C module, so it builds in its own target without the hybrid target's C++ interop.
let coreSources = "core"
// apps/mobile's vendored libghostty, linked rather than copied. It has no x86_64 simulator slice, so
// the app excludes that architecture for the simulator, as apps/mobile's podspec does.
let ghosttyKit = "Vendor/libghostty/GhosttyKit.xcframework"
let bridgeSources = ["c++", "T3Terminal-Swift-Cxx-Bridge.cpp", "T3TerminalAutolinking.cpp"]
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
  platforms: [.iOS(.v17), .macOS(.v13)],
  products: [
    .library(name: name, targets: ["\(name)Cxx", name, "\(name)SwiftBridge"])
  ],
  dependencies: [
    .package(path: "../nitro-core"),
    .package(path: "../react-nitro-renderer"),
    .package(path: "../react-nitro-layout")
  ],
  targets: [
    .binaryTarget(name: "GhosttyKit", path: ghosttyKit),
    .target(
      name: "\(name)Core",
      dependencies: [.target(name: "GhosttyKit")],
      path: coreSources,
      swiftSettings: [
        // UIKit code that runs on the main thread, like the hybrid target.
        .swiftLanguageMode(.v5),
        .unsafeFlags(["-strict-concurrency=minimal"]),
        .enableUpcomingFeature("InternalImportsByDefault"),
      ],
      linkerSettings: [
        .linkedLibrary("c++"),
        .linkedLibrary("z"),
        .linkedFramework("IOSurface"),
        .linkedFramework("Metal"),
        .linkedFramework("MetalKit"),
        .linkedFramework("QuartzCore"),
        .linkedFramework("UIKit"),
      ]
    ),
    .target(
      name: "\(name)Cxx",
      dependencies: nitroDependencies,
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
      dependencies: [.target(name: "\(name)AppleCxx"), .target(name: "\(name)Core")]
        + nitroDependencies,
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

