# macOS Computer Use Host

宿主仅随 arm64 macOS 的验收构件打包。通过 `Y3_COMPUTER_USE_WORKER_ARCHIVE` 指定固定的 Cua Driver 0.71.1 发布资产，通过 `Y3_COMPUTER_USE_NODE_HEADERS` 指定 Node 头文件目录，构建步骤见[验收记录](../../../docs/operations/macos-computer-use-qualification.md)。打包时 `launcher.m` 链接 Foundation、Security 和 `-lbsm`；`native.m` 编译为宿主 `Contents/Resources/native.node`，链接 AppKit、Security 和 `-lbsm`（AppKit 间接链接 ApplicationServices）。

## Desktop Main 接口（DA-2b）

1. Main 先验证安装保护、外层签名和 addon 摘要。校验通过后，加载签名覆盖的 `native.node`，并创建当前用户所有、权限为 `0700` 的短路径临时目录，用 `realpath` 规范化；`<dir>/host.sock` 最多 103 字节。不写 `session-token`。
2. 执行 `/usr/bin/open -ng <app>/Contents/Helpers/Y3 Computer Use Host.app --args --runtime-dir <dir> --main-pid <Desktop Main pid>`。不传 `--dev-ad-hoc` 或其他模式开关。Launcher 自己创建 `0600` 的 socket，最多等十秒接受一个连接。`--main-pid` 只是附加的目标限制，不能代替代码身份验证。
3. Main 连接 socket 后，向 `verifyHostPeer(fd)` 传入该连接的真实文件描述符，**先验证，再发送任何帧**。该函数从 Main 自己的 `NSBundle` 推导预期宿主，返回 `undefined`（关闭连接）或 `{ verifiedPeerPid, verifiedMode, supportsObserve, supportsControl, diagnosticReason? }`。不得用另一个连接、socket 路径、`ready` 或 PID 替代这个检查。
4. 验证通过后发送 `{"type":"authenticate"}\n`。这是协议同步帧，不是身份凭证。Launcher 验证 Main 后才启动 `Contents/Resources/runtime/node` 执行固定的 `host.cjs`，通过匿名 stdin/stdout 管道转发 NDJSON。监听 socket 和已连接 socket 都不交给 Node。Node 子进程在等待同步帧十五秒后退出。
5. Host 的首帧是 `{"type":"ready","hostPid":<launcher pid>,"verifiedMode":<mode>,"supportsObserve":<bool>,"supportsControl":<bool>,"diagnosticReason"?:<reason>}`。Main 应确认 PID 和模式与步骤 3 的本地结果一致；字段缺失、PID 或模式不符、超时均断开。转发给后端的能力是双方结果的交集。随后使用 `ComputerUseHostRequest` / `ComputerUseHostResponse`，按 `id` 和 `method` 关联，每帧一行。请求单帧上限 16 KiB，响应允许最大 3,000,000 字符的 PNG base64 加 JSON 开销。不要记录帧、AX 文本、PNG 或原始异常。
6. Stop 等待 ACK 后关闭 socket，再等已认证的 PID 退出。退出超时保持 Stop 待确认，可重试检查同一 PID。连接断开也会使宿主停止 worker 后退出；Main 清除自己创建的临时目录。

## 信任与控制边界

