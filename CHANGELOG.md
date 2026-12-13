# 更新日志

## 1.2.0（2026-12-13）

### 中继（TURN）从"配置通了"到"真跑通了"

- 之前只验证到「凭证算法与 coturn 规范一致 + 服务端正确下发」，**没有做过真实中继测试**。本版把这一层补齐：
  本机装 coturn 4.19.2（macOS 13 上 Docker Desktop 4.79 要求系统 14.0，装不上，改用 brew 二进制），
  `turnutils_uclient` 实测 `allocate` 成功、拿到 relay 地址 127.0.0.1:49262、20 发 20 收 0 丢包。
- **强制中继开关**：主控与被控统一走 `web/src/rtc/config.ts`，支持 `?relay=1` 或
  `localStorage['rd:force_relay']='1'` 把 `iceTransportPolicy` 收窄为 `relay`，只保留 TURN 候选，
  用于排障和验证中继链路。控制页工具栏会显示黄色「强制中继」标记，避免被误当成网络变差。
- **中继端到端用例**：`RD_RELAY=1 node web/test/e2e.mjs` 让真实 Chrome 两端只走中继跑完整流程，
  新增断言「强制中继下判定为中继」「界面标记强制中继」。实测 44 项全通过（SQLite 与 MySQL 各一遍）。
- 新增 `npm run test:relay` 一键入口。

### 文档与实现细节

- `docs/TURN配置.md` 新增第 11 节：macOS 无 Docker 用 coturn 二进制的完整步骤，以及两个实测踩到的坑——
  本机测试必须 `allow-loopback-peers`（否则 ChannelBind 一直 403，看着像凭证错），
  以及配置文件末行必须有换行（否则会和下一项粘成 `verboseallow-loopback-peers`，coturn 只报 Bad configuration format）。
- 修正 E2E 会话审计断言：改为按设备码过滤本次会话，MySQL 模式下库复用不再把总数顶大。

## 1.1.0（2026-12-13）

### 连接稳定性

- **断线自愈**：连接状态变为 `disconnected` 后先等 3 秒（网络抖动通常自己恢复），仍不通就发一个带
  `iceRestart` 的 offer 重新打洞，最多重试 3 次；`failed` 状态直接重启。整个过程不重建房间、不重开会话，
  被控端把它们当普通 offer 处理，无需改动。
- 重连过程会在界面上提示「连接中断，正在重连（第 N 次）」，避免用户以为卡死。

### 画质与自适应

- **自动降档**：画面掉到 10fps 以下连续 3 秒，说明带宽撑不住当前档位，自动降到不高于当前实际码率
  60% 的最高档位，并提示降到了哪一档；20 秒内不重复触发，防止来回跳。
- **降级偏好随策略联动**：文字优先时 `degradationPreference=maintain-resolution`（降帧保清晰），
  流畅优先时改为 `maintain-framerate`（降分辨率保流畅）。

### 诊断可见性

- 主控端统计栏新增**链路类型标记**：直连（绿）/ 中继（黄），鼠标悬停有说明。
- 新增**连接诊断面板**：候选类型、编码（VP8/VP9/H264）、分辨率、帧率、实时码率、往返延迟、
  丢包率、当前档位。丢包超过 0.5% 在统计栏直接标红。
- 丢包率按**增量**计算（不累加历史值），避免早期抖动一直挂在面板上。

### 后台

- 概览新增 **P2P 直连率** 与 **中继占比** 两张卡片（互补为 100%），中继超过 50% 标黄。
  这两个数比“在线设备数”更能说明网络质量：直连率高说明 STUN/打洞正常，长期靠中继说明该查
  TURN 与两端网络策略。
- `sessionRepo.stats()` 两个驱动同步补 `relayTotal`。

### TURN

- 新增 `server/src/utils/turn.js`：支持 coturn 的 **REST 临时凭证**（`TURN_SECRET`，HMAC-SHA1，
  一次一密、到期失效）与**静态账号**（`TURN_USER`/`TURN_PASS`）两种模式。
- `TURN_URLS` / `STUN_URLS` 支持逗号分隔多入口（UDP 打不通可退 TCP）。
- 修掉 `docker-compose.yml` 里 server 配静态账号、coturn 却开 `use-auth-secret` 的必然 401 问题。
- `turnserver.conf` 注释掉没有证书的 `tls-listening-port`（否则 coturn 启动即失败）。
- 新增 `docs/TURN配置.md`：两种模式对照、端口与证书、带宽估算、六类故障排查。

### 测试

- 新增 `server/test/turn.test.js` 21 项，其中凭证用 `openssl dgst -sha1 -hmac` 独立复算交叉验证。
- E2E 从 36 项增到 43 项：链路类型标记、诊断面板 9 项指标、候选类型非空、直连率与中继占比互补。
- 服务端从 35 项增到 37 项：概览接口的直连率/中继占比断言。

### 版本

- 四个包（根 / server / web / desktop）版本统一为 1.1.0，安装包 `RemoteDesk-1.1.0.dmg`。

## 1.0.0（2026-12-13）

首个可用版本。

- 服务端：Koa2 + Socket.IO，设备码 + 一次性密码，SDP/ICE 转发，房间隔离与越权拦截，
  单控 / 一机多控（`MAX_ROOMS_PER_AGENT` 默认 3），心跳与掉线兜底，后台审计与黑名单。
- 数据层：`node:sqlite` 默认，MySQL 双驱动（全 async 仓储，签名一致）。
- 状态层：内存与 Redis 双实现，配 `REDIS_URL` 时挂 Socket.IO Redis 适配器，房间转发对
  socket id 定点 emit，支持多节点。
- 主控端：WebRTC 接收、键鼠注入、双向剪贴板、中文整段文本、文件传输、录制、隐私屏、
  声音、多显示器、码率档位、屏幕墙。
- 被控端：Web 共享屏幕 + Electron 桌面端（系统级注入、托盘、开机自启、多屏切换、dmg）。
- 部署：coturn 配置、Dockerfile、nginx 反代、docker-compose（含 MySQL + Redis）。
- 测试：服务端 35、集群 9、E2E 36。