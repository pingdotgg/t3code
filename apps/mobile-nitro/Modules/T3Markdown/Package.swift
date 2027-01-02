// swift-tools-version: 6.4

import Foundation
import PackageDescription

let name = "T3Markdown"
let generated = "nitrogen/generated"
let nitroDependencies: [Target.Dependency] = [
  .product(name: "NitroModules", package: "nitro-core"),
  .product(name: "NitroUIRenderer", package: "nitro-ui-renderer"),
]
let cxxSettings: [CXXSetting] = [
  .define("DEBUG", .when(configuration: .debug)),
  .define("NDEBUG", .when(configuration: .release)),
  .disableWarning("nullability-extension"),
]
let swiftSources = ["ios", "\(generated)/apple/swift"]
let bridgeSources = ["c++", "T3Markdown-Swift-Cxx-Bridge.cpp", "T3MarkdownAutolinking.cpp"]
let cxxSources = ["\(generated)/shared/c++"]

// The enriched-markdown fork's renderer, extracted into vendor/enrm by scripts/vendor.sh. Its
// Fabric component, shadow nodes, input view and TurboModule stay out; native/ replaces the
// component and shims the React Native helpers the rest still calls.
let enrm = "vendor/enrm"
// Syntax highlighting: the fork's default languages, the set apps/mobile compiles. scripts/vendor.sh
// fetches the pinned tree-sitter runtime and grammars into vendor/enrm/cpp/highlight/vendor. Fences in
// other languages use T3Highlights (native/T3CodeBlockHighlighter.mm).
let highlightVendor = "\(enrm)/cpp/highlight/vendor"
let highlightLanguages = [
  "bash", "c", "css", "go", "html", "java", "javascript", "json", "markdown", "python", "rust", "tsx",
  "typescript", "yaml",
]
let highlightSources =
  ["\(highlightVendor)/tree-sitter/src/lib.c", "\(highlightVendor)/guarded/generated_registry.cpp"]
  + highlightLanguages.flatMap { language in
    ["parser.c", "scanner.c"].map { "\(highlightVendor)/grammars/\(language)/\($0)" }.filter(exists)
  }
// Must match the guard gen-registry.mjs --guarded writes around each grammar.
func grammarDefine(_ id: String) -> String {
  "ENRM_GRAMMAR_" + id.uppercased().replacingOccurrences(of: "[^A-Z0-9]", with: "_", options: .regularExpression)
}
// apps/mobile's link and file icons, copied by scripts/vendor.sh; link pills load them by path.
let iconResources = "vendor/icons"
let coreSources = [
  "native",
  "\(enrm)/ios",
  "\(enrm)/cpp/enrmrkd",
  "\(enrm)/cpp/parser",
  "\(enrm)/cpp/repair",
  "\(enrm)/cpp/latex",
  "\(enrm)/cpp/highlight/CodeBlockHighlighter.cpp",
  "\(enrm)/cpp/highlight/CodeBlockLanguages.cpp",
] + highlightSources
let enableMath = exists("\(enrm)/ios/vendor/RaTeX.xcframework")
let reactOnlySources = [
  "EnrichedMarkdown.h", "EnrichedMarkdown.mm", "EnrichedMarkdownText.h", "EnrichedMarkdownText.mm",
  "include", "input", "turbomodule", "math/ENRMRaTeXBridge.swift", "vendor",
  "internals/EnrichedMarkdownComponentDescriptor.h", "internals/EnrichedMarkdownShadowNode.h",
  "internals/EnrichedMarkdownShadowNode.mm", "internals/EnrichedMarkdownState.h",
  "internals/EnrichedMarkdownTextComponentDescriptor.h", "internals/EnrichedMarkdownTextShadowNode.h",
  "internals/EnrichedMarkdownTextShadowNode.mm", "internals/EnrichedMarkdownTextState.h",
  "internals/ENRMPreparedRenderStore.h", "internals/ENRMPreparedRenderStore.mm",
  "internals/ENRMViewFreeMeasurement.h", "internals/MeasurementCache.h", "internals/ShadowMeasurementUtils.h",
  "slots/EnrichedMarkdownBlockSlot.h", "slots/EnrichedMarkdownBlockSlot.mm",
  "utils/StylePropsUtils.h", "utils/LinkPillContentUtils.h", "utils/SelectionColorUtils.h",
  "utils/ENRMStreamingEffectsProps.h", "utils/HeightUpdateUtils.h",
  // native/T3CodeBlockHighlighter.mm defines the same functions.
  "utils/ENRMCodeBlockHighlighter.mm",
].map { "\(enrm)/ios/\($0)" }.filter(exists)
// The shims come first so they win over the fork's React-coupled header of the same name.
let coreHeaderSearchPaths = [
  "native/shim", "native/include",
  "\(enrm)/ios", "\(enrm)/ios/attachments", "\(enrm)/ios/internals", "\(enrm)/ios/math", "\(enrm)/ios/parser",
  "\(enrm)/ios/renderer", "\(enrm)/ios/segments", "\(enrm)/ios/slots", "\(enrm)/ios/styles",
  "\(enrm)/ios/utils", "\(enrm)/ios/views",
  "\(enrm)/cpp/enrmrkd", "\(enrm)/cpp/parser", "\(enrm)/cpp/repair", "\(enrm)/cpp/highlight", "\(enrm)/cpp/latex",
  "\(highlightVendor)/tree-sitter/include", "\(highlightVendor)/guarded",
]
let coreDefines =
  [
    ("ENRMRKD_USE_UTF8", "1"),
    ("ENRICHED_MARKDOWN_MATH", enableMath ? "1" : "0"),
    ("ENRICHED_MARKDOWN_VIDEO", "1"),
    ("ENRICHED_MARKDOWN_CODE_HIGHLIGHT", "1"),
  ] + highlightLanguages.map { (grammarDefine($0), "1") }

