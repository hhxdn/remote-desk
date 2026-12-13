// Electron 主进程：桌面被控端的全部原生能力都在这里
// 职责：加载 Web 被控页 → 自动选择屏幕源（无人值守）→ 注入键鼠 → 隐私屏 → 托盘 → 开机自启
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  session,
  desktopCapturer,
  nativeImage,
  powerSaveBlocker,
  shell,
  dialog,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// ---------- 配置 ----------
const CONFIG_PATH = path.join(__dirname, 'config.json');
let config = { serverUrl: 'http://127.0.0.1:7100', autoStart: false, startMinimized: false };
try {
  config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
} catch {
  /* 配置文件缺失时用默认值 */
}
// 开发/测试可用环境变量覆盖，避免改文件
const SERVER_URL = (process.env.RD_SERVER || config.serverUrl).replace(/\/$/, '');

let mainWindow = null;
let privacyWindow = null;
let tray = null;
let blockerId = null;

// ---------- 键鼠注入（nut-js 按需加载，失败则降级为只观屏） ----------
let nut = null;
let KeyMap = {};
try {
  // eslint-disable-next-line global-require
  nut = require('@nut-tree-fork/nut-js');
  const { Key } = nut;
  // 物理键位 -> nut Key 枚举，覆盖远控常用按键
  KeyMap = {
    KeyA: Key.A, KeyB: Key.B, KeyC: Key.C, KeyD: Key.D, KeyE: Key.E, KeyF: Key.F,
    KeyG: Key.G, KeyH: Key.H, KeyI: Key.I, KeyJ: Key.J, KeyK: Key.K, KeyL: Key.L,
    KeyM: Key.M, KeyN: Key.N, KeyO: Key.O, KeyP: Key.P, KeyQ: Key.Q, KeyR: Key.R,
    KeyS: Key.S, KeyT: Key.T, KeyU: Key.U, KeyV: Key.V, KeyW: Key.W, KeyX: Key.X,
    KeyY: Key.Y, KeyZ: Key.Z,
    Digit0: Key.Digit0, Digit1: Key.Digit1, Digit2: Key.Digit2, Digit3: Key.Digit3,
    Digit4: Key.Digit4, Digit5: Key.Digit5, Digit6: Key.Digit6, Digit7: Key.Digit7,
    Digit8: Key.Digit8, Digit9: Key.Digit9,
    F1: Key.F1, F2: Key.F2, F3: Key.F3, F4: Key.F4, F5: Key.F5, F6: Key.F6,
    F7: Key.F7, F8: Key.F8, F9: Key.F9, F10: Key.F10, F11: Key.F11, F12: Key.F12,
    Space: Key.Space, Enter: Key.Enter, Escape: Key.Escape, Backspace: Key.Backspace,
    Tab: Key.Tab, Delete: Key.Delete, Insert: Key.Insert,
    ArrowUp: Key.Up, ArrowDown: Key.Down, ArrowLeft: Key.Left, ArrowRight: Key.Right,
    Home: Key.Home, End: Key.End, PageUp: Key.PageUp, PageDown: Key.PageDown,
    ShiftLeft: Key.LeftShift, ShiftRight: Key.RightShift,
    ControlLeft: Key.LeftControl, ControlRight: Key.RightControl,
    AltLeft: Key.LeftAlt, AltRight: Key.RightAlt,
    MetaLeft: Key.LeftSuper, MetaRight: Key.RightSuper,
    Minus: Key.Minus, Equal: Key.Equal,
    BracketLeft: Key.LeftBracket, BracketRight: Key.RightBracket,
    Semicolon: Key.Semicolon, Quote: Key.Quote,
    Comma: Key.Comma, Period: Key.Period, Slash: Key.Slash, Backslash: Key.Backslash,
    Backquote: Key.Backquote, CapsLock: Key.CapsLock,
  };
  // 鼠标移动不做插值动画，直接到位
  nut.mouse.config.mouseSpeed = 10000;
  console.log('[input] nut-js 已加载，系统级注入可用');
} catch (err) {
  console.warn('[input] nut-js 加载失败，本机将只共享画面不注入键鼠：', err.message);
}

