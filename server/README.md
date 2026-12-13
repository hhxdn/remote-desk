# server/

信令与元数据服务：Koa2 + Socket.IO，持久化支持 `node:sqlite`（默认，Node ≥ 22.5 内置、零原生依赖）
与 MySQL（`mysql2` 连接池），状态层支持内存与 Redis。

```bash
npm install
npm start              # 默认 7100（SQLite + 内存）
npm test               # 37 项信令自测（真实起服务 + socket.io 客户端）
npm run test:mysql     # 同一套 37 项，切到真实 MySQL 重跑
npm run test:cluster   #  9 项，两个节点 + 共享 MySQL + Redis，验证跨节点信令
npm run test:turn      # 21 项，TURN 凭证两种模式，含 openssl 交叉验证
```

## 职责边界

只做三件事，**绝不中转视频流**：

1. 设备注册与身份（设备码 / token / 一次性密码轮换）
2. 主控鉴权与房间生命周期（单控或多控、黑名单、防爆破、心跳巡检）
3. SDP / ICE 信令转发、会话审计落库

## 目录

```
src/config.js            所有配置项集中，支持环境变量覆盖
src/db/index.js          驱动选择：有 MYSQL_HOST 或 DB_DRIVER=mysql 走 MySQL，否则 SQLite
src/db/sqlite.js         SQLite 实现（node:sqlite），三张表 + repo
src/db/mysql.js          MySQL 实现（mysql2/promise 连接池），表结构与 SQLite 一致
src/state/store.js       设备态/房间态/失败计数：内存实现与 Redis 实现，接口一致
src/utils/crypto.js      HS256 JWT、scrypt 密码、设备码/密码/房间号生成
src/socket/hub.js        信令核心：注册、心跳、连接、转发、房间收尾
src/http/app.js          REST + 静态托管（自动托管 ../web/dist）
src/http/routes/admin.js 后台接口（登录、概览、设备、会话、黑名单、踢人）
src/index.js             启动入口
test/signaling.test.js   37 项自测（两驱动通用）
test/cluster.test.js      9 项多实例测试（7201 / 7202 + Redis）
```

## 关键行为

- 设备每次注册都会**轮换密码**；连接结束（所有主控都离开）再轮换一次。
- 一机多控时 `agentRooms: Map<code, Set<roomId>>`，每路独立房间，信令只在自己的房间内转发。
- 主控候选里出现 `typ relay` 时把会话标记为走中继，后台可据此排查"为什么延迟高"。
- 心跳 25s，超 70s 未收到由巡检主动断开并置离线，避免断网后一直显示在线。

## 数据

默认落在 `server/data/remote-desk.db`（已 gitignore）。备份直接拷 `.db` + `-wal` + `-shm`。

切 MySQL 只需环境变量，不用改代码：

```bash
DB_DRIVER=mysql MYSQL_HOST=127.0.0.1 MYSQL_PORT=3306 \
MYSQL_USER=root MYSQL_PASSWORD=*** MYSQL_DATABASE=remote_desk npm start
```

多实例再加 `REDIS_URL=redis://127.0.0.1:6379/0` 与各自的 `NODE_ID`，其余不用动。
两驱动的仓储方法全部是 `async`、签名一致，接口层不区分当前用的是哪个驱动。