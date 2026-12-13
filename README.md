# remote-desk

参考 [billd-desk](https://github.com/galaxy-s10/billd-desk)（Vue3 + WebRTC + Node.js + Flutter 的远程桌面/游戏串流项目）自研的
**WebRTC 远程控制系统**：Web 主控端 + 桌面被控端（Windows / macOS）。

> 定位：私有化部署、可控可审计的轻量远控。不追求 4:4:4 60FPS 游戏串流，先做「1080p30 + 键鼠 + 剪贴板 + 文件传输 + 设备管理」的可用闭环。

## 目录结构

```
remote-desk/
├── docs/
│   ├── 可行性分析.md      # 能不能做、难点在哪、工作量评估
│   └── 架构设计.md        # 信令 / 媒体 / 注入 / 安全 的分层设计
├── server/               # 信令 + 设备/账号 API（Koa2 + Socket.IO + MySQL）
├── web/                  # 主控端 & Web 被控端（Vue3 + Vite + TS + WebRTC）
├── desktop/              # Electron 桌面被控端（采集 + 键鼠注入 + 托盘/开机自启）
└── turn/                 # coturn（STUN/TURN）配置与 docker-compose
```

## 快速判断

| 能力 | 可行性 | 说明 |
|---|---|---|
| Web 看/控 Web 屏幕 | 高 | 纯浏览器标准 API（getDisplayMedia + RTCDataChannel） |
| Web 控 Windows/macOS | 中高 | 需 Electron 原生采集与输入注入，macOS 需签名+授权 |
| Web 控 Android | 低 | MediaProjection + AccessibilityService，工作量最大 |
| 跨公网直连 | 中 | 必须自建 coturn，否则对称 NAT 下连不通 |
| 60FPS 硬编游戏串流 | 低 | 浏览器 WebRTC 无法指定硬编/4:4:4，需原生 C++/Swift |

详见 `docs/可行性分析.md`。