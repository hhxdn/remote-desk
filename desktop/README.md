# desktop

Electron 被控端，支持 Windows 10/11 与 macOS 13+。

## 模块

| 模块 | 说明 |
|---|---|
| 采集 | `desktopCapturer` 取全屏，`setDisplayMediaRequestHandler` 免弹窗授权 |
| 编码 | WebRTC 内置，H264 优先、VP8 兜底 |
| 注入 | `nut.js`（Win）/ `CGEvent`（macOS） |
| 托盘 | 常驻托盘、显示设备码、一键断开 |
| 自启 | `app.setLoginItemSettings()` |
| 隐私 | 连接中显示提示条，可配置"被控结束锁屏" |

## 平台注意事项

- **macOS**：需申请 `NSScreenCaptureDescription` + 辅助功能权限；未签名公证时每次更新会重置授权，正式分发必须做 codesign + notarize。
- **Windows**：manifest 声明 `dpiAwareness=permonitorv2`，否则高 DPI 下坐标偏移。
- 采集性能：默认 1080p30；追求 60 帧需替换为原生 addon（DXGI / ScreenCaptureKit），本仓库暂不实现。

## 启动（待实现）

```bash
cd desktop && pnpm i && pnpm dev
```