- 双端使用连接的 `LOCAL_PEERTOKEN`，核对有效 UID，用 Security.framework 验证运行中代码，并比对预期 bundle 的 arm64 静态 CDHash、签名标识和实际可执行路径。静态验证覆盖嵌套代码。Developer ID 分支还要求 Apple Developer ID Application、hardened runtime、无 `disable-library-validation`；Team ID 来自构建时所选签名证书，编译进 Launcher 和 native addon，不取运行时 bundle 自报的值。
- Bundle 与内容必须归 root 所有，禁止组和其他用户写入，拒绝允许写入、删除、改权限或改所有权的 ACL，且只允许不逃逸的内部符号链接。直接位于真实 `/Applications` 下时，父目录可以是 root 所有的 `0775`，但 bundle 必须始终设置 `UF_IMMUTABLE`，即 `sudo chflags uchg "/Applications/Y3 Code.app"`。其他位置直到 `/` 的每级祖先也必须满足严格所有权、权限和 ACL 规则。更新步骤见[用户指南](../../../docs/user/computer-use.md#protect-the-installation)。
- Main 在加载 addon 或启动 Host 前拒绝不受保护的安装，报告 `INSTALL_NOT_PROTECTED`。Launcher 独立检查，失败时记录相同原因并退出，不启动 Node，亦不提供权限探测。开放观察与控制仍要求关闭 `RunAsNode`、`EnableNodeCliInspectArguments`、`EnableNodeOptionsEnvironmentVariable`，并启用 `EnableEmbeddedAsarIntegrityValidation`、`OnlyLoadAppFromAsar`。安装受保护但 fuse 核验失败时才报告 `RUN_AS_NODE_NOT_DISABLED`，进入仅允许权限检查、ping 和 Stop 的 `probe-only`。
- Cua 私有 worker 只调用不弹窗的 `check_permissions` 与不请求 AX 树的目标窗口截图。窗口列表来自 CoreGraphics，AX 树及动作只走宿主原生模块。若 `_AXUIElementGetWindow` 缺失，拒绝 AX 观察和动作；不回退到坐标、焦点、键鼠事件或剪贴板。`AXValue` 整值写入只执行一次；即时读回不一致或失败时报告 `unconfirmed`。现有 wire schema 不传输 AXValue 字段。
- 独立宿主旨在隔离 Full Access shell 和 GUI 权限，但实际 TCC 归属仍需在真机验收，不能把架构设计当作已证实的隔离。静态签名和摘要验证不会锁住可写路径，因此加载任何宿主代码之前必须先验证安装保护。

## SHA-256 manifest

两个 manifest 的格式相同：`{"version":1,"entries":{"relative/POSIX/path":"<64 个小写十六进制字符>"}}`。每项对应一个普通文件，不允许空路径、绝对路径、`.`、`..` 或任何符号链接路径段。

- **Host**：`Contents/Helpers/Y3 Computer Use Host.app/Contents/Info.plist` 的 `Y3ComputerUseManifest` 键，值为 JSON 字符串，文件路径相对于外层应用的 `Contents/`。包含 `Resources/runtime/node` 及整个 Host `Contents/Resources/` 文件树。Launcher 从已验证的 Host 静态签名信息取出该值，打开 `Contents` 一次，逐段用 `openat` 和 `O_NOFOLLOW` 打开并从文件描述符计算 SHA-256；受保护安装还核对 root 所有权。任何缺项、非法路径或摘要错误都不启动 Node（包括 `probe-only`），非零退出并记录 `MANIFEST_INTEGRITY_FAILED`。
- **Main 加载 `native.node` 前**：先检查安装保护，再以运行中 Main 的标识和 CDHash 绑定外层 bundle，对外层执行 `codesign --verify --deep --strict` 以核对嵌套 Host 的签名封印，并核验 Host 的签名标识和发布身份。只从受签名保护的 Host `Info.plist` 读取 `Y3ComputerUseManifest`，通过不跟随符号链接的文件描述符计算固定 `native.node` 条目的 SHA-256。失败时不加载、不启动 Host，也不回退到其他路径。此检查不能代替 socket 上的双向认证。
- **Backend**：`Contents/Resources/app.asar/apps/desktop/dist-electron/backend-manifest.json`，条目相对于 `Contents/Resources/`。Main 从 Electron 的 ASAR 文件系统读取 manifest，不从 `app.asar.unpacked` 或磁盘上的副本读取；在 spawn 前核验 `runtime/node` 及完整 `node-sidecar/` 文件树（包括 `node-sidecar/apps/server/dist/bin.mjs`、全部动态加载文件和原生依赖），并拒绝树中额外出现的文件及符号链接。缺失或不匹配时不要运行 Backend。

签名次序：先签两个执行闭包中的 Mach-O；再生成 Backend manifest、重打包 `app.asar` 并更新外层 `Info.plist` 的 `ElectronAsarIntegrity`；生成 Host manifest 写入 Host `Info.plist`；签 Host bundle；最后签外层应用。最后重新计算两个闭包的摘要并执行 `codesign --verify --deep --strict`。Ad hoc 构建在计算摘要前完成 fuse 翻转及其递归重签，封存之后不再递归重签。

## Watchdog ping

仅在已认证的 Host socket 收到 `ready` 后使用；不要经过 Backend 通道。每个请求和响应仍遵循现有 NDJSON 信封：

```json
{"type":"request","id":"watchdog-1","method":"ping","params":null}
{"type":"response","id":"watchdog-1","method":"ping","outcome":{"ok":true,"result":{"pong":true,"generation":0,"verifiedMode":"probe-only"}}}
```

`generation` 是已接受的工作代次与已请求停止的代次中较大者，首次为 `0`；`verifiedMode` 与 `ready` 一致。所有已认证模式都能立即回复，包括 AX/Cua 请求仍在执行时。阻塞式 AX 和窗口枚举在 Node 的事件循环之外串行执行；Stop 撤销未投递的动作，并等待已投递动作结束后才确认。pong 证明协议事件循环能响应，不代表权限有效、worker 状态正常或 Stop 已完成。
