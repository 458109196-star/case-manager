// 存储位置相关操作（纯 Node，不依赖 Electron，便于单独测试）
// 负责：检查数据目录/目标目录、迁移数据（data.json + backups）、归档旧目录、清理过期备份
const fs = require('fs');
const path = require('path');

const DEFAULT_BACKUP_KEEP = 30;
const BACKUP_RE = /^backup-\d{4}-\d{2}-\d{2}\.json$/;

function fmtStamp(d){
  const x = d instanceof Date ? d : new Date();
  const p = n => String(n).padStart(2, '0');
  return x.getFullYear() + p(x.getMonth() + 1) + p(x.getDate()) + '-' + p(x.getHours()) + p(x.getMinutes()) + p(x.getSeconds());
}

function normPath(p){
  let s = path.resolve(String(p || ''));
  if(s.length > 3) s = s.replace(/[\\/]+$/, '');
  return s;
}

function samePath(a, b){
  const x = normPath(a), y = normPath(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isInside(child, parent){
  let c = normPath(child), p = normPath(parent);
  if(process.platform === 'win32'){ c = c.toLowerCase(); p = p.toLowerCase(); }
  const withSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(withSep);
}

function isDriveRoot(p){
  const n = normPath(p);
  return n === path.parse(n).root;
}

function readJsonSafe(file){
  try{
    const txt = fs.readFileSync(file, 'utf8');
    return { ok: true, obj: JSON.parse(txt), text: txt };
  }catch(e){
    return { ok: false, error: e.message };
  }
}

// 检查一个数据目录的现状（data.json 与 backups）
function inspectDataDir(dir){
  const out = { dir: dir || '', dbExists: false, dbSize: 0, dbMtime: null, dbCases: null, dbSavedAt: '', dbAppVersion: '', backupCount: 0, backupLatest: '' };
  if(!dir) return out;
  const db = path.join(dir, 'data.json');
  try{
    const st = fs.statSync(db);
    if(st.isFile()){
      out.dbExists = true;
      out.dbSize = st.size;
      out.dbMtime = st.mtime;
      const r = readJsonSafe(db);
      if(r.ok && r.obj && typeof r.obj === 'object'){
        out.dbCases = Array.isArray(r.obj.cases) ? r.obj.cases.length : 0;
        out.dbSavedAt = r.obj.savedAt || '';
        out.dbAppVersion = r.obj.appVersion || '';
      }
    }
  }catch(e){}
  try{
    const bdir = path.join(dir, 'backups');
    const names = fs.readdirSync(bdir).filter(f => BACKUP_RE.test(f)).sort();
    out.backupCount = names.length;
    out.backupLatest = names.length ? names[names.length - 1] : '';
  }catch(e){}
  return out;
}

// 检查“想把数据放到这里”的目标目录（不改动任何文件）
function inspectTargetDir(targetDir, currentDir, defaultDir){
  const base = { dir: '', same: false, isDefault: false, insideCurrent: false, isRoot: false, hasData: false, invalid: false,
    cases: null, savedAt: '', appVersion: '', dbSize: 0, backupCount: 0, error: '' };
  if(!targetDir || typeof targetDir !== 'string'){ base.error = '没有选择文件夹'; return base; }
  const dir = normPath(targetDir);
  base.dir = dir;
  base.same = samePath(dir, currentDir);
  base.isDefault = defaultDir ? samePath(dir, defaultDir) : false;
  base.insideCurrent = isInside(dir, currentDir);
  base.isRoot = isDriveRoot(dir);
  if(base.same || base.insideCurrent || base.isRoot) return base;
  const db = path.join(dir, 'data.json');
  let st = null;
  try{ st = fs.statSync(db); }catch(e){}
  if(st && st.isFile()){
    base.hasData = true;
    base.dbSize = st.size;
    const r = readJsonSafe(db);
    if(r.ok && r.obj && typeof r.obj === 'object' && Array.isArray(r.obj.cases)){
      base.cases = r.obj.cases.length;
      base.savedAt = r.obj.savedAt || '';
      base.appVersion = r.obj.appVersion || '';
      base.invalid = false;
    } else {
      base.invalid = true;
    }
  }
  try{
    const bdir = path.join(dir, 'backups');
    base.backupCount = fs.readdirSync(bdir).filter(f => BACKUP_RE.test(f)).length;
  }catch(e){}
  return base;
}

const SNAP_RE = /^snapshot-.*\.json$/;
function copyBackups(srcDir, dstDir){
  let n = 0;
  const sb = path.join(srcDir, 'backups'), db = path.join(dstDir, 'backups');
  let names = [];
  try{ names = fs.readdirSync(sb).filter(f => BACKUP_RE.test(f) || SNAP_RE.test(f)); }catch(e){ return 0; }
  if(!names.length) return 0;
  fs.mkdirSync(db, { recursive: true });
  for(const f of names){
    fs.copyFileSync(path.join(sb, f), path.join(db, f));
    n++;
  }
  return n;
}

// 旧数据目录改名留存（避免以后切回旧位置时读到过期数据）
function archiveOldDir(oldDir, stamp){
  if(!fs.existsSync(path.join(oldDir, 'data.json'))) return { archived: '', cleared: false, error: '' };
  let dest = oldDir + '-迁移前-' + stamp;
  let i = 2;
  while(fs.existsSync(dest)){ dest = oldDir + '-迁移前-' + stamp + '-' + i; i++; }
  try{
    fs.renameSync(oldDir, dest);
    return { archived: dest, cleared: false, error: '' };
  }catch(e){
    // 改名失败（例如文件被占用）：退而清理旧 data.json，防止切回旧位置时读到旧数据
    try{
      fs.unlinkSync(path.join(oldDir, 'data.json'));
      return { archived: '', cleared: true, error: e.message || String(e) };
    }catch(e2){
      return { archived: '', cleared: false, error: e.message || String(e) };
    }
  }
}

// 执行存储位置切换
// opts: { currentDir, defaultDir, targetDir, mode: 'move' | 'useExisting' | 'overwrite', now }
//  - move：目标无数据，把当前 data.json + backups 复制过去并校验，旧目录改名留存
//  - overwrite：目标已有 data.json，先备份目标 data.json（data.覆盖前备份-时间.json），再用当前数据覆盖
//  - useExisting：直接改用目标位置已有数据（当前位置文件不动）
function applyDataDirChange(opts){
  opts = opts || {};
  const currentDir = normPath(opts.currentDir);
  const defaultDir = opts.defaultDir ? normPath(opts.defaultDir) : '';
  const targetDir = normPath(opts.targetDir);
  const mode = opts.mode || 'move';
  if(['move', 'useExisting', 'overwrite'].indexOf(mode) < 0) throw new Error('不支持的切换方式');
  if(samePath(targetDir, currentDir)) throw new Error('新位置和当前位置相同，无需更改');
  if(isInside(targetDir, currentDir)) throw new Error('不能选择当前数据文件夹里面的子文件夹，请换一个位置');
  if(isDriveRoot(targetDir)) throw new Error('请不要直接选择磁盘根目录，建议新建一个专用文件夹（例如 D:\\案件管理台数据）');

  try{ fs.mkdirSync(targetDir, { recursive: true }); }
  catch(e){ throw new Error('无法创建或访问该文件夹：' + (e.message || e)); }
  const probe = path.join(targetDir, '.case-manager-write-test-' + process.pid + '-' + Date.now());
  try{
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
  }catch(e){
    try{ fs.unlinkSync(probe); }catch(e2){}
    throw new Error('该文件夹无法写入（可能没有权限或磁盘只读），请换一个位置');
  }

  const stamp = fmtStamp(opts.now || new Date());
  const targetDb = path.join(targetDir, 'data.json');
  const curDb = path.join(currentDir, 'data.json');
  const curInfo = inspectDataDir(currentDir);
  const tgt = inspectTargetDir(targetDir, currentDir, defaultDir);

  const result = {
    ok: true, action: mode, dataDir: targetDir,
    isDefault: defaultDir ? samePath(targetDir, defaultDir) : false,
    copiedDb: false, copiedBackups: 0, targetBackupOfOld: '',
    archivedOld: '', oldCleared: false, archiveError: '',
    currentHadData: curInfo.dbExists
  };

  if(mode === 'useExisting'){
    if(!tgt.hasData) throw new Error('该文件夹里没有找到 data.json，无法使用该位置已有数据');
    if(tgt.invalid) throw new Error('该文件夹里的 data.json 不是有效的案件管理台数据，无法使用');
    return result;
  }
  if(mode === 'move' && tgt.hasData){
    throw new Error('目标文件夹里已经有 data.json，请重新选择位置');
  }
  if(mode === 'overwrite' && tgt.hasData){
    const bak = path.join(targetDir, 'data.覆盖前备份-' + stamp + '.json');
    fs.copyFileSync(targetDb, bak);
    result.targetBackupOfOld = bak;
  }
  if(curInfo.dbExists){
    fs.copyFileSync(curDb, targetDb);
    const stSrc = fs.statSync(curDb), stDst = fs.statSync(targetDb);
    const chk = readJsonSafe(targetDb);
    if(stSrc.size !== stDst.size || !chk.ok) throw new Error('复制数据文件后校验失败，已中止（原数据未改动）');
    result.copiedDb = true;
  }
  result.copiedBackups = copyBackups(currentDir, targetDir);
  if(curInfo.dbExists){
    const arch = archiveOldDir(currentDir, stamp);
    result.archivedOld = arch.archived || '';
    result.oldCleared = !!arch.cleared;
    result.archiveError = arch.error || '';
  }
  return result;
}

// 只保留最近 keep 份每日备份（backup-YYYY-MM-DD.json），返回删除份数
function pruneBackups(backupDir, keep){
  const k = Math.max(1, Math.min(365, parseInt(keep, 10) || DEFAULT_BACKUP_KEEP));
  let removed = 0;
  try{
    const files = fs.readdirSync(backupDir).filter(f => BACKUP_RE.test(f)).sort();
    while(files.length > k){
      const f = files.shift();
      try{ fs.unlinkSync(path.join(backupDir, f)); removed++; }catch(e){}
    }
  }catch(e){}
  return removed;
}

module.exports = {
  DEFAULT_BACKUP_KEEP, BACKUP_RE, SNAP_RE,
  fmtStamp, normPath, samePath, isInside, isDriveRoot,
  inspectDataDir, inspectTargetDir,
  applyDataDirChange, archiveOldDir, copyBackups, pruneBackups
};
