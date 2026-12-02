#!/bin/bash
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
sdk=$(xcrun --sdk macosx --show-sdk-path)
compiler=$(xcrun --find swiftc)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
# Compile the real editor view; only the Expo bridge and clipboard are stubbed.
python3 - "$module_dir" "$output/main.swift" <<'PYTHON'
import sys
import json
import plistlib
from pathlib import Path
module = Path(sys.argv[1])
resources = Path(sys.argv[2]).parent / "tr.lproj"
resources.mkdir()
catalog = json.loads((module.parents[1] / "locales/tr.json").read_text())
(resources / "Localizable.strings").write_bytes(plistlib.dumps(catalog["ios"]["Localizable.strings"]))
source = (module / "ios/T3ComposerEditorView.swift").read_text()
source = source.replace("import ExpoModulesCore\n", "")
source = source.replace("import T3NativeLocalization\n", "")
stubs = """
public final class AppContext {}
open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable)
  public required init?(coder: NSCoder) { fatalError("init(coder:) is unused") }
}
final class EventDispatcher {
  var payloads: [[String: Any]] = []
  func callAsFunction(_ payload: [String: Any] = [:]) { payloads.append(payload) }
}
enum T3ComposerClipboard {
  static func hasThreadLink(_ text: String) -> Bool { false }
  static func read() -> [String: String] { [:] }
  static func write(text: String, fragment: String) {}
}
"""
Path(sys.argv[2]).write_text(source + "\n" + stubs + "\n" + (module / "tests/ios/main.swift").read_text())
PYTHON
"$compiler" -target "$(uname -m)-apple-ios16.1-macabi" -sdk "$sdk" \
  -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
  "$module_dir/../t3-native-controls/localization/T3NativeStrings.swift" \
  "$output/main.swift" -o "$output/editor-tests"
"$output/editor-tests"
