# server/

信令与元数据服务：Koa2 + Socket.IO + `node:sqlite`（Node ≥ 22.5 内置，**零原生依赖**）。

```bash
npm install
npm start              # 默认 7100
npm test               # 35 项信令自测（真实起服务 + socket.io 客户端）
```

## 职责边界

只做三件事，**绝不中转视频流**：

1. 设备注册与身份（设备码 / token / 一次性密码轮换）
2. 主控鉴权与房间生命周期（单控或多控、黑名单、防爆破、心跳巡检）
3. SDP / ICE 信令转发、会话审计落库

## 目录

```
src/config.js            所有配置项集中，支持环境变量覆盖
src/db.js                三张表 device / session_log / blacklist + repo 封装
src/utils/crypto.js      HS256 JWT、scrypt 密码、设备码/密码/房间号生成
src/socket/hub.js        信令核心：注册、心跳、连接、转发、房间收尾
src/http/app.js          REST + 静态托管（自动托管 ../web/dist）
src/http/routes/admin.js 后台接口（登录、概览、设备、会话、黑名单、踢人）
src/index.js             启动入口
test/signaling.test.js   35 项自测
```

## 关键行为

- 设备每次注册都会**轮换密码**；连接结束（所有主控都离开）再轮换一次。
- 一机多控时 `agentRooms: Map<code, Set<roomId>>`，每路独立房间，信令只在自己的房间内转发。
- 主控候选里出现 `typ relay` 时把会话标记为走中继，后台可据此排查"为什么延迟高"。
- 心跳 25s，超 70s 未收到由巡检主动断开并置离线，避免断网后一直显示在线。

## 数据

默认落在 `server/data/remote-desk.db`（已 gitignore）。备份直接拷 `.db` + `-wal` + `-shm`。