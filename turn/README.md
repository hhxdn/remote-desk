# turn/ —— 中继与部署

跨公网部署必须有三样东西：**TURN 中继、HTTPS、WebSocket 反代**。本目录提供可直接用的配置。

| 文件 | 用途 |
|---|---|
| `turnserver.conf` | coturn 配置，密钥模式 + 端口范围 + SSRF 防护 |
| `docker-compose.yml` | 一键起「信令服务 + coturn」 |
| `Dockerfile` | 多阶段构建：先 build 前端，再由 Node 单进程托管 |
| `nginx.conf` | HTTPS 反代 + `/socket.io/` WebSocket 升级 + 真实 IP 透传 |

## 用法

```bash
# 1. 改三处：realm、static-auth-secret、compose 里的 JWT_SECRET / ADMIN_PASSWORD
vim turn/turnserver.conf
vim turn/docker-compose.yml

# 2. 起服务
cd turn && docker compose up -d --build

# 3. 云安全组放通
#    TCP 443（页面 + 信令）
#    UDP 3478（STUN/TURN）
#    UDP 49152-65535（中继媒体）
```

## 关键点

- **只开 TCP 3478 是不行的**：媒体中继必须走 UDP，否则会退化成 TCP 中继，延迟翻倍。
- **`use-auth-secret` 模式**下 `TURN_USER` 随便填，真正校验的是 `TURN_PASS` 与 `static-auth-secret` 是否一致。
- **Nginx 只代理信令**，媒体不经过它。所以 Nginx 带宽不是瓶颈，TURN 服务器带宽才是。
- 中继带宽估算：1080p30 约 **4Mbps/路**，按峰值并发预留。
- 私有化内网部署（两端都在同一内网）可以完全不配 TURN，靠 STUN 直连即可。