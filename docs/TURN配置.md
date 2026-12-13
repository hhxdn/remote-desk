# TURN 怎么配、怎么用

先说结论：**两端在内网或同一城市、NAT 类型正常时，不配 TURN 也能用**；一旦碰到对称 NAT、公司防火墙、运营商级 NAT（4G/5G 热点），P2P 打不通，画面就黑屏或一直「连接中」。这时必须上 TURN。

## 1. 先判断你到底需不需要

不用配的情形：

- 主控和被控在同一个局域网（家里/办公室同一 Wi-Fi）
- 或双方都在公网可路由地址上

要配的情形（命中任意一条就该配）：

- 一端在公司网络、酒店网络、学校网络
- 一端走手机热点 / 4G / 5G
- 两端都能建连但一直停在「正在连接」、画面不出
- 后台审计里 `relay` 一列长期为空，且连接成功率明显偏低

判断方法：先不配 TURN 连一次，能通就不用管。这比上来就折腾证书端口省事得多。

## 2. 三种 TURN 放哪

| 方案 | 适用 | 代价 |
|---|---|---|
| 和被控端装同一台机器（`turn/docker-compose.yml`） | 自测、小规模 | 带宽吃这台机器的上行 |
| 独立一台云服务器专门跑 coturn | 生产推荐 | 多一台机器的钱，但隔离得好 |
| 云厂商托管的 TURN（阿里云 RTC 旁路、腾讯 TRTC 等） | 不想运维 | 按流量付费，配置要去控制台拿 |

下面讲的都是自建 coturn，这也是本项目 `turn/` 目录已经写好的那套。

## 3. 服务端只认这几个环境变量

| 变量 | 作用 |
|---|---|
| `STUN_URL` / `STUN_URLS` | STUN 地址，逗号分隔可给多个；默认是 Google 公共 STUN，**国内建议换成自建或云厂商** |
| `TURN_URL` / `TURN_URLS` | TURN 地址，逗号分隔；建议同时给 UDP 和 TCP 两个入口 |
| `TURN_SECRET` | coturn 的 `static-auth-secret`，配了就启用 REST 临时凭证模式（推荐） |
| `TURN_USER` / `TURN_PASS` | 静态账号模式用，和 `TURN_SECRET` 二选一 |
| `TURN_TTL` | 临时凭证有效期，秒，默认 3600 |

优先级：配了 `TURN_SECRET` 就走 REST 模式，同时配了静态账号也以 REST 为准。

## 4. 推荐做法：REST 临时凭证（coturn 默认模式）

这是 coturn 官方推荐的姿势：服务端不外发固定密码，而是每次建连现算一个「过期时间戳:标识」，凭证到期自动失效，泄露了也撑不过一小时。

**第一步，coturn 侧**（`turn/turnserver.conf` 已经是这个模式）：

```ini
listening-port=3478
min-port=49152
max-port=65535
realm=desk.example.com
use-auth-secret
static-auth-secret=换成一串足够长的随机串
stale-nonce=600
```

`static-auth-secret` 生成方式：

```bash
openssl rand -hex 32
```

**第二步，服务端侧**：

```bash
TURN_URLS="turn:desk.example.com:3478,turn:desk.example.com:3478?transport=tcp" \
TURN_SECRET=上面那串一样的值 \
node server/src/index.js
```

给两个入口是有意的：先试 UDP，被防火墙挡了还能退到 TCP。代价是 TCP 中继延迟更高，只是兜底。

**第三步，验证凭证是通的**。服务端注册接口的返回里就能看到：

```json
{
  "urls": ["turn:desk.example.com:3478", "turn:desk.example.com:3478?transport=tcp"],
  "username": "1797158523:823542500",
  "credential": "kQ3Z0mH8fS1sXp2vB6nWcA=="
}
```

`username` 冒号前面是过期时间戳（秒），后面是设备码或房间号。想看 TURN 是否真能用，浏览器打开 [Trickle ICE](https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/) 填这三个值，点 Gather candidates：出现 `typ relay` 就说明中继可用，只有 `srflx` 说明 TURN 没生效（多半是认证或端口问题）。

## 5. 备选做法：静态账号

不想让服务端参与算凭证，就把 coturn 切成静态账号模式：

```ini
# 注释掉 use-auth-secret 与 static-auth-secret
lt-cred-mech
user=deskuser:deskpass
```

服务端：

```bash
TURN_URL=turn:desk.example.com:3478 TURN_USER=deskuser TURN_PASS=deskpass node server/src/index.js
```

**这两个模式不能混用**，混了就是经典的 401：coturn 开着 `use-auth-secret`，客户端却拿着固定账号密码去认证，coturn 只认 HMAC 格式的用户名，直接拒绝。本项目之前就是这个隐患，现在已经修掉——服务端按你配的变量决定用哪套凭证。

