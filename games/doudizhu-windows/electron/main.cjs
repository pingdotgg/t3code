// Electron 主进程（Windows 桌面窗口）：菜单集成字体调节、新一局与规则入口。
const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const path = require('path');

app.setName('斗地主');
if (process.platform === 'win32') {
  // Windows 任务栏/通知中的应用身份（64 位安装包安装后生效）
  app.setAppUserModelId('com.doudizhu.windows');
}

let mainWindow = null;

function send(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    title: '斗地主',
    backgroundColor: '#06231a',
    autoHideMenuBar: false,
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));

  const template = [
    {
      label: '游戏',
      submenu: [
        {
          label: '重新开始一局',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => send('ddz:new-game'),
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '设置',
      submenu: [
        {
          label: '字体增大',
          accelerator: 'CmdOrCtrl+Plus',
          click: () => send('ddz:font-scale-delta', 0.05),
        },
        {
          label: '字体减小',
          accelerator: 'CmdOrCtrl+Minus',
          click: () => send('ddz:font-scale-delta', -0.05),
        },
        {
          label: '字体恢复默认 (100%)',
          accelerator: 'CmdOrCtrl+0',
          click: () => send('ddz:font-scale-reset'),
        },
        { type: 'separator' },
        {
          label: '玩法规则',
          click: () => send('ddz:show-rules'),
        },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于斗地主',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: '关于斗地主',
              message: '斗地主 Windows 版',
              detail: '经典三人斗地主（人机对战）。界面使用微软雅黑，可通过顶部控件、Ctrl +/+/- 或“设置”菜单调节字体大小（75%–175%，自动记住）。',
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  mainWindow.on('closed', () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('activate', () => { if (!mainWindow) createWindow(); });
}

// 渲染进程不需要任何特权 IPC；保留空处理器避免误用通道告警。
ipcMain.handle('ddz:ping', () => 'pong');
