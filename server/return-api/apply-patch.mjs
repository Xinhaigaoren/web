// 自动把「2027 返校报名 API」挂载进 server.js（幂等，可重复执行）
// 仅插入两行：一行注释 + 一行 app.use 挂载，位置在全局 404 兜底之前。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(here, '../server.js');

const MARK = '// ===== 2027 年情系海高校友返校报名系统（独立模块，见 return-api/router.js） =====';
const MOUNT =
  MARK +
  "\napp.use('/api/return', require('./return-api/router.js')({ dbQuery, ok, fail, requireAuth, requireAdmin, TOKEN_SECRET }));\n\n";

const ANCHOR = "app.use((req, res) => {\n  fail(res, 404, '接口不存在');\n});";

let src = fs.readFileSync(target, 'utf8');

if (src.includes(MARK)) {
  console.log('server.js 已挂载过返校报名路由，跳过');
  process.exit(0);
}

const parts = src.split(ANCHOR);
if (parts.length !== 2) {
  console.error('未找到唯一的 404 兜底锚点，parts=' + parts.length);
  process.exit(1);
}

src = parts[0] + MOUNT + ANCHOR + parts[1];
fs.writeFileSync(target, src);

// 语法自检：改写后必须仍是合法 JS
execFileSync(process.execPath, ['--check', target], { stdio: 'inherit' });
console.log('已写入挂载代码：' + target);