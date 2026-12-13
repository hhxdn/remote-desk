// 数据访问层入口：按配置选择驱动，上层只认 deviceRepo / sessionRepo / blacklistRepo
// DB_DRIVER=sqlite（默认）| mysql
// MySQL 也可用 MYSQL_HOST 存在来自动启用，避免额外配置
// 驱动模块用动态 import：选 MySQL 时不会去加载 node:sqlite，避免那条 ExperimentalWarning
import { config } from '../config.js';

const useMysql = config.dbDriver === 'mysql';

export const driverName = useMysql ? 'mysql' : 'sqlite';

// 初始化后填充的真实实现
let impl = null;

export async function initDb() {
  if (useMysql) {
    impl = await import('./mysql.js');
    await impl.initDb({ mysql: config.mysql });
  } else {
    impl = await import('./sqlite.js');
    await impl.initDb({ dbFile: config.dbFile });
  }
}

// 统一转发：上层调用点在 initDb() 之后，因此每次调用都能拿到真实实现
function delegate(name) {
  return new Proxy(
    {},
    {
      get(_t, method) {
        if (!impl) throw new Error('数据库尚未初始化，请先 await initDb()');
        const target = impl[name];
        const fn = target[method];
        if (typeof fn !== 'function') throw new Error(`${name}.${String(method)} 不存在`);
        return (...args) => fn.apply(target, args);
      },
    },
  );
}

export const deviceRepo = delegate('deviceRepo');
export const sessionRepo = delegate('sessionRepo');
export const blacklistRepo = delegate('blacklistRepo');

// 关停时释放连接池（SQLite 无需处理）
export async function closeDb() {
  if (impl?.closeDb) await impl.closeDb();
}