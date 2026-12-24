// 同步规则脚本：把 rules/deadline_rules.json 与 rules/holidays.json 生成为应用内嵌的 app/rules-data.js
// 用法（项目根目录）：node 同步规则.mjs
// 修改规则表或节假日数据后运行本脚本，再运行 node 重新打包.mjs 即可生效。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export function syncRules(){
  const rulesPath = path.join(root, 'rules', 'deadline_rules.json');
  const holPath = path.join(root, 'rules', 'holidays.json');
  const outPath = path.join(root, 'case-manager-app', 'app', 'rules-data.js');
  if(!fs.existsSync(rulesPath)) throw new Error('找不到规则表：' + rulesPath);
  if(!fs.existsSync(holPath)) throw new Error('找不到节假日数据：' + holPath);
  const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  const holidays = JSON.parse(fs.readFileSync(holPath, 'utf8'));

  // 基础校验（与 deadline_core.js 的 validateRules 同口径；这里不依赖浏览器环境）
  const errs = [];
  const tIds = new Set((rules.triggerTypes || []).map(t => t.id));
  const rIds = new Set();
  for(const r of (rules.rules || [])){
    if(!r.id) { errs.push('规则缺少 id'); continue; }
    if(rIds.has(r.id)) errs.push('规则 id 重复：' + r.id);
    rIds.add(r.id);
    if(!tIds.has(r.trigger)) errs.push(r.id + ' 的 trigger 不存在：' + r.trigger);
    if(!['civil', 'criminal', 'admin', 'arbitration'].includes(r.scope)) errs.push(r.id + ' 的 scope 无效：' + r.scope);
    if(!r.basis) errs.push(r.id + ' 缺少 basis');
    if(r.kind === 'statutory' && (!r.duration || !(r.duration.n > 0) || !['day', 'working_day', 'month', 'year'].includes(r.duration.unit))) errs.push(r.id + ' 的 duration 无效');
    if(r.kind === 'court_specified' && r.duration !== null) errs.push(r.id + ' court_specified 的 duration 应为 null');
  }
  for(const [y, o] of Object.entries(holidays.years || {})){
    for(const d of (o.holidays || [])){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(d) || !d.startsWith(y + '-')) errs.push('节假日日期无效：' + d);
      const w = new Date(d + 'T00:00:00Z').getUTCDay();
      if(w === 0 || w === 6) { /* 周末也可以是法定假日，允许 */ }
    }
    for(const d of (o.workdays || [])){
      const w = new Date(d + 'T00:00:00Z').getUTCDay();
      if(w !== 0 && w !== 6) errs.push('调休上班日必须是周末：' + d);
      if((o.holidays || []).includes(d)) errs.push('同一日期既是假日又是上班日：' + d);
    }
  }
  if(errs.length) throw new Error('规则表校验失败：\n' + errs.join('\n'));

  const js = '// 本文件由 同步规则.mjs 根据 rules/deadline_rules.json 与 rules/holidays.json 自动生成，请勿手改。\n' +
    '// 修改规则请改 rules/*.json，然后在项目根目录运行：node 同步规则.mjs\n' +
    'window.DEADLINE_RULES = ' + JSON.stringify(rules) + ';\n' +
    'window.HOLIDAYS = ' + JSON.stringify(holidays) + ';\n';
  fs.writeFileSync(outPath, js, 'utf8');
  return { rules: (rules.rules || []).length, triggers: (rules.triggerTypes || []).length, years: Object.keys(holidays.years || {}).sort() };
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url){
  try{
    const r = syncRules();
    console.log('已同步规则到 app/rules-data.js：规则 ' + r.rules + ' 条，触发事件 ' + r.triggers + ' 种，节假日 ' + r.years.join(' / '));
  }catch(e){
    console.error(e.message || e);
    process.exit(1);
  }
}