let mathTargets: [Target] = enableMath
  ? [
      .binaryTarget(name: "RaTeXFFI", path: "\(enrm)/ios/vendor/RaTeX.xcframework"),
      .target(
        name: "ReactNativeEnrichedMarkdownMath",
        dependencies: ["RaTeXFFI"],
        path: "\(enrm)/ios",
        exclude: excludes(in: "\(enrm)/ios", keeping: [
          "math/ENRMRaTeXBridge.swift",
          "vendor/DisplayList.swift",
          "vendor/RaTeXEngine.swift",
          "vendor/RaTeXFontLoader.swift",
          "vendor/RaTeXRenderer.swift",
          "vendor/Fonts",
        ]),
        sources: [
          "math/ENRMRaTeXBridge.swift",
          "vendor/DisplayList.swift",
          "vendor/RaTeXEngine.swift",
          "vendor/RaTeXFontLoader.swift",
          "vendor/RaTeXRenderer.swift",
        ],
        resources: [.copy("vendor/Fonts")],
        swiftSettings: [
          .swiftLanguageMode(.v5),
          .unsafeFlags(["-strict-concurrency=minimal"]),
        ]
      ),
    ]
  : []
let coreDependencies: [Target.Dependency] =
  [.product(name: "T3Highlights", package: "app-t3highlights")]
  + (enableMath ? [.target(name: "ReactNativeEnrichedMarkdownMath")] : [])

// Bare-host integration. Nitrogen generates the bindings; this manifest owns the targets.
let package = Package(
  name: name,
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [
    .library(name: name, targets: ["\(name)Cxx", name, "\(name)SwiftBridge"])
  ],
  dependencies: [
    .package(path: "../nitro-core"),
    .package(path: "../nitro-ui-renderer"),
    .package(path: "../nitro-ui-layout"),
    .package(path: "../app-t3highlights"),
  ],
  targets: mathTargets + [
    .target(
      name: "\(name)Cxx",
      dependencies: nitroDependencies,
      path: ".",
      exclude: excludes(in: ".", keeping: cxxSources),
      sources: cxxSources,
      publicHeadersPath: "\(generated)/shared/c++/include",
      cxxSettings: cxxSettings
    ),
    .target(
      name: "\(name)Core",
      dependencies: coreDependencies,
      path: ".",
      exclude: excludes(in: ".", keeping: coreSources + [iconResources]) + reactOnlySources,
      sources: coreSources,
      resources: [.copy(iconResources)],
      publicHeadersPath: "native/include",
      cSettings: coreHeaderSearchPaths.map { .headerSearchPath($0) }
        + coreDefines.map { .define($0.0, to: $0.1) },
      cxxSettings: coreHeaderSearchPaths.map { .headerSearchPath($0) }
        + coreDefines.map { .define($0.0, to: $0.1) } + cxxSettings,
      linkerSettings: [
        .linkedFramework("ImageIO"),
        .linkedFramework("AVKit"),
        .linkedFramework("AVFoundation"),
      ]
    ),
    .target(
      name: "\(name)AppleCxx",
      dependencies: [.target(name: "\(name)Cxx")] + nitroDependencies,
      path: "\(generated)/apple/\(name)AppleCxx",
      cxxSettings: cxxSettings
    ),
    .target(
      name: name,
      dependencies: [
        .target(name: "\(name)AppleCxx"),
        .target(name: "\(name)Core"),
        .product(name: "NitroLayout", package: "nitro-ui-layout"),
      ] + nitroDependencies,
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
      cxxSettings: cxxSettings + [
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
