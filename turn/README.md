# turn

coturn 部署配置。没有 TURN，跨公网远控在对称 NAT / 企业防火墙下基本连不通。

## docker-compose 示例

```yaml
services:
  coturn:
    image: coturn/coturn:latest
    network_mode: host
    volumes:
      - ./turnserver.conf:/etc/coturn/turnserver.conf
    restart: always
```

## turnserver.conf 要点

```
listening-port=3478
tls-listening-port=5349
min-port=49152
max-port=65535
realm=desk.example.com
use-auth-secret
static-auth-secret=<随机长串>
no-multicast-peers
no-cli
```

- `use-auth-secret` 模式下，服务端用 `HMAC-SHA1(secret, username)` 动态签发临时账号，避免写死密码。
- 云服务器安全组必须放通 **UDP 3478** 与 **UDP 49152-65535**，只开 TCP 会退化成低效中继。
- 中继带宽是真实成本：1080p30 ≈ 4Mbps/路，按并发数预留。