// 把归一化坐标换算成屏幕像素坐标
function toPixel(nx, ny) {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;
  // Windows 的注入 API 用物理像素，需要乘缩放比；macOS 用逻辑点
  const scale = process.platform === 'win32' ? display.scaleFactor : 1;
  return {
    x: Math.round(Math.min(1, Math.max(0, nx)) * width * scale),
    y: Math.round(Math.min(1, Math.max(0, ny)) * height * scale),
  };
}

// 输入事件处理：鼠标 + 键盘
async function handleInput(evt) {
  if (!nut || !evt) return;
  const { mouse, keyboard, Point, Button } = nut;
  const btnMap = { left: Button.LEFT, right: Button.RIGHT, middle: Button.MIDDLE };
  try {
    switch (evt.t) {
      case 'm': {
        const p = toPixel(evt.x, evt.y);
        await mouse.setPosition(new Point(p.x, p.y));
        break;
      }
      case 'md': {
        const p = toPixel(evt.x, evt.y);
        await mouse.setPosition(new Point(p.x, p.y));
        await mouse.pressButton(btnMap[evt.b] ?? Button.LEFT);
        break;
      }
      case 'mu':
        await mouse.releaseButton(btnMap[evt.b] ?? Button.LEFT);
        break;
      case 'w': {
        // 滚轮：按方向与幅度换算成滚动步数
        const steps = Math.max(1, Math.min(10, Math.round(Math.abs(evt.dy) / 100)));
        if (evt.dy > 0) await mouse.scrollDown(steps);
        else if (evt.dy < 0) await mouse.scrollUp(steps);
        break;
      }
      case 'kd': {
        const key = KeyMap[evt.code];
        if (key !== undefined) await keyboard.pressKey(key);
        break;
      }
      case 'ku': {
        const key = KeyMap[evt.code];
        if (key !== undefined) await keyboard.releaseKey(key);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    // 无辅助功能权限时会抛错，只打印不中断
    console.warn('[input] 注入失败：', err.message);
  }
}

// 释放所有按键，防止断线后 Ctrl 一直处于按下状态
async function releaseAllKeys() {
  if (!nut) return;
  try {
    await nut.keyboard.releaseKey(
      nut.Key.LeftControl, nut.Key.LeftShift, nut.Key.LeftAlt, nut.Key.LeftSuper
    );
  } catch {
    /* 忽略 */
  }
}

// ---------- 主窗口 ----------
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 720,
    minHeight: 560,
    show: !config.startMinimized,
    title: 'RemoteDesk 被控端',
    backgroundColor: '#0e1116',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 直接加载 Web 端的被控页，复用同一套 UI 与信令逻辑
  mainWindow.loadURL(`${SERVER_URL}/host`);

  // 页面加载完成日志，便于排查"白屏/连不上"
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[ui] 被控页已加载', mainWindow.webContents.getURL());
  });

  // 加载失败时给出可操作的提示页
  mainWindow.webContents.on('did-fail-load', () => {
    mainWindow.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          `<body style="background:#0e1116;color:#e6ebf2;font-family:sans-serif;padding:40px">
             <h2>无法连接信令服务</h2>
             <p>请确认服务端已启动，并检查 config.json 中的 serverUrl：${SERVER_URL}</p>
           </body>`
        )
    );
  });

  // 关闭时缩到托盘，保持被控能力（无人值守）
  mainWindow.on('close', (e) => {
    if (!app.isQuiting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

// ---------- 隐私屏 ----------
// 关键：setContentProtection(true) 使窗口在屏幕采集结果中不可见
function togglePrivacy(on, text) {
  if (on) {
    if (privacyWindow) return;
    privacyWindow = new BrowserWindow({
      fullscreen: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      closable: false,
      focusable: true,
      webPreferences: { contextIsolation: true },
    });
    privacyWindow.setContentProtection(true);
    const msg = encodeURIComponent(text || '本机正在被远程控制，屏幕内容已隐藏');
    privacyWindow.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          `<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
             background:#000;color:#666;font-family:-apple-system,sans-serif;font-size:22px">
             <div style="text-align:center">
               <div style="font-size:64px;margin-bottom:16px">🔒</div>
               <div>${text || '本机正在被远程控制，屏幕内容已隐藏'}</div>
             </div>
           </body>`
        )
    );
    console.log('[privacy] 隐私屏已开启');
  } else if (privacyWindow) {
    privacyWindow.destroy();
    privacyWindow = null;
    console.log('[privacy] 隐私屏已关闭');
  }
}

// ---------- 托盘 ----------
function createTray() {
  // 无图标资源时用文字标题，保证 macOS 菜单栏可见
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle('RD');
  tray.setToolTip('RemoteDesk 被控端');
  const menu = Menu.buildFromTemplate([
    { label: `信令服务：${SERVER_URL}`, enabled: false },
    { type: 'separator' },
    { label: '打开主界面', click: () => mainWindow?.show() },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: !!config.autoStart,
      click: (item) => {
        config.autoStart = item.checked;
        app.setLoginItemSettings({ openAtLogin: item.checked });
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.isQuiting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

// ---------- 屏幕采集：自动选主屏，实现无人值守 ----------
function setupDisplayMedia() {
  session.defaultSession.setDisplayMediaRequestHandler(
    async (request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        const primary = screen.getPrimaryDisplay();
        // 优先选主屏，多屏时保证选到的是用户正对着的那块
        const target =
          sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
        callback({ video: target });
      } catch (err) {
        console.warn('[capture] 获取屏幕源失败', err.message);
        callback({});
      }
    },
    { useSystemPicker: false }
  );

  // 授予媒体与屏幕采集权限（否则渲染进程会被拒绝）
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    if (['media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission)) {
      return cb(true);
    }
    return cb(false);
  });
}

// ---------- 单实例 ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  app.whenReady().then(() => {
    setupDisplayMedia();
    createMainWindow();
    createTray();

    // 无人值守时阻止息屏
    blockerId = powerSaveBlocker.start('prevent-display-sleep');

    // 首次启动同步开机自启状态
    app.setLoginItemSettings({ openAtLogin: !!config.autoStart });

    // 处理 macOS 权限提示：辅助功能需要用户手动授权，这里给出引导
    if (process.platform === 'darwin' && nut) {
      const trusted = require('electron').systemPreferences?.isTrustedAccessibilityClient?.(false);
      if (!trusted) {
        console.warn('[input] 未授予辅助功能权限，键鼠注入将不可用，请在系统设置中开启');
        require('electron').systemPreferences?.isTrustedAccessibilityClient?.(true);
      }
    }

    // 冒烟模式：RD_SMOKE=秒数，到点自动退出，便于自动化验证
    if (process.env.RD_SMOKE) {
      const sec = Number(process.env.RD_SMOKE) || 8;
      setTimeout(() => {
        console.log('[smoke] 冒烟结束，退出');
        app.isQuiting = true;
        app.quit();
      }, sec * 1000);
    }
  });
}

// ---------- IPC ----------
ipcMain.on('rd:input', (_e, evt) => {
  handleInput(evt);
});

ipcMain.on('rd:privacy', (_e, { on, text }) => {
  togglePrivacy(!!on, text);
});

ipcMain.handle('rd:save-file', async (_e, { name, buffer }) => {
  try {
    // 无人值守场景不弹保存框，直接落到下载目录
    const dir = app.getPath('downloads');
    const safeName = String(name || 'file').replace(/[/\\:*?"<>|]/g, '_');
    const target = path.join(dir, safeName);
    fs.writeFileSync(target, Buffer.from(buffer));
    shell.showItemInFolder(target);
    return target;
  } catch (err) {
    return `保存失败：${err.message}`;
  }
});

ipcMain.on('rd:quit', () => {
  app.isQuiting = true;
  app.quit();
});

// ---------- 生命周期 ----------
app.on('window-all-closed', (e) => {
  // 被控端常驻，不随窗口关闭退出
  e.preventDefault?.();
});

app.on('before-quit', async () => {
  app.isQuiting = true;
  await releaseAllKeys();
  if (blockerId !== null) powerSaveBlocker.stop(blockerId);
});