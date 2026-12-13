// TURN 凭证构造：兼容 coturn 的两种认证模式
// 1) REST API 模式（use-auth-secret）：短期凭证，username = 过期时间戳:标识，
//    credential = base64(HMAC-SHA1(static-auth-secret, username))
//    —— 这是 coturn 官方推荐做法，凭证随连接生成、到期自动失效，泄露了也很快没用
// 2) 静态用户模式（lt-cred-mech + user=）：username / credential 直接来自配置
// 之所以要两套：只配 TURN_USER/TURN_PASS 去连 use-auth-secret 的 coturn 会一直 401，
// 这是自建 TURN 最常见的坑，所以凭证必须由服务端按模式生成后下发给客户端。
import crypto from 'node:crypto';

// 把 TURN_URLS（逗号分隔）或单个 TURN_URL 解析成数组，便于同时给出 udp/tcp/tls 三种入口
export function parseTurnUrls(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// 生成 REST API 模式的临时凭证
// secret: coturn 的 static-auth-secret；ttl 秒；identity 只是用户名里的标识（设备码/roomId）
export function buildRestCredential(secret, identity = 'desk', ttl = 3600, now = Date.now()) {
  const expiry = Math.floor(now / 1000) + Math.max(60, Number(ttl) || 3600);
  const username = `${expiry}:${identity}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, expiry };
}

// 对外暴露给客户端的 ICE 配置
// 环境变量优先级：TURN_SECRET（REST 模式）> TURN_USER/TURN_PASS（静态模式）> 只给 STUN
export function buildIceServers(env = process.env, identity = 'desk', now = Date.now()) {
  const list = [];

  // STUN 支持多个，逗号分隔；默认值只适合本地自测，生产建议换成自建或云厂商 STUN
  // 显式配成空串表示"不要 STUN"，所以这里不能用 || 兜底，否则空串会被默认值顶掉
  const stunRaw =
    env.STUN_URLS !== undefined ? env.STUN_URLS
      : env.STUN_URL !== undefined ? env.STUN_URL
        : 'stun:stun.l.google.com:19302';
  const stuns = parseTurnUrls(stunRaw);
  if (stuns.length) list.push({ urls: stuns });

  const turns = parseTurnUrls(env.TURN_URLS || env.TURN_URL);
  if (turns.length) {
    if (env.TURN_SECRET) {
      const { username, credential } = buildRestCredential(
        env.TURN_SECRET,
        identity,
        env.TURN_TTL || 3600,
        now
      );
      list.push({ urls: turns, username, credential });
    } else if (env.TURN_USER) {
      list.push({ urls: turns, username: env.TURN_USER, credential: env.TURN_PASS || '' });
    }
  }

  return list;
}