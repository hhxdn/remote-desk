# server

信令与业务服务（Koa2 + Socket.IO + MySQL + Redis）。

职责：设备注册/心跳、房间管理、SDP/ICE 转发、连接记录落库、黑名单。

## 计划接口

- `POST /api/device/register` 设备注册，返回 deviceCode
- `POST /api/auth/login` 主控端登录
- `GET  /api/device/list` 我的设备列表
- `GET  /api/session/list` 连接记录
- `WS   /socket.io` 信令通道（事件表见 `docs/架构设计.md`）

## 启动（待实现）

```bash
cd server && pnpm i && pnpm dev
```