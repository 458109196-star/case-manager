// 期限引擎核心（纯函数，无 DOM / 无文件系统 / 无模型调用）
// 浏览器：window.DeadlineCore；Node：module.exports（供 _测试/test_deadline_engine.cjs 使用）
// 规则表与节假日数据由 rules-data.js（由 同步规则.mjs 从 rules/*.json 生成）提供，本文件只做计算。
(function(root, factory){
  if(typeof module === 'object' && module.exports){ module.exports = factory(); }
  else { root.DeadlineCore = factory(); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function(){
  'use strict';

  const UNITS = ['day', 'working_day', 'month', 'year'];
  const SCOPES = ['civil', 'criminal', 'admin', 'arbitration'];
  const UNIT_LABEL = { day: '日', working_day: '个工作日', month: '个月', year: '年' };

  function pad2(n){ return String(n).padStart(2, '0'); }
  function isDateStr(s){ return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
  function toUTC(ds){
    const p = String(ds).split('-').map(Number);
    return Date.UTC(p[0], p[1] - 1, p[2]);
  }
  function fmtUTC(ms){
    const d = new Date(ms);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function addDays(ds, n){
    return fmtUTC(toUTC(ds) + n * 86400000);
  }
  function dayOfWeek(ds){
    return new Date(toUTC(ds)).getUTCDay(); // 0=周日 … 6=周六
  }
  // 自然月/年：到期月对应日；没有对应日的取月末（民法典第202条）
  function addMonthsClamped(ds, n){
    const p = String(ds).split('-').map(Number);
    const y = p[0], m = p[1] - 1, d = p[2];
    const first = new Date(Date.UTC(y, m + n, 1));
    const ty = first.getUTCFullYear(), tm = first.getUTCMonth();
    const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return ty + '-' + pad2(tm + 1) + '-' + pad2(Math.min(d, lastDay));
  }

  // 节假日索引：holidays = { years: { '2026': { holidays:[], workdays:[] } } }
  function buildHolidayIndex(holidays){
    const map = {}, years = {}, labels = {};
    const ys = (holidays && holidays.years) || {};
    for(const y of Object.keys(ys)){
      const o = ys[y] || {};
      years[y] = true;
      for(const d of (o.holidays || [])) map[d] = 'h';
      for(const d of (o.workdays || [])) map[d] = 'w';
      for(const d of Object.keys(o.labels || {})) labels[d] = o.labels[d];
    }
    return { map: map, years: years, labels: labels };
  }
  function isNonWorkday(ds, idx){
    const h = idx && idx.map ? idx.map[ds] : '';
    if(h === 'w') return false;  // 调休上班日按工作日
    if(h === 'h') return true;   // 法定节假日
    const w = dayOfWeek(ds);
    return w === 0 || w === 6;
  }
  function hasHolidayYear(ds, idx){
    return !!(idx && idx.years && idx.years[String(ds).slice(0, 4)]);
  }
  // 从 start 起数 n 个工作日（start 本身是工作日则计为第 1 个）
  function addWorkingDays(start, n, idx){
    if(!(n > 0)) return start;
    let cur = start, cnt = 0, guard = 0;
    while(guard++ < 4000){
      if(!isNonWorkday(cur, idx)){
        cnt++;
        if(cnt === n) return cur;
      }
      cur = addDays(cur, 1);
    }
    return cur;
  }

  function findServiceMethod(methods, id){
    for(const m of (methods || [])) if(m && m.id === id) return m;
    return null;
  }

  // 计算单条期限：返回 { baseDate, calcDueDate, needInput, holidayDataMissing }
  function computeDeadline(rule, trigger, opts){
    opts = opts || {};
    const idx = opts.index || buildHolidayIndex(opts.holidays || { years: {} });
    const out = { baseDate: '', calcDueDate: '', needInput: false, holidayDataMissing: false };
    if(!rule || !trigger || !isDateStr(trigger.date)) return out;

    // 1) 送达方式修正（如公告送达 +30 日视为送达），仅 applyServiceMethod=true 的规则生效
    let eff = trigger.date;
    if(rule.applyServiceMethod && trigger.method){
      const m = findServiceMethod(opts.serviceMethods, trigger.method);
      if(m && +m.prependDays) eff = addDays(eff, +m.prependDays);
    }
    out.baseDate = eff;

    // 2) 法院指定类：不自动推算，只生成“待录入日期”的条目
    if(rule.kind === 'court_specified' || !rule.duration || !(+rule.duration.n > 0) || UNITS.indexOf(rule.duration.unit) < 0){
      out.needInput = true;
      return out;
    }

    // 3) 起算：期间开始的日不计入（民诉法第85条）
    const start = rule.countFrom === 'next_day' ? addDays(eff, 1) : eff;
    const n = +rule.duration.n;
    let due;
    switch(rule.duration.unit){
      case 'day': due = addDays(start, n - 1); break;
      case 'working_day': due = addWorkingDays(start, n, idx); break;
      case 'month': due = rule.countFrom === 'next_day' ? addMonthsClamped(eff, n) : addDays(addMonthsClamped(eff, n), -1); break;
      case 'year': due = rule.countFrom === 'next_day' ? addMonthsClamped(eff, n * 12) : addDays(addMonthsClamped(eff, n * 12), -1); break;
      default: out.needInput = true; return out;
    }

    // 4) 届满日顺延（民诉法第85条：最后一日是法定休假日的，以休假日后第一日为届满日）
    const roll = rule.roll || 'forward';
    if(roll === 'forward'){
      let guard = 0;
      while(isNonWorkday(due, idx) && guard++ < 400) due = addDays(due, 1);
    } else if(roll === 'backward'){
      let guard = 0;
      while(isNonWorkday(due, idx) && guard++ < 400) due = addDays(due, -1);
    }
    out.calcDueDate = due;
    out.holidayDataMissing = !hasHolidayYear(due, idx);
    return out;
  }

  // 匹配规则：触发事件一致 + 审核状态不是 deprecated + 启用范围 + 审理程序段
  function matchRules(rules, triggerTypeId, caseInfo, enabledScopes){
    const ci = caseInfo || {};
    return (rules || []).filter(function(r){
      if(!r || r.trigger !== triggerTypeId) return false;
      if(r.review === 'deprecated') return false;
      if(enabledScopes && enabledScopes.length && enabledScopes.indexOf(r.scope) < 0) return false;
      if(r.procedures && r.procedures.indexOf('*') < 0){
        if(ci.cx && r.procedures.indexOf(ci.cx) < 0) return false;
      }
      return true;
    });
  }

  function durationText(rule){
    if(!rule || rule.kind === 'court_specified' || !rule.duration) return '法院指定';
    return rule.duration.n + ' ' + (UNIT_LABEL[rule.duration.unit] || rule.duration.unit);
  }

  // 规则表结构校验（同步脚本与测试共用）
  function validateRules(data){
    const errs = [];
    if(!data || !Array.isArray(data.rules)) return ['缺少 rules 数组'];
    const tIds = {}, sIds = {}, rIds = {};
    for(const t of (data.triggerTypes || [])){
      if(!t.id) errs.push('triggerType 缺少 id');
      else if(tIds[t.id]) errs.push('triggerType id 重复：' + t.id);
      else tIds[t.id] = true;
    }
    for(const s of (data.serviceMethods || [])){
      if(!s.id) errs.push('serviceMethod 缺少 id');
      else if(sIds[s.id]) errs.push('serviceMethod id 重复：' + s.id);
      else sIds[s.id] = true;
    }
    for(const r of data.rules){
      if(!r.id) { errs.push('规则缺少 id'); continue; }
      if(rIds[r.id]) errs.push('规则 id 重复：' + r.id);
      rIds[r.id] = true;
      if(!r.name) errs.push(r.id + ' 缺少 name');
      if(!tIds[r.trigger]) errs.push(r.id + ' 的 trigger 不存在：' + r.trigger);
      if(SCOPES.indexOf(r.scope) < 0) errs.push(r.id + ' 的 scope 无效：' + r.scope);
      if(!r.basis) errs.push(r.id + ' 缺少法条依据 basis');
      if(['draft', 'approved', 'deprecated'].indexOf(r.review) < 0) errs.push(r.id + ' 的 review 无效：' + r.review);
      if(r.kind === 'statutory'){
        if(!r.duration || !(+r.duration.n > 0) || UNITS.indexOf(r.duration.unit) < 0) errs.push(r.id + ' 缺少有效 duration');
      } else if(r.kind === 'court_specified'){
        if(r.duration !== null) errs.push(r.id + ' court_specified 的 duration 应为 null');
      } else {
        errs.push(r.id + ' 的 kind 无效：' + r.kind);
      }
      if(!Array.isArray(r.procedures) || !r.procedures.length) errs.push(r.id + ' 缺少 procedures');
    }
    return errs;
  }

  return {
    UNITS: UNITS,
    SCOPES: SCOPES,
    UNIT_LABEL: UNIT_LABEL,
    isDateStr: isDateStr,
    addDays: addDays,
    dayOfWeek: dayOfWeek,
    addMonthsClamped: addMonthsClamped,
    buildHolidayIndex: buildHolidayIndex,
    isNonWorkday: isNonWorkday,
    hasHolidayYear: hasHolidayYear,
    addWorkingDays: addWorkingDays,
    computeDeadline: computeDeadline,
    matchRules: matchRules,
    durationText: durationText,
    validateRules: validateRules
  };
});
