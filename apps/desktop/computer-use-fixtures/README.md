# macOS Computer Use 验收窗口

这两个一次性窗口用于 [Y3 Code #19 发布验收](../../../docs/operations/macos-computer-use-qualification.md)。请使用隔离的 macOS 用户或 VM；不要给测试窗口、终端或 Y3 Code 主应用额外授予 macOS 权限。

## AppKit

在仓库根目录执行：

```sh
fixtures="$PWD/apps/desktop/computer-use-fixtures"
work="$(mktemp -d -t y3-computer-use-fixture)"
app="$work/Window Acceptance Fixture.app"
mkdir -p "$app/Contents/MacOS"
xcrun swiftc "$fixtures/AppKit.swift" -o "$app/Contents/MacOS/fixture"
info="$app/Contents/Info.plist"
plutil -create xml1 "$info"
plutil -insert CFBundleIdentifier -string org.example.window-acceptance-fixture "$info"
plutil -insert CFBundleExecutable -string fixture "$info"
plutil -insert CFBundlePackageType -string APPL "$info"
plutil -insert CFBundleName -string 'Window Acceptance Fixture' "$info"
plutil -insert CFBundleVersion -string 1 "$info"
plutil -insert LSUIElement -bool YES "$info"
codesign --sign - "$app"
open -g "$app"
```

测试窗口在屏幕右下角打开，不切换前台。可以拖动标题栏；验收时不要最小化，保持窗口在当前桌面。关闭窗口后可删除本次创建的 `work` 目录。

## Electron

用独立的开发版 Electron（或仓库安装的 Electron）启动脚本，**不要**用已安装的 Y3 Code 可执行文件。脚本使用独立的临时用户目录：

```sh
env -u ELECTRON_RUN_AS_NODE ./apps/desktop/node_modules/.bin/electron \
  apps/desktop/computer-use-fixtures/electron.cjs
```

测试结束后关闭窗口，再删除本次创建的 `y3-cua-electron-fixture-<PID>` 临时目录。
