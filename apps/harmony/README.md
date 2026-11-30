# Y3 Code · HarmonyOS

目前仅支持 Mate TV，作为远程控制端。电视应用只管理主机列表、全屏 ArkWeb 和连接恢复；工作台由 Y3 Code 主机的 `/tv` 提供，配对由同一主机的 `/pair` 完成。手机和平板暂未支持。

## 构建

在 DevEco Studio 中打开 `apps/harmony`，使用自带的 HarmonyOS SDK。此项目使用 DevEco Studio 随附的编译 SDK（已验证 26.0.0 / API 26、Hvigor 6.26.8），目标和最低系统版本均为 HarmonyOS 5.1.1（API 19）。无需安装单独的 API 19 SDK。

从仓库根目录执行：

```sh
cd apps/harmony
STUDIO=/Applications/DevEco-Studio.app/Contents
NODE_HOME="$STUDIO/tools/node" DEVECO_SDK_HOME="$STUDIO/sdk" \
  "$STUDIO/tools/hvigor/bin/hvigorw" --mode module -p product=default \
  -p module=entry@default -p buildMode=debug assembleHap --no-daemon
```

未配置签名时，产物为 `entry/build/default/outputs/default/entry-default-unsigned.hap`；构建报告 `No signingConfig found for product default` 是预期的。

## 安装

启动 DevEco Studio 的 HarmonyOS 5.1.1 TV 模拟器后：

```sh
HDC="$STUDIO/sdk/default/openharmony/toolchains/hdc"
"$HDC" list targets
"$HDC" -t 127.0.0.1:5555 install entry/build/default/outputs/default/entry-default-unsigned.hap
"$HDC" -t 127.0.0.1:5555 shell aa start -b com.yao.y3code -a EntryAbility
```

将示例序列号替换成 `list targets` 的结果。如果模拟器拒绝无签名包，使用 DevEco Studio 的调试签名。真机需支持调试安装：在电视上启用开发者调试，将设备加入华为开发者项目，在 DevEco Studio 的 **Project Structure → Signing Configs** 为 `default` 配置与包名 `com.yao.y3code` 和该设备匹配的证书、调试描述文件及密钥。重新构建，用上面的 `hdc install` 命令安装签名后的 `.hap`，不要提交本地签名配置或凭据。

## 连接工作主机

1. 将电视和主机置于同一可信局域网。若使用 CLI 主机，运行 `t3 serve --lan`，再运行 `t3 pair`，复制 **HTTP(S) Pairing URL**（不要使用 `t3code://` 链接）。桌面主机或 HTTPS 中继见[远程访问](../../docs/user/remote-access.md)。
2. 在电视端输入主机地址（如 `http://192.168.3.199:3773`），或粘贴完整的一次性配对链接（保留 `/pair#…`）。主机必须提供 `/tv`；不要输入只在主机本机可用的 `localhost`。仅在可信局域网内使用明文 HTTP，跨网络请用 HTTPS。
3. 按 Web 页面提示完成配对，应用会进入 `/tv`。下次启动打开上次的主机。打开菜单、弹窗或待机画面时，按返回键会先关闭最上层界面并留在原页面。没有弹层时，返回键回退网页历史；没有历史时可切换主机，三秒内再按返回可退出。删除最近主机不会撤销该主机上的授权；如需撤销，请在主机端移除客户端会话。

默认无操作 1 分钟后进入应用内待机。可在电视工作台的设置中调整时长或关闭自动待机。开启「保持屏幕常亮」时，前台应用会请求保持屏幕开启，系统电源策略仍可能覆盖此请求。

ArkWeb 使用自己的持久化 Cookie 存储；应用退到后台时会刷新 Cookie。返回前台会向页面派发 `y3-tv-resume`，由网页负责恢复 WebSocket。真机的灵犀遥控与待机唤醒行为仍需在目标固件上验证。
