// 服务端配置：所有可变项集中在这里，通过环境变量覆盖，避免散落在业务代码里
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 项目根目录（server/ 的上一级）
const ROOT = path.resolve(__dirname, '..');

export const config = {
  // 监听端口
  port: Number(process.env.PORT || 7100),
  // 监听地址，0.0.0.0 便于局域网内其它设备访问
  host: process.env.HOST || '0.0.0.0',
  // 数据库驱动：sqlite（默认，零依赖）| mysql
  dbDriver: (
    process.env.DB_DRIVER || (process.env.MYSQL_HOST ? 'mysql' : 'sqlite')
  ).toLowerCase(),
  // SQLite 数据库文件位置
  dbFile: process.env.DB_FILE || path.join(ROOT, 'data', 'remote-desk.db'),
  // MySQL 连接参数（DB_DRIVER=mysql 时生效）
  mysql: {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'remote_desk',
  },
  // Redis 连接串：配置后启用多实例共享状态与跨节点信令
  redisUrl: process.env.REDIS_URL || '',
  // 实例标识：多节点部署时用于区分房间归属，默认随机
  nodeId: process.env.NODE_ID || `node-${Math.random().toString(36).slice(2, 8)}`,
  // 签名密钥：生产必须通过环境变量覆盖
  jwtSecret: process.env.JWT_SECRET || 'remote-desk-dev-secret-change-me',
  // 设备 token / 管理端 token 有效期（秒）
  deviceTokenTtl: 60 * 60 * 24 * 30,
  adminTokenTtl: 60 * 60 * 12,
  // 一次性连接密码的有效期（秒），过期后需在被控端刷新
  passwordTtl: 60 * 60 * 8,
  // 后台管理账号（MVP 阶段用配置代替用户表，README 已说明）
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  // 心跳超时：超过该时间没心跳判定离线（毫秒）
  heartbeatTimeout: 70 * 1000,
  // 同一 IP 连续密码错误达到阈值则临时拒绝（简单防爆破）
  authFailLimit: 5,
  authFailWindow: 10 * 60 * 1000,
  // 心跳清理扫描间隔（毫秒）
  sweepInterval: 30 * 1000,
  // 是否允许一台被控机同时被多个主控连接（默认关闭，避免相互抢控制权）
  allowMultiControl: /^(1|true|yes)$/i.test(process.env.ALLOW_MULTI_CONTROL || ''),
  // 单台设备的最大并发会话数，防止被批量挂满
  maxRoomsPerAgent: Number(process.env.MAX_ROOMS_PER_AGENT || 3),
};