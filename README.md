# remote-desk

自研的 **WebRTC 远程控制系统**（Web 主控 + Web/桌面被控），架构参考 [billd-desk](https://github.com/galaxy-s10/billd-desk)，
代码全部自写，不依赖其 0.x 版本。

已实现并可运行：设备码 + 一次性密码鉴权、P2P/中继自适应、键鼠控制、双向剪贴板、中文文本输入、
文件传输、系统声音、多显示器切换、录制、隐私屏、屏幕墙、一机多控、无人值守、后台审计。

**仓库与下载**

| 平台 | 仓库 | 安装包 |
|---|---|---|
| Gitee | https://gitee.com/hhxdn/remote-desk | [RemoteDesk-1.2.0.dmg](https://gitee.com/hhxdn/remote-desk/releases/download/v1.2.0/RemoteDesk-1.2.0.dmg) |
| GitHub | https://github.com/hhxdn/remote-desk | [RemoteDesk-1.2.0.dmg](https://github.com/hhxdn/remote-desk/releases/download/v1.2.0/RemoteDesk-1.2.0.dmg) |

## 一、能力清单（均为已实现）

| 能力 | 状态 | 说明 |
|---|---|---|
| Web 主控 → Web 被控 | ✅ | 浏览器共享屏幕，主控端可直接操作 |
| Web 主控 → 桌面被控 | ✅ | Electron 客户端，系统级键鼠注入 |
| 设备码 + 一次性密码 | ✅ | 每次连接结束自动轮换，旧密码立即失效 |
| SDP / ICE 信令 | ✅ | Socket.IO 转发，房间隔离，越权投递拦截 |
| P2P 优先 + TURN 兜底 | ✅ | 候选类型自动识别是否走中继并记入审计 |
| 键鼠控制 | ✅ | 归一化坐标，兼容多屏 / DPI 缩放 |
| 双向剪贴板 | ✅ | 主控 ↔ 被控，任一端都能推送 |
| 中文 / 整段文本输入 | ✅ | 桌面端走剪贴板+粘贴，比逐键模拟快且不乱码 |
| 系统声音 | ✅ | 采集系统音频，主控端默认静音、手动开启 |
| 多显示器 | ✅ | 桌面端列出所有屏幕，可随时切换共享哪一块 |
| 编码策略切换 | ✅ | 文字优先（保清晰）/ 流畅优先（保帧率） |
| 一机多控 | ✅ | `ALLOW_MULTI_CONTROL=1` 后一机可同时被多路主控连接，信令按房间隔离 |
| 文件传输 | ✅ | DataChannel 分片 + 背压控制，桌面端直接落盘 |
| 本地录制 | ✅ | MediaRecorder 导出 WebM |
| 隐私屏 | ✅ | Electron `setContentProtection`，窗口不进采集画面 |
| 屏幕墙 + 单控 | ✅ | 多路并行观看，单控某一路不新建连接 |
| 无人值守 | ✅ | 自动选主屏、开机自启、关闭窗口不退出 |
| 安装包 | ✅ | `npm run build:mac` 产出 dmg（UDBZ 压缩 93MB，未签名，需自行 codesign） |
| 断线自愈 / 诊断 / 自动降档 | ✅ | 1.1.0 新增，见 `CHANGELOG.md` |
| 真实 TURN 中继验证 | ✅ | 1.2.0 在本机 coturn 4.19.2 上跑通 `allocate` + 20 发 20 收 0 丢包 |
| 强制中继开关 | ✅ | `?relay=1` 或 `localStorage rd:force_relay=1`，只留 relay 候选，控制页有黄色标记 |
| 后台管理 | ✅ | 概览、设备管理、连接审计、黑名单、强制断开 |
| 心跳与掉线兜底 | ✅ | 25s 心跳 + 60s 巡检，断网也能判离线 |
| 断线自愈 | ✅ | 断线等 3 秒，仍不通就用 ICE 重启重新打洞，最多 3 次，不重建会话 |
| 连接诊断 | ✅ | 候选类型/编码/丢包/延迟实时可见，直连与中继一眼区分 |
| 自动降档 | ✅ | 帧率连续 3 秒低于 10fps 自动降档，避免卡成幻灯片 |
| MySQL / SQLite 双驱动 | ✅ | 默认 `node:sqlite` 开箱即跑；配 `MYSQL_HOST` 切 `mysql2` 连接池，仓储签名一致 |
| Redis 状态 + 多实例 | ✅ | 配 `REDIS_URL` 即把设备态/房间态/失败计数放 Redis，并挂 Socket.IO Redis 适配器，多节点互通 |

**尚未实现（明确不做假）**：硬件编码 / 4:4:4 色彩、虚拟显示器（需签名驱动）、安卓被控。
前两项需要原生 C++/Swift 与虚拟显示驱动，第三项需要 Kotlin 无障碍服务，均超出 WebRTC+Electron 技术栈。

## 二、目录结构

```
remote-desk/
├── server/            # 信令 + 设备/审计 API（Koa2 + Socket.IO + node:sqlite，零原生依赖）
│   ├── src/socket/hub.js      # 信令核心：注册/心跳/鉴权/房间/转发
│   ├── src/http/routes/admin.js
│   └── test/signaling.test.js # 25 项信令自测
├── web/               # Vue3 + Vite 前端
│   ├── src/views/Home.vue     # 主控入口
│   ├── src/views/Control.vue  # 远控画面 + 工具栏
│   ├── src/views/Host.vue     # 被控端
│   ├── src/views/Wall.vue     # 屏幕墙
│   ├── src/views/Admin.vue    # 后台
│   ├── src/rtc/master.ts      # 主控端 WebRTC 会话
│   ├── src/rtc/host.ts        # 被控端 WebRTC 会话
│   ├── src/rtc/input.ts       # 输入采集与归一化
│   └── test/e2e.mjs           # 23 项真实 Chrome 端到端测试
├── desktop/           # Electron 被控端
│   ├── main.js                # 注入/隐私屏/托盘/自启/自动选屏
│   └── test/smoke.js
├── turn/              # coturn 配置 + docker-compose + Dockerfile + nginx 反代
└── docs/              # 可行性分析 / 架构设计 / 开源版改造方案 / 部署运维
```

## 三、快速开始

前置：Node ≥ 22.5（用到内置 `node:sqlite`）。

```bash
# 1. 服务端
cd server && npm install && npm start
# 默认 http://0.0.0.0:7100，数据落在 server/data/remote-desk.db

# 2. 前端（开发模式，代理到 7100）
cd web && npm install && npm run dev
# 打开 http://localhost:5173
```

生产部署只需两步：`cd web && npm run build`，然后重启服务端——它会自动托管 `web/dist`，单进程即可对外服务。

桌面被控端：

```bash
cd desktop && npm install
npm run dev          # 连接本地 7100
```

打包：`npm run build:mac` / `npm run build:win`。macOS 正式分发需要 codesign + notarize，否则每次更新都要用户重新授权屏幕录制。

## 四、怎么用

1. 被控机打开 `/host`，页面显示 9 位设备码与 6 位密码，点「开始共享屏幕」。
2. 主控机打开首页，输入设备码 + 密码，进入控制页。
3. 控制页可切换码率档位、全屏、同步剪贴板、发文件、录制、开隐私屏。
4. 后台 `/admin`（默认 `admin` / `admin123`）可看设备在线状态、连接明细、拉黑与强制断开。

## 五、测试结果（当前仓库实测）

```bash
npm run test:server    # 37/37 通过（SQLite 模式）
npm run test:mysql     # 37/37 通过（真实 MySQL 5.7，同一套用例切驱动重跑）
npm run test:turn      # 21/21 通过（TURN 凭证，含与 openssl 的交叉验证）
npm run test:cluster   #  9/9 通过（两个节点 + 共享 MySQL + Redis，跨节点信令）
npm run test:e2e       # 43/43 通过（真实 Chrome + 真实 WebRTC，SQLite 与 MySQL 两种模式各跑一遍都是 43/43）
```

集群用例覆盖：被控端注册在节点 B、主控端从节点 A 查得到并连得上 → `room:start` 跨节点送达 →
offer/answer 双向跨节点转发 → 心跳读到跨节点并发数 → 节点 A 后台看到跨节点在线设备 →
离开通知跨节点送达 → 会话落库并带结束时间。

端到端覆盖：设备注册 → 鉴权失败/成功 → 视频连通并爬升到 1280×720 → 鼠标/键盘/点击注入 →
双向剪贴板 → 中文文本输入 → 文件传输 → 音频轨协商 → 编码策略切换 → 录制开关 → 一机多控并发与互不干扰 →
会话落库 → 断开与密码轮换 → 屏幕墙两路并发 → 后台 UI 渲染。

## 六、配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 7100 | 服务端口 |
| `DB_FILE` | server/data/remote-desk.db | SQLite 路径（SQLite 模式） |
| `DB_DRIVER` | 自动 | `sqlite` / `mysql`；设了 `MYSQL_HOST` 自动取 `mysql` |
| `MYSQL_HOST` / `MYSQL_PORT` | 空 / 3306 | 填了即切 MySQL |
| `MYSQL_USER` / `MYSQL_PASSWORD` | root / 空 | MySQL 账号 |
| `MYSQL_DATABASE` | remote_desk | 库名（表启动时自动建） |
| `REDIS_URL` | 空 | 如 `redis://127.0.0.1:6379/0`；填了即启用 Redis 状态 + 多实例适配器 |
| `NODE_ID` | 随机 node-xxxxxx | 多实例时用于区分节点 |
| `JWT_SECRET` | dev 值 | **生产必须修改** |
| `ADMIN_USER` / `ADMIN_PASSWORD` | admin / admin123 | 后台账号，**生产必须修改** |
| `STUN_URL` / `STUN_URLS` | Google 公共 STUN | 逗号分隔可给多个，生产建议换自建 |
| `TURN_URL` / `TURN_URLS` | 空 | 逗号分隔，建议 udp + tcp 两个入口 |
| `TURN_SECRET` | 空 | coturn `static-auth-secret`，配了走 REST 临时凭证（推荐） |
| `TURN_USER` / `TURN_PASS` | 空 | 静态账号模式，与 `TURN_SECRET` 二选一 |
| `TURN_TTL` | 3600 | 临时凭证有效期（秒） |
| `ALLOW_MULTI_CONTROL` | 空 | 设为 1 允许一机多主控 |
| `MAX_ROOMS_PER_AGENT` | 3 | 单台设备最大并发会话数 |

## 七、与 billd-desk 的关系

参考其「信令服务 + WebRTC P2P + 原生注入」的架构，但没有复用其代码：
它的开源版是 0.x 且服务端落后客户端 17 个月、文件传输依赖七牛云、服务地址硬编码。
本项目把这些点全部重写：零第三方云依赖、地址可配、协议自带版本与越权校验。
详见 `docs/开源版改造方案.md`。

**TURN 怎么配**见 [`docs/TURN配置.md`](docs/TURN配置.md)：两种认证模式、端口与证书、带宽估算、六类故障排查。