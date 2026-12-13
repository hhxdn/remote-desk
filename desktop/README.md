# desktop/

Electron 被控端：把浏览器里拿不到的权限（系统级注入、真隐私屏、多屏切换、常驻）补齐。

```bash
npm install
npm run dev        # 连本地 7100
npm run build:mac  # 打 dmg 到 dist/（UDBZ 压缩，约 93MB）
npm run build:win  # 打 nsis（需在 Windows 或 wine 环境）
```

## 实现要点

| 能力 | 实现 |
|---|---|
| 键鼠注入 | `@nut-tree-fork/nut-js`，懒加载 + `try/catch` 降级（加载失败只观屏不注入） |
| 坐标换算 | 按**当前共享那块屏**的 `bounds` 换算，Windows 乘 `scaleFactor` |
| 中文文本输入 | 写剪贴板 → 模拟 `Cmd/Ctrl+V` → 600ms 后还原原剪贴板 |
| 真隐私屏 | 全屏遮罩窗 + `setContentProtection(true)`，采集结果里看不到遮罩 |
| 无人值守 | `setDisplayMediaRequestHandler` 自动选屏，`useSystemPicker:false`，无需人工点选 |
| 多显示器 | `screen.getAllDisplays()` 枚举 → IPC 给页面下拉 → `rd:set-display` 生效 |
| 常驻 | 关窗缩托盘、单实例锁、`prevent-display-sleep`、可选开机自启 |
| 文件落盘 | 直接写 `downloads` 目录并 `showItemInFolder`，无人值守时不弹保存框 |

## 权限（macOS）

首次运行需要在「系统设置 → 隐私与安全」里授予：

- **屏幕录制**：不授权无法采集画面
- **辅助功能**：不授权无法注入键鼠（启动时会主动弹引导）

未签名安装包每次更新后系统会要求重新授权，正式分发请自行 codesign + notarize。

## 配置文件

`config.json`：

```json
{ "serverUrl": "http://127.0.0.1:7100", "autoStart": false, "startMinimized": false }
```

`RD_SERVER` 环境变量可临时覆盖，便于测试不同环境。

## 冒烟测试

```bash
./node_modules/.bin/electron test/smoke.js
```

校验 Electron ABI、nut-js 可用性、显示器枚举、屏幕源枚举、剪贴板读写。

## 发行版

安装包随 release 发布，两个平台都有：

- https://gitee.com/hhxdn/remote-desk/releases/download/v1.0.0/RemoteDesk-1.0.0.dmg
- https://github.com/hhxdn/remote-desk/releases/download/v1.0.0/RemoteDesk-1.0.0.dmg

Gitee 单附件上限 100MB，所以 `build.dmg.format` 固定为 `UDBZ`（bzip2），默认 UDZO 会到 103MB 传不上去。
