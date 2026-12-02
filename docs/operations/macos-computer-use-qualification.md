# macOS Computer Use 发布验收

跟踪：[Y3 Code #19](https://github.com/yaoshining/y3code/issues/19)。默认发布构建不包含 Computer Use 宿主。原生 Codey 与外部 stdio MCP 使用同一套本地逐窗口审批，支持观察和纯 AX 控制。正式验收使用 Y3 Code 打包应用和[一次性 AppKit / Electron 窗口](../../apps/desktop/computer-use-fixtures/README.md)。不要用上游的 MCP 配置代替 Y3 Code 的会话审批。

## 运行时选择

首选候选是 [Cua Driver 0.71.1](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.71.1)，源码固定在 [`253215ed`](https://github.com/trycua/cua/tree/253215ed09f46baa91eb81ac35eeee7c9fe0ade9/libs/cua-driver)。在 Apple Silicon 上核对了发布资产 `cua-driver-rs-0.71.1-darwin-arm64.tar.gz` 的 SHA-256 `bcfc6b0033ae6201105c63f85cacf847184b956feec6ac67c091b90edce2f19d`，以及其中二进制、Node 扩展和 SDK 动态库的上游代码签名。基础运行时是 MIT；再分发时保留压缩包里的 `LICENSE` 和 `THIRD_PARTY_NOTICES.md`。不打包受额外许可约束的 [Perception 扩展](https://github.com/trycua/cua/blob/253215ed09f46baa91eb81ac35eeee7c9fe0ade9/libs/cua-driver/README.md)。原生文件应放在 ASAR 之外，并随宿主按发布身份签名及公证。上游签名验证不等于 Y3 Code 打包验证。验收时设置 `DO_NOT_TRACK=1`，不装扩展，不使用 Computer History，也不把工具参数或结果写进诊断日志。

**不要将上游 `cua-driver mcp` 作为产品入口。** 普通 macOS stdio 模式使用 `CuaDriver.app` 自己的权限身份；嵌入式 stdio 模式只是将请求转发到宿主启动的 daemon。实测在嵌入式 daemon 的 `0600` Unix socket 上，两个同 UID 的 stdio 客户端都能连接。白名单只包含 `check_permissions` 时，未经 Y3 Code 审批的第二个连接仍能执行这个白名单调用；`tools/list` 还会列出 `click`、`clipboard_read` 等能力。daemon 确实拒绝白名单外的 `click`，但上游的进程级白名单和 socket 文件权限并不等于 Y3 Code 的调用者授权。

复验这一点时，在无 macOS 授权的测试账户下使用临时 `HOME` 和 socket。为 `serve --embedded --no-overlay --no-automation-prompts --permission-mode bounded` 使用仅允许 `check_permissions` 的 v3 capability manifest，并设置 `expires_after` 和 `idle_timeout`。另启两个 `mcp --embedded --socket <临时路径>` 连接，以 MCP `2025-06-18` 初始化，分别执行 `tools/list` 和 `check_permissions`（`prompt: false`）。只需状态查询，不要授予权限或操作真实窗口。

[SDK 同进程模式和 pipe-only 私有 worker](https://github.com/trycua/cua/blob/253215ed09f46baa91eb81ac35eeee7c9fe0ade9/libs/cua-driver/rust/crates/cua-driver-sdk/src/lib.rs) 都已完成只读权限查询，无需上游 socket。macOS 上要显式使用 `{ embedded: true }` 或 `createPrivateWorker`；此版本的 TypeScript `CuaDriver.create()` 默认可能连接或启动 `CuaDriver.app`。更重要的是，三个模式在从 Y3 Code 会话的 shell 启动时都报告 `responsible_bundle_id: io.github.yaoshining.y3code`。当时 AX 和录屏权限均为 `false`，没有执行输入或截图。这说明不能用 Electron 主进程的权限检查代替运行时对实际权限身份的验证，也不能假设应用内审批能隔离共享同一 TCC 调用链的 Full Access shell。

### 独立权限宿主：通过无授权探针

在 macOS 27.2.1（arm64）上，将同版本的 Node SDK 和 `cua-driver` 放进带独立 bundle ID 的临时 `LSUIElement` 测试 app。宿主通过 `Process` 启动探针，两条 SDK 路径都只调用 `check_permissions({prompt:false})`，不请求授权、不截图，也不操作窗口。

| 启动同一测试 app 的方式                                                                          | 同进程 SDK 与私有 worker 报告的 `responsible_bundle_id`                                |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 从 Y3 Code 会话直接执行 `Contents/MacOS` 内的程序                                                | `io.github.yaoshining.y3code`                                                          |
| 由 LaunchServices 独立启动（`open -W -ng <app>`）                                                | `io.github.yaoshining.y3code.cua-qualification`；`responsible_pid` 与独立宿主 PID 一致 |
| 同路径换成第二个 ad hoc 构建（相同 bundle ID、新 `CFBundleVersion`）后再次用 LaunchServices 启动 | 仍归属独立宿主；两个 ad hoc 构建的 designated requirement 随 CDHash 改变               |

所有探针中 AX 和录屏都为 `false`。`lsof` 未发现私有 worker 有文件系统 Unix socket；`shutdown()` 返回后，worker 已退出，两个 SDK 实例都拒绝后续只读调用。独立 Electron 试用包也通过了无授权启动验证：默认关闭，点击选窗时拒绝访问，停止后不能观察。安装 ad hoc 试用包后，macOS 日志确认录屏已批准，但辅助功能条目仍绑定旧构建的 CDHash；当前包不匹配，驱动正确拒绝。复验时要从辅助功能列表移除旧条目，再添加已安装的当前包；不要仅开关旧条目，也不要重置其他 app 的授权。重新添加当前包后，系统日志确认私有 worker 通过两项权限检查。手工测试 AppKit fixture 时，计数从 0 增至 1、输入文本可读回，目标窗口未抢到前台。Electron fixture 的点击也成功；操作者报告目标文本框出现了输入内容，但驱动结果被旧面板当作失败，不能据此承诺 Electron 输入已得到可靠确认。旧试用面板的结果不能替代正式构件的读回验证。授权后的 Full Access shell 隔离、与真实输入的停止竞态及签名升级仍待验收。

继续用 Cua Driver 的**独立签名宿主 + 私有 worker** 路径，不接入原生 stdio 代理。宿主不应把原始驱动工具或 socket 交给调用者；Y3 Code 的两条 MCP 入口都应经同一授权层。连接需验证可信宿主和调用者，不能只靠 UID、bundle ID 字符串或路径。窗口状态绑定进程身份与窗口 ID，操作只接受该会话在目标窗口取到的最新元素。Cua Driver 0.71.1 只用于权限探针和目标窗口截图；AX 树、`AXPress` 和 `AXValue` 整值写入及即时读回使用宿主原生实现。不支持的动作应明确拒绝，读回不一致或失败应报告未确认；不得转发到驱动的后台输入、像素、焦点、合成键鼠或剪贴板路径。

| 备选                                                                                                                         | 能力与待验证边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Peekaboo 4.9.10](https://github.com/openclaw/Peekaboo/tree/fa2f76ed24ea8bc76e0f000124c909e96db3e29d)（MIT）                 | 第一备选。核对签名和摘要后实测 `permissions status --no-remote`，录屏、AX 和 Event Synthesizing 均未授权。`mcp serve --no-remote` 可用 MCP `2025-06-18` 初始化，无授权时仍列出 `see`、`click`、`type` 和 `clipboard`；该入口不能直接发布。[GUI Bridge](https://github.com/openclaw/Peekaboo/blob/fa2f76ed24ea8bc76e0f000124c909e96db3e29d/docs/bridge-host.md#security) 已有签名与连接校验，且 MCP 默认后台模式。改用时仍须验证哪些精确窗口动作可用、桥接签名身份和 macOS 15+ 最低版本。 |
| [Open Computer Use 1.1.6](https://github.com/iFurySt/open-computer-use/tree/e6eafda7804b25026f52e0a3d4e15302878e986b)（MIT） | 仅做源码对照。提供 Swift macOS 运行时和 stdio MCP；嵌入式 App Agent 的 socket namespace 解决多个宿主的路径冲突，不能替代每调用者、每窗口授权。Locked Use 不在范围内。                                                                                                                                                                                                                                                                                                                    |

如果 Cua Driver 在签名包上无法保持精确窗口隔离、完成所需的后台动作，或无法停止尚未送达的输入，先在同一组测试窗口上复验 Peekaboo。若失败点是两条 Y3 Code MCP 入口的授权或撤销，则换驱动不能解决，应先修宿主边界。

## 构建验收宿主

arm64 验收构件可以显式打包 `Y3 Code.app/Contents/Helpers/Y3 Computer Use Host.app`（`io.github.yaoshining.y3code.computer-use-host`）。见[宿主构建和 Main 接口](../../apps/desktop/computer-use-host/README.md)。它通过 LaunchServices 单独启动，使用 pipe-only worker；原生文件和 MIT 许可、第三方声明都在 ASAR 外，Perception 不在构件中。签名脚本先签署后端和 Host 执行闭包里的原生文件，再把后端 manifest 封入 `app.asar`（更新 `ElectronAsarIntegrity`），把 Host manifest 写入独立宿主的 `Info.plist`。随后签宿主和外层应用，复核两个闭包的 SHA-256 和严格递归签名，再公证外层构件。Ad hoc 构建在封存前完成 fuse 翻转及递归重签，不提供发布者身份保证。默认构建仍不包含宿主。

macOS 构件关闭 Electron `RunAsNode` fuse，后端及工作进程使用 `Contents/Resources/runtime/node` 的独立 Node。Developer ID 签名使用 hardened runtime 和库验证；JIT 权限仅给需要它的 Electron 与 Node 可执行文件，不传给原生库或 addon。仅主本地后端通过继承的双向 FD 接收 Desktop Main 的控制帧，没有磁盘 socket 或环境凭证。宿主通过 LaunchServices 启动（不继承后端 FD），与 Main 双向核验连接的 `LOCAL_PEERTOKEN`、精确签名标识、代码哈希和可执行路径；同一 Team ID 的 Node 不能代替 Main。身份不匹配时拒绝连接。Main 在加载 `native.node` 前验证宿主签名、标识及 manifest 中固定路径项的摘要；失败时即使是权限探针也不得加载。Developer ID 和 ad hoc 均须安装到受保护位置，并通过 Electron fuse 核验，才开放窗口观察和控制；当前构件在用户可写安装上直接拒绝启动宿主。

早期隔离探针验证了 LaunchServices 双向握手及 Stop ACK 后的进程退出。当前构件在加载宿主前检查物理安装树；使用 Electron 的 `original-fs`，避免把 ASAR 当作虚拟目录并误判所有权。

## 真机验收记录

在 Apple M1 Max 上使用受保护的 ad hoc Y3 Code 验收安装及一次性 AppKit 窗口，实测结果如下。这里记录观察结果，不入库截图、输入样本或诊断日志。

| 路径                                    | 已验证                                                                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生 Codey                              | 审批窗口后收到真实截图和 AX 树；一次点击使计数从 0 变为 1；输入后读回控件文本，目标窗口未抢前台。普通 Stop 后已观察到宿主和 worker 退出，旧授权的读请求被拒绝。   |
| 外部官方 stdio（`t3 computer-use mcp`） | 配对成功；窗口授权前读取被拒绝；手动批准控制后取得 PNG，点击及输入后读回状态；关闭 stdin 后 stdio 进程退出。进程退出本身不证明仅靠 EOF 就撤销了仍有效的窗口授权。 |
| 定向自动化（5 个文件，83 项通过）       | 用受控测试覆盖待处理与在途操作的 Stop、EOF 撤销；确认未派发输入被取消，已派发动作结束且 worker 退出才确认 Stop，旧结果不再返回。这不是实际输入进行中的真机验证。  |

仍未证实：实际输入进行中按 Stop 的竞态；仅关闭连接（不先 Stop 或显式撤销）时仍有效的窗口授权被直接观察到撤销；两份 Developer ID 构件升级后的 TCC 权限行为；仅宿主获得系统授权时的 Full Access shell 隔离。正式 Y3 Code 构件的 Electron DOM 读回也不能用独立面板结果替代。公开分发前仍需完成下文验收。

## 签名包验收

上述真机记录使用的是 ad hoc 签名。以下签名验收需要有预期 Developer ID 的两份测试安装包；上游二进制签名或 ad hoc 手工测试不能替代。

1. 在一次性 macOS 用户或 VM 内，按 [Apple 签名流程](./03_release.md#apple-signing-and-notarization-macos) 安装第一版，核对外层公证票据（`xcrun stapler validate`）和完整嵌套签名（`codesign --verify --deep --strict`），以及 Desktop 和宿主的 bundle ID、指定要求、Team ID 与 hardened runtime。默认关闭时，两条 MCP 入口均不得公开可用工具。分别撤掉辅助功能和录屏权限，检查运行时返回的权限主体和拒绝结果；仅给权限宿主授权后，在同一构件上实测 Full Access shell 是否仍无法使用宿主的 TCC 权限。独立宿主是预期的权限边界；真机验证前不能承诺已隔离。
2. 仅在完成上述可信启动与双向身份校验后，准备两个一次性窗口（AppKit 和 Electron 各一个，包含按钮、文本框及可读回的状态）。从原生 Y3 Codey 和一个外部 stdio MCP 客户端分别手动批准一次，限制到当前 app/窗口，分开测试仅查看和可控制。执行观察 → 点击/输入 → 读回，以宿主和输入控件两侧验证结果：检查 AppKit 的状态，分别检查 Electron `<input>` 和 `<textarea>` 的 DOM `.value`，不能用截图或工具响应代替。使用测试模型端点确认实际窗口截图以 MCP 图片块到达模型请求；涉及真实内容时，应告知用户内容会发送给所选模型提供商。
3. 在另一个窗口持续键入和移动鼠标，记录是否夺前台、移动物理指针、或把输入送错窗口。不支持的后台操作应明确报错，不得降级到前台。重复测试换焦点、关闭/重开目标、另一个同应用窗口、未批准的外部连接，以及 Stop 或撤销与排队输入竞态。停止后不能再投递排队的输入。
4. 通过 [受保护安装步骤](../user/computer-use.md#protect-the-installation) 验证 `/Applications/Y3 Code.app`：归属 `root:wheel`，去掉组和其他用户的写权限，只对 bundle 根目录设置 `uchg`，不改动 `/Applications`。退出 Y3 Code，对旧包运行 `sudo chflags nouchg "/Applications/Y3 Code.app"`，再用相同身份和 bundle ID 覆盖安装第二版并重新保护，记录 macOS 提示、权限保留/重授权行为和失败内容。不能将上次运行的 Y3 Code 审批带入新会话。检查诊断日志没有截图、AX 内容和输入文本，随后删除测试窗口、构件和测试数据。

还要在已有窗口授权、待审批请求和外部配对的情况下，验证已认证连接上的 ping 超时、断开及宿主进程意外退出。Main 应立即关闭请求入口并更新界面，后端应撤销授权、请求和配对；继承 FD 通知失败时，确认 EOF 也会撤销。另测 ping 正常但 AX/Cua 请求超时的情况：操作仍应按自己的截止时间失败。没有确认 worker Stop ACK 和宿主退出时，不得自动启动替代宿主；恢复后重新审批窗口。

在受保护的 `/Applications` ad hoc 安装上，用非 root 用户补齐步骤 1–3 中尚未覆盖的适用项（不需要 Developer ID 或公证），尤其是 Electron DOM 读回和真实输入竞态；记录实际 TCC 归属。将两种签名的副本分别移到用户可写位置，都应拒绝启动宿主。静态签名验证不锁住可写路径；在能校验实际加载的 Node、JS 和原生依赖之前，不得在这些位置开放观察或控制。

无需 macOS 权限也可单独复验 MCP 图片链路：

```sh
pnpm --filter @t3tools/provider-pi run test:native-codey-mcp-image /absolute/path/to/codey
```

该测试用真实 Codey 和 Y3 Code 的 MCP 注入，验证模型 HTTP 请求携带合成 PNG 的原始字节。MCP 服务和模型端点都只绑定在回环地址，不使用账户或真实截图。通过这个测试不代表已通过签名包验收。
