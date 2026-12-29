# 斗地主（Windows 版）

一款完整的三人斗地主桌面小游戏：你对战两名 AI（小智、小琳），包含发牌、叫/抢地主、
完整牌型判定（单张、对子、三带一/一对、顺子、连对、飞机、四带二、炸弹、王炸）、
提示、倍数计分（抢地主 × 炸弹 × 春天）与累计积分。

## 特色

- **微软雅黑界面**：全界面统一使用 `"Microsoft YaHei", "微软雅黑"` 字体。
- **字体大小可调（75%–175%）**，三种方式任选，设置自动记住：
  1. 顶部栏滑块与 **A− / A+** 按钮、以及「小 / 中 / 大 / 特大」预设；
  2. 快捷键 **Ctrl + +** 增大、**Ctrl + −** 减小、**Ctrl + 0** 恢复 100%；
  3. Windows 窗口菜单「设置 → 字体增大 / 减小 / 字体恢复默认」。
  字号采用根字号缩放，牌面与所有文字同步放大。
- **64 位安装程序**：基于 Electron + NSIS 打包为 `DouDiZhu-Setup-1.0.0-x64.exe`，
  支持选择安装目录、创建桌面与开始菜单快捷方式、中文安装向导。

## 直接游玩（无需安装包）

需要 Node.js 22：

```bash
cd games/doudizhu-windows
npm install
npm start        # 打开桌面窗口游玩
```

也可以用浏览器打开 `src/index.html`（需通过本地服务器，如
`npx serve src`，因为 ES Modules 不能直接以 file:// 方式加载）。

## 构建 64 位安装包（Windows 发布机）

Windows 10/11（64 位）上双击或执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-installer.ps1
```

脚本会安装依赖、运行测试并打包。产物在 `release/DouDiZhu-Setup-1.0.0-x64.exe`，
同时打印 SHA256 校验值。也等价于手动执行：

```bat
npm install
npm test
npm run dist:win
```

> 备选方式：GitHub Actions 的「斗地主 Windows 安装包」工作流
> （`.github/workflows/doudizhu-windows.yml`）会在 `windows-latest` 上自动构建
> 并提供下载产物；手动触发该工作流还会把安装包发布到 GitHub 预发行版
> `doudizhu-v1.0.0` 中供直接下载。在 Linux/macOS 上也可运行
> `scripts/build-installer.sh` 交叉打包。

## 安装与卸载

- 双击 `DouDiZhu-Setup-1.0.0-x64.exe` 按向导安装；需要 Windows 10/11 64 位系统。
- 安装后从桌面或开始菜单的「斗地主」快捷方式启动。
- 卸载：Windows「设置 → 应用」或开始菜单中的卸载项。
- 本安装包未做商业代码签名，如遇 SmartScreen 提示，请点「更多信息 → 仍要运行」。

## 玩法速览

点击手牌选中/取消，顶部滑块调字体；出牌按钮（或回车）、不出（Backspace）、提示（H）。
每次抢地主倍数翻倍，炸弹/王炸翻倍，地主获胜且农民未出过牌（或农民获胜且地主只出过
一手）算“春天”再翻倍。农民之间会配合（不抢队友的牌、队友剩 1 张时喂小单张）。

## 目录结构

```text
games/doudizhu-windows/
├─ electron/            # Electron 主进程与预加载桥（菜单含字体调节）
├─ src/
│  ├─ index.html        # 页面结构
│  ├─ styles.css        # 样式：微软雅黑 + rem 驱动的字号缩放
│  ├─ app.js            # 游戏流程、渲染、字体设置、音效
│  └─ game/
│     ├─ cards.js       # 牌组、牌型判定、管牌规则、提示搜索
│     └─ ai.js          # AI 叫地主与出牌决策
├─ tests/logic.test.mjs # 牌型 / 管牌 / AI / 随机对局模拟测试（12 项）
├─ scripts/             # 构建安装包脚本（.ps1 / .sh）与图标生成
├─ build/icon.ico       # 应用图标
└─ package.json         # electron-builder 的 x64 NSIS 打包配置
```

## 测试

```bash
npm test
```

图标可用 `python3 scripts/make-icon.py`（需 Pillow）从脚本重新生成。
