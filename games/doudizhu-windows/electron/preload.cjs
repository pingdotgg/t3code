// 预加载桥：仅向渲染进程暴露菜单事件订阅（字体调节 / 新一局 / 规则），不暴露 Node 能力。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ddzDesktop', {
  platform: process.platform,
  onFontScaleDelta(callback) {
    ipcRenderer.on('ddz:font-scale-delta', (_event, delta) => callback(delta));
  },
  onFontScaleReset(callback) {
    ipcRenderer.on('ddz:font-scale-reset', () => callback());
  },
  onNewGame(callback) {
    ipcRenderer.on('ddz:new-game', () => callback());
  },
  onShowRules(callback) {
    ipcRenderer.on('ddz:show-rules', () => callback());
  },
});
