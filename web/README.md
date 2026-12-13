# web

Vue3 + Vite + TypeScript 的 Web 端，同时承担两个角色：

1. **主控端**：输入设备码 + 密码 → 建立 WebRTC → 渲染被控画面 → 回传鼠标/键盘事件。
2. **Web 被控端**：`getDisplayMedia()` 采集当前窗口/屏幕（仅观看 + 可控，需用户手动授权）。

## 关键点

- 视频容器 `object-fit: contain`，用 `getBoundingClientRect()` 换算归一化坐标。
- 鼠标事件走 unreliable DataChannel，避免网络抖动时指令堆积。
- 移动端需补充触控手势（单击=左键、双指=滚轮、长按=右键）。

## 启动（待实现）

```bash
cd web && pnpm i && pnpm dev
```