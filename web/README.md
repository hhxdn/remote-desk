# web/

Vue 3 + Vite 6 + TypeScript 前端，四个页面共用一套 WebRTC 封装。

```bash
npm install
npm run dev            # 5173，/api 与 /socket.io 代理到 7100
npm run build          # 产出 dist，服务端会自动托管
node test/e2e.mjs      # 34 项真实 Chrome 端到端
```

## 页面

| 路由 | 作用 |
|---|---|
| `/` | 主控入口：输入设备码 + 密码 |
| `/control` | 远控画面 + 工具栏（码率、全屏、剪贴板、打字、声音、录制、隐私屏、传文件） |
| `/host` | 被控端：设备码 / 密码 / 屏幕选择 / 音频开关 / 共享预览 |
| `/wall` | 屏幕墙：多路并行观看，单控某一路直接全屏接管 |
| `/admin` | 后台：概览、设备、连接记录、黑名单 |

## WebRTC 封装

- `src/rtc/master.ts`：主控端。发 offer、收视频/音频、下发键鼠、传文件、采 stats。
  - `input` 通道：`ordered:false, maxRetransmits:0`（鼠标丢几帧无感，绝不排队积压）
  - `file` 通道：可靠有序，16KB 分片 + `bufferedAmountLowThreshold` 背压
- `src/rtc/host.ts`：被控端。**每个主控端一条独立 PeerConnection**，互不影响；
  通过 `ondatachannel` 接管通道，处理 `clip` / `text` / `hint` / `privacy` 控制帧。
- `src/rtc/input.ts`：输入采集。按 `object-fit: contain` 剔除黑边后归一化到 0~1，
  `rAF` 合并 mousemove，用 `event.code` 保证物理键位。

## 通道协议（DataChannel 内）

| 帧 | 方向 | 含义 |
|---|---|---|
| `{t:'m'/'md'/'mu'/'w'/'kd'/'ku', ...}` | 主控 → 被控 | 鼠标 / 键盘 |
| `{t:'clip', text}` | 主控 → 被控 | 剪贴板 |
| `{t:'clip', text, up:true}` | 被控 → 主控 | 剪贴板回传 |
| `{t:'text', text}` | 主控 → 被控 | 整段文本（桌面端粘贴输入，支持中文） |
| `{t:'hint', v:'detail'|'motion'}` | 主控 → 被控 | 编码策略：清晰优先 / 流畅优先 |
| `{t:'privacy', on, text}` | 主控 → 被控 | 隐私屏开关（仅桌面端） |

## 测试说明

E2E 用真实 Chrome + 真实 WebRTC，仅把 `getDisplayMedia` 换成假摄像头流（headless 无法采集桌面），
信令、SDP 协商、编码、DataChannel、服务端落库全部真实。