## 6. 端口与证书（最容易被防火墙卡住的地方）

必须放通：

| 端口 | 协议 | 用途 |
|---|---|---|
| 3478 | UDP | STUN/TURN 主端口（**只开 TCP 不够，媒体必须 UDP**） |
| 3478 | TCP | 客户端退到 TURN over TCP 时用 |
| 49152-65535 | UDP | 中继媒体端口段，配了 `min-port` / `max-port` 就别乱改 |
| 443 | TCP | 页面 + 信令（Nginx 反代，媒体不走这里） |
| 5349 | TCP | 只有启用 TLS 时才需要 |

云服务器上要同时改**安全组**和机器自身的**防火墙**（`ufw` / `firewalld` / `iptables`），只改一个是最常见的「配了还是不通」。

TLS（`turns:`）是可选的，但有两个场景必须上：浏览器只允许 HTTPS 页面用麦克风/剪贴板，以及某些企业网络封了 UDP 只放 443。启用时：

```ini
tls-listening-port=5349
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
```

证书用 certbot 申请，域名必须和 `realm` 一致。**没有证书时千万别留着 `tls-listening-port`**，coturn 会直接启动失败——原配置里就有这个雷，现在已经改成注释掉并加说明。

## 7. 起服务

```bash
# 改三处：realm、static-auth-secret、compose 里的 JWT_SECRET / ADMIN_PASSWORD
vim turn/turnserver.conf
vim turn/docker-compose.yml

cd turn && docker compose up -d --build
docker compose logs -f coturn   # 看有没有报错
```

compose 里 coturn 用的是 `network_mode: host`，因为 TURN 需要直接拿到真实 UDP 端口和客户端地址；放在 bridge 网络里要么端口映射一大段，要么候选地址全错。

没有 Docker 时直接装 coturn：

```bash
# Debian/Ubuntu
apt install coturn && systemctl enable --now coturn
# macOS 自测
brew install coturn && turnserver -c ./turn/turnserver.conf
```

## 8. 带宽怎么估

- 1080p30 中继约 **4 Mbps / 路**（上下行各算），720p 约 1.5-2 Mbps
- 10 路并发 1080p ≈ 40 Mbps，这就是选机器规格的依据
- 中继走的是**被控端上行 + TURN 服务器双向**，主控端的下行不经过你的服务器
- 想省带宽：控制页切「流畅优先」，或把 `max-bps` 打开限速

## 9. 出问题怎么查

| 现象 | 大概原因 | 怎么确认 |
|---|---|---|
| 一直连不上，TURN 日志全是 401 | 认证模式对不上（`use-auth-secret` 配了静态账号） | 看用户名是不是 `时间戳:标识` 格式 |
| 有 `srflx` 没有 `relay` | 中继端口 UDP 段没放通 | 安全组 + 机器防火墙都查一遍 |
| 报 438 stale nonce | 服务器与客户端时钟差太多 | `ntpdate` 校时，或调大 `stale-nonce` |
| 配了 TURN 却仍走 P2P 失败 | 客户端拿到的 `urls` 少了 transport | 检查 `TURN_URLS` 是否含 `?transport=tcp` |
| 通一会儿断，日志有 allocation timeout | 中继端口段被 NAT 回收 | 缩短端口段到 49152-65535 内更小的范围并确认映射 |
| 内网部署完全连不上 | `realm` 与访问地址不匹配 / 内网 DNS 解析不到 | 内网直接用 IP 做 `TURN_URL` |

项目后台的「连接明细」里有一列记录本次是否走了中继。长期 100% 走中继说明 P2P 成功率差，该检查 STUN 或者两端网络策略，而不是继续加带宽。

## 10. 本项目的实现与验证

凭证逻辑在 `server/src/utils/turn.js`，`hub.js` 在设备注册和主控连接两处下发同一套 ICE 配置（注册用设备码做标识，连接用 roomId）。

`server/test/turn.test.js` 21 项全通过，其中关键几项是真实交叉验证而不是自说自话：

- JS 算出的 `credential` 与 `openssl dgst -sha1 -hmac` 独立复算结果逐字节相同
- 真实起服务，注册返回的 TURN 条目带 udp/tcp 两个入口，凭证格式为 `过期时间戳:设备码`
- 主控连接返回的 username 以 roomId 结尾
- `TURN_SECRET` 与静态账号同时配置时优先 REST 模式
- `STUN_URL=''` 显式置空时不再塞默认 STUN

没验证的部分说清楚：本机既没有 Docker 也没有 coturn 二进制，所以**没有做过真实的中继打洞测试**，验证到「凭证算法与 coturn 规范一致 + 服务端正确下发」这一层。要在真机上确认端到端，按第 4 节的 Trickle ICE 走一遍，出现 `typ relay` 就算通。