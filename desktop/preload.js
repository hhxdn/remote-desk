// preload：只暴露白名单能力给渲染进程，保持 contextIsolation
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeskApi', {
  platform: process.platform,
  // 输入事件：鼠标/键盘，交给主进程做系统级注入
  input: (evt) => ipcRenderer.send('rd:input', evt),
  // 文件落盘：返回保存路径
  saveFile: (name, buffer) => ipcRenderer.invoke('rd:save-file', { name, buffer }),
  // 整段文本输入（剪贴板+粘贴，支持中文）
  typeText: (text) => ipcRenderer.send('rd:text', text),
  // 屏幕枚举与切换
  listDisplays: () => ipcRenderer.invoke('rd:list-displays'),
  setDisplay: (id) => ipcRenderer.invoke('rd:set-display', id),
  // 隐私屏开关
  setPrivacyScreen: (on, text) => ipcRenderer.send('rd:privacy', { on, text }),
  // 退出客户端
  quit: () => ipcRenderer.send('rd:quit'),
});