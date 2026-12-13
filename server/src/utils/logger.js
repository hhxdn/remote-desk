// 轻量日志：统一带时间戳与级别，便于线上排查
const LEVEL_COLOR = {
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  debug: '\x1b[90m',
};
const RESET = '\x1b[0m';

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function write(level, args) {
  const color = LEVEL_COLOR[level] || '';
  console.log(`${color}[${stamp()}] [${level.toUpperCase()}]${RESET}`, ...args);
}

export const logger = {
  info: (...args) => write('info', args),
  warn: (...args) => write('warn', args),
  error: (...args) => write('error', args),
  debug: (...args) => (process.env.DEBUG ? write('debug', args) : undefined),
};