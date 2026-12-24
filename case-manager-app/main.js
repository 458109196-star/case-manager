const { app, BrowserWindow, ipcMain, dialog, Menu, shell, Tray, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { parseImportFile } = require('./import_parse');
const storageOps = require('./storage_ops');

// ===== 版本隔离：新版「案件管理器」使用独立 userData，避免与旧版共用数据/设置/单实例锁 =====
// 旧版 v0.4 用 %APPDATA%\案件管理台；旧版 v0.8.x 用 %APPDATA%\案件管理台-v0.8；
// 新版（v1.0.1 起）固定用 %APPDATA%\案件管理器，与两者都分开：settings.json、默认数据目录、单实例锁、Chromium 缓存互不干扰，可同时运行。
// 测试入口 _测试/electron_harness.js 会设 CM_KEEP_USERDATA=1 并自行把 userData 指到临时目录。
const ISOLATED_USER_DATA = path.join(app.getPath('appData'), '案件管理器');
if(!process.env.CM_KEEP_USERDATA) app.setPath('userData', ISOLATED_USER_DATA);

let win = null;
let tray = null;
let writeChain = Promise.resolve();
let forceClose = false; // 已确认退出（最小化/退出弹窗选择、立即退出、系统关机）
let quitFallbackTimer = null;
const badgeState = { count: 0, total: 0 }; // 未读待办提醒（托盘提示 + 任务栏角标）
// 托盘图标与角标图标（内嵌 32x32 PNG，离线可用）
const TRAY_ICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAaklEQVR42mNgwALUHL3+0wIz4AO0spQox9DbcgxHjGwHDJTlcEcMWwcsMtKCY7o7ANlyQo4YGg44uSKLJDzgITDgaWD4ZUNS0wAyHrkF0WgaGE0DIy8NjEbBqAOGZMt4tGMyeDqnA9k9BwDWA76KPF/46wAAAABJRU5ErkJggg==';
const DOT_ICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAeUlEQVR42u2XMQ4AIAgDfY+jT/aj6sygqEA70MTVnoRIKSX1qbEUaqYVzNgcRF7YWz0eM4hb4x1IuPkXhJX5E4S1+TWEh7mECH+9ugqe5qoqJAAUwLsBVY2YPZAA8J8QPgsopiE8D1AkIopMSJGKKfYCis2IZjf00ARDQyJ8hwQuiAAAAABJRU5ErkJggg==';

// ===== 本机级设置（固定保存在 userData/settings.json，不随数据目录迁移） =====
// dataDir：自定义数据目录（空字符串 = 默认 userData/data）；backupKeepDays：每日自动备份最多保留份数
// closeAction：点右上角 × 时的行为 ask=每次询问 / minimize=最小化到任务栏 / quit=直接退出
const CLOSE_ACTIONS = ['ask', 'minimize', 'tray', 'quit'];
const cfg = { dataDir: '', backupKeepDays: storageOps.DEFAULT_BACKUP_KEEP, closeAction: 'ask', autoStart: false, tray: true, backupMirrorDir: '' };
// 测试模式（临时 userData / 远程调试端口）默认不做关闭拦截，避免 window.close() 被弹窗卡住；
// 专门验证关闭行为时可用 CM_FORCE_CLOSE_GUARD=1 强制启用。
const CLOSE_GUARD_BYPASS = (!!process.env.CM_KEEP_USERDATA || process.argv.some(a => /^--remote-debugging-port(=|$)/.test(String(a)))) && !process.env.CM_FORCE_CLOSE_GUARD;

function settingsFile(){ return path.join(app.getPath('userData'), 'settings.json'); }
function defaultDataDir(){ return path.join(app.getPath('userData'), 'data'); }
function dataDir(){ return cfg.dataDir || defaultDataDir(); }
function dbFile(){ return path.join(dataDir(), 'data.json'); }
function backupDir(){ return path.join(dataDir(), 'backups'); }
function ensureDir(p){ fs.mkdirSync(p, { recursive: true }); }

function clampKeep(v){
  const n = parseInt(v, 10);
  if(!isFinite(n)) return storageOps.DEFAULT_BACKUP_KEEP;
  return Math.max(1, Math.min(365, n));
}
function loadCfg(){
  try{
    const o = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if(o && typeof o === 'object'){
      if(typeof o.dataDir === 'string' && o.dataDir.trim()) cfg.dataDir = storageOps.normPath(o.dataDir.trim());
      if(o.backupKeepDays != null) cfg.backupKeepDays = clampKeep(o.backupKeepDays);
      if(CLOSE_ACTIONS.indexOf(o.closeAction) > -1) cfg.closeAction = o.closeAction;
      if(typeof o.autoStart === 'boolean') cfg.autoStart = o.autoStart;
      if(typeof o.tray === 'boolean') cfg.tray = o.tray;
      if(typeof o.backupMirrorDir === 'string' && o.backupMirrorDir.trim()) cfg.backupMirrorDir = storageOps.normPath(o.backupMirrorDir.trim());
    }
  }catch(e){}
  if(cfg.dataDir && storageOps.samePath(cfg.dataDir, defaultDataDir())) cfg.dataDir = '';
}
function saveCfg(){
  try{
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    const tmp = settingsFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, settingsFile());
    return true;
  }catch(e){
    console.error('保存设置失败:', e);
    return false;
  }
}
loadCfg();

function appInfoPayload(){
  const dd = dataDir();
  const ins = storageOps.inspectDataDir(dd);
  return {
    dataDir: dd,
    defaultDir: defaultDataDir(),
    isCustom: !!cfg.dataDir,
    backupKeepDays: cfg.backupKeepDays,
    closeAction: cfg.closeAction,
    autoStart: !!cfg.autoStart,
    tray: cfg.tray !== false,
    backupMirrorDir: cfg.backupMirrorDir || '',
    dbExists: ins.dbExists,
    dbSize: ins.dbSize,
    dbMtime: ins.dbMtime ? ins.dbMtime.toISOString() : '',
    dbCases: ins.dbCases,
    backupCount: ins.backupCount,
    backupLatest: ins.backupLatest,
    configFile: settingsFile(),
    appVersion: app.getVersion()
  };
}

function loadData(){
  try{
    return fs.readFileSync(dbFile(), 'utf8');
  }catch(e){
    return null;
  }
}

// 原生文件选择框关闭后主动把键盘焦点还给主窗口：个别 Windows 环境下系统对话框关闭后
// 窗口看似在前台，但页面拿不到输入焦点（输入框打不了字），这里统一兜底恢复一次。
function refocusWin(){
  if(!win || win.isDestroyed()) return;
  try{
    if(win.isMinimized()) win.restore();
    win.focus();
    if(win.webContents && !win.webContents.isDestroyed()) win.webContents.focus();
  }catch(e){}
}

// ===== v1.0.0 托盘常驻 / 开机自启 / 未读角标 =====
function showWin(){
  if(!win || win.isDestroyed()) return;
  try{
    if(win.isMinimized()) win.restore();
    if(!win.isVisible()) win.show();
    win.focus();
    if(win.webContents && !win.webContents.isDestroyed()) win.webContents.focus();
  }catch(e){}
}
function trayTooltip(){
  return '案件管理台' + (badgeState.count > 0 ? ' · 待办提醒 ' + badgeState.count + ' 条' : '');
}
function buildTrayMenu(){
  const closeTray = cfg.closeAction === 'tray';
  return Menu.buildFromTemplate([
    { label: '打开案件管理台', click: () => showWin() },
    { label: '今日提醒：' + (badgeState.count > 0 ? badgeState.count + ' 条未读' : '暂无'), enabled: false },
    { type: 'separator' },
    { label: '开机自启（登录 Windows 后自动启动）', type: 'checkbox', checked: !!cfg.autoStart, click: (mi) => {
      cfg.autoStart = !!mi.checked; saveCfg(); applyLoginItem(); refreshTray();
      if(win && !win.isDestroyed()) win.webContents.send('app:settings-changed', appInfoPayload());
    } },
    { label: '点关闭按钮时隐藏到托盘', type: 'checkbox', checked: closeTray, click: (mi) => {
      cfg.closeAction = mi.checked ? 'tray' : 'ask'; saveCfg(); refreshTray();
      if(win && !win.isDestroyed()) win.webContents.send('app:settings-changed', appInfoPayload());
    } },
    { type: 'separator' },
    { label: '退出案件管理台', click: () => requestQuitFromTray() }
  ]);
}
function createTray(){
  if(tray || cfg.tray === false) return;
  try{
    tray = new Tray(nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_B64, 'base64')));
    tray.setToolTip(trayTooltip());
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => showWin());
    tray.on('double-click', () => showWin());
  }catch(e){ console.error('创建托盘失败:', e); tray = null; }
}
function destroyTray(){
  if(!tray) return;
  try{ tray.destroy(); }catch(e){}
  tray = null;
}
function refreshTray(){
  if(!tray) return;
  try{
    tray.setToolTip(trayTooltip());
    tray.setContextMenu(buildTrayMenu());
  }catch(e){}
}
// 托盘退出：先通知页面把未落盘的修改保存好（与点 × 选“直接退出”一致），超时则强制退出
function requestQuitFromTray(){
  if(win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()){
    try{
      win.webContents.send('app:quit-request');
      setTimeout(() => { try{ forceClose = true; app.quit(); }catch(e){} }, 1500);
      return;
    }catch(e){}
  }
  forceClose = true;
  try{ app.quit(); }catch(e){}
}
function applyLoginItem(){
  if(process.env.CM_KEEP_USERDATA) return; // 测试 / 临时 userData 模式不写系统启动项
  try{
    app.setLoginItemSettings({ openAtLogin: !!cfg.autoStart, path: process.execPath, args: [] });
  }catch(e){ console.error('设置开机自启失败:', e); }
}

function pruneBackups(){
  return storageOps.pruneBackups(backupDir(), cfg.backupKeepDays);
}

let lastMirrorAt = 0;
function mirrorBackup(ds, force){
  if(!cfg.backupMirrorDir) return;
  const now = Date.now();
  if(!force && now - lastMirrorAt < 10 * 60 * 1000) return;
  try{
    ensureDir(cfg.backupMirrorDir);
    fs.copyFileSync(dbFile(), path.join(cfg.backupMirrorDir, '案件管理台_备份_' + ds + '.json'));
    lastMirrorAt = now;
  }catch(e){ console.error('镜像备份失败:', e); }
}
function sleepSync(ms){
  try{
    if(typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object'){
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return;
    }
  }catch(e){}
  const end = Date.now() + ms;
  while(Date.now() < end){}
}
function renameWithRetry(src, dest){
  const delays = [40, 80, 160];
  let lastErr = null;
  for(let i = 0; i <= delays.length; i++){
    try{
      fs.renameSync(src, dest);
      return;
    }catch(err){
      lastErr = err;
      const code = err && err.code;
      if((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length){
        sleepSync(delays[i]);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
function writeDb(json){
  ensureDir(dataDir());
  ensureDir(backupDir());
  // 写入前校验 JSON 合法，避免坏数据覆盖
  JSON.parse(json);
  const tmp = dbFile() + '.tmp';
  fs.writeFileSync(tmp, json, 'utf8');
  renameWithRetry(tmp, dbFile());
  // 每天首次保存时留一份当日备份
  const day = new Date();
  const ds = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
  const bf = path.join(backupDir(), 'backup-' + ds + '.json');
  const createdDaily = !fs.existsSync(bf);
  if(createdDaily) fs.copyFileSync(dbFile(), bf);
  // 备份镜像目录（可选）：每日首份备份必复制，之后约每 10 分钟同步一次，避免网盘频繁上传
  mirrorBackup(ds, createdDaily);
  pruneBackups();
}

function saveData(json){
  const task = writeChain.then(() => writeDb(json));
  writeChain = task.catch(err => { console.error('保存失败:', err); });
  return task.then(() => ({ ok: true }), err => ({ ok: false, error: (err && err.message) || String(err) }));
}

function createWindow(){
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1420,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: '案件管理台',
    backgroundColor: '#f6f7f9',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#475569', height: 52 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.once('ready-to-show', () => win.show());
  // 点右上角 ×：按本机设置询问 / 最小化 / 直接退出
  win.on('close', (e) => {
    if(forceClose || CLOSE_GUARD_BYPASS) return;
    if(!win || win.isDestroyed()) return;
    const wc = win.webContents;
    // 页面已崩溃/销毁时不再拦截，保证还能关闭窗口
    if(!wc || wc.isDestroyed() || (typeof wc.isCrashed === 'function' && wc.isCrashed())) return;
    e.preventDefault();
    if(cfg.closeAction === 'minimize'){ win.minimize(); return; }
    // 隐藏到系统托盘（后台常驻）；若托盘被关闭则退回最小化
    if(cfg.closeAction === 'tray'){
      if(cfg.tray !== false && tray){ win.hide(); } else { win.minimize(); }
      return;
    }
    // 直接退出也先让页面把待保存修改落盘，再真正关闭（2秒兜底防止渲染进程卡死）
    if(cfg.closeAction === 'quit'){
      if(quitFallbackTimer) clearTimeout(quitFallbackTimer);
      quitFallbackTimer = setTimeout(() => {
        quitFallbackTimer = null;
        if(!win || win.isDestroyed()) return;
        forceClose = true;
        try{ win.close(); }catch(err){}
      }, 2000);
      wc.send('app:close-request', { action: 'quit' });
      return;
    }
    wc.send('app:close-request', { action: 'ask' });
  });
  // 系统关机 / 注销时直接放行，不拦截
  win.on('session-end', () => { forceClose = true; });
  // 安全加固：禁止页面被导航到其它地址、禁止打开新窗口
  try{
    win.webContents.on('will-navigate', (e, url) => {
      try{ if(url !== win.webContents.getURL()) e.preventDefault(); }catch(err){ e.preventDefault(); }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }catch(e){}
  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  win.on('closed', () => { win = null; });
}
app.on('before-quit', () => { forceClose = true; });
app.on('will-quit', () => { destroyTray(); });

ipcMain.on('db:load', (event) => { event.returnValue = loadData(); });
ipcMain.on('data:dir', (event) => { event.returnValue = dataDir(); });
ipcMain.on('ui:titlebar-theme', (event, isDark) => {
  if(!win || win.isDestroyed()) return;
  const dark = !!isDark;
  try{
    win.setBackgroundColor(dark ? '#0f131b' : '#f6f7f9');
    if(typeof win.setTitleBarOverlay === 'function'){
      win.setTitleBarOverlay({ color: '#00000000', symbolColor: dark ? '#cbd5e1' : '#475569', height: 52 });
    }
  }catch(e){}
});
ipcMain.handle('db:save', async (event, json) => {
  if(typeof json !== 'string') return { ok: false, error: 'bad payload' };
  return saveData(json);
});
ipcMain.handle('import:pick', async () => {
  if(!win) return { error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择要导入的文件（表格或 Word）',
    properties: ['openFile'],
    filters: [
      { name: '表格与 Word 文档', extensions: ['xls', 'xlsx', 'csv', 'docx'] },
      { name: '表格', extensions: ['xls', 'xlsx', 'csv'] },
      { name: 'Word 文档', extensions: ['docx'] }
    ]
  });
  refocusWin();
  if(r.canceled || !r.filePaths || !r.filePaths[0]) return null;
  try{
    return await parseImportFile(r.filePaths[0]);
  }catch(err){
    return { error: err.message || String(err) };
  }
});

// ===== 系统设置：存储位置 / 本机设置 =====
ipcMain.handle('settings:get', async () => appInfoPayload());
ipcMain.handle('settings:pick-dir', async () => {
  if(!win) return { error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择新的数据存储文件夹',
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  refocusWin();
  if(r.canceled || !r.filePaths || !r.filePaths[0]) return null;
  return storageOps.inspectTargetDir(r.filePaths[0], dataDir(), defaultDataDir());
});
ipcMain.handle('settings:inspect-dir', async (event, dir) => {
  if(typeof dir !== 'string' || !dir.trim()) return { error: '没有指定文件夹' };
  return storageOps.inspectTargetDir(dir, dataDir(), defaultDataDir());
});
ipcMain.handle('settings:set-dir', async (event, payload) => {
  try{
    await writeChain;
    const dir = payload && payload.dir;
    const mode = (payload && payload.mode) || 'move';
    if(typeof dir !== 'string' || !dir.trim()) return { ok: false, error: '没有指定新位置' };
    const prevDir = dataDir();
    const res = storageOps.applyDataDirChange({ currentDir: prevDir, defaultDir: defaultDataDir(), targetDir: dir, mode });
    cfg.dataDir = res.isDefault ? '' : res.dataDir;
    if(!saveCfg()){
      // 数据已在新位置：内存里保持新位置继续可用，但提示设置文件未能保存
      return Object.assign({}, res, { ok: false, error: '数据已迁移到新位置，但设置文件写入失败；重启后请到「系统设置」重新选择该位置', settings: appInfoPayload() });
    }
    return Object.assign({ ok: true, previousDir: prevDir }, res, { settings: appInfoPayload() });
  }catch(e){
    return { ok: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.handle('settings:save-app', async (event, patch) => {
  try{
    if(patch && patch.backupKeepDays != null){
      cfg.backupKeepDays = clampKeep(patch.backupKeepDays);
      saveCfg();
      pruneBackups();
    }
    if(patch && CLOSE_ACTIONS.indexOf(patch.closeAction) > -1){
      cfg.closeAction = patch.closeAction;
      saveCfg();
      refreshTray();
    }
    if(patch && typeof patch.autoStart === 'boolean'){
      cfg.autoStart = patch.autoStart;
      saveCfg();
      applyLoginItem();
      refreshTray();
    }
    if(patch && typeof patch.tray === 'boolean'){
      cfg.tray = patch.tray;
      if(!cfg.tray && cfg.closeAction === 'tray') cfg.closeAction = 'ask';
      saveCfg();
      if(cfg.tray) createTray(); else destroyTray();
      refreshTray();
    }
    if(patch && typeof patch.backupMirrorDir === 'string'){
      cfg.backupMirrorDir = patch.backupMirrorDir.trim() ? storageOps.normPath(patch.backupMirrorDir.trim()) : '';
      saveCfg();
    }
    return { ok: true, settings: appInfoPayload() };
  }catch(e){
    return { ok: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.handle('settings:pick-mirror', async () => {
  if(!win) return { error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择备份镜像文件夹（例如 OneDrive / 网盘同步目录）',
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  refocusWin();
  if(r.canceled || !r.filePaths || !r.filePaths[0]) return null;
  return { dir: storageOps.normPath(r.filePaths[0]) };
});
ipcMain.handle('shell:open-external', async (event, url) => {
  try{
    const u = String(url || '');
    if(!/^(tel:|mailto:)/i.test(u)) return { ok: false, error: '只支持 tel: / mailto: 链接' };
    await shell.openExternal(u);
    return { ok: true };
  }catch(e){ return { ok: false, error: e.message || String(e) }; }
});

// ===== v1.1.0 案件文件夹：本地案件夹为原件，应用只做浏览 / 打开 / 图片预览，不移动文件 =====
ipcMain.handle('folder:pick', async () => {
  if(!win) return { error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择本案的案件文件夹',
    buttonLabel: '绑定此文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  refocusWin();
  if(r.canceled || !r.filePaths || !r.filePaths[0]) return null;
  return { dir: r.filePaths[0] };
});
ipcMain.handle('folder:list', async (event, dir) => {
  try{
    const d = typeof dir === 'string' ? dir.trim() : '';
    if(!d) return { ok: false, error: '未指定文件夹' };
    if(!fs.existsSync(d)) return { ok: false, error: '文件夹不存在（可能被移动，或所在磁盘未连接）', dir: d };
    if(!fs.statSync(d).isDirectory()) return { ok: false, error: '这不是一个文件夹', dir: d };
    const names = fs.readdirSync(d).filter(n => !n.startsWith('.') && n !== 'desktop.ini' && n !== 'Thumbs.db');
    const items = [];
    for(const name of names){
      try{
        const full = path.join(d, name);
        const s = fs.statSync(full);
        items.push({ name: name, path: full, isDir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, mtime: s.mtime.toISOString() });
      }catch(e){}
    }
    items.sort((a, b) => (a.isDir === b.isDir) ? a.name.localeCompare(b.name, 'zh-Hans-CN') : (a.isDir ? -1 : 1));
    return { ok: true, dir: d, items: items.slice(0, 300), total: items.length };
  }catch(e){ return { ok: false, error: (e && e.message) || String(e) }; }
});
ipcMain.handle('folder:open', async (event, target) => {
  try{
    const p = typeof target === 'string' ? target.trim() : '';
    if(!p) return { ok: false, error: '未指定路径' };
    if(!fs.existsSync(p)) return { ok: false, error: '文件不存在（可能已被移动或删除）' };
    const err = await shell.openPath(p);
    return err ? { ok: false, error: err } : { ok: true };
  }catch(e){ return { ok: false, error: (e && e.message) || String(e) }; }
});
ipcMain.handle('folder:reveal', async (event, target) => {
  try{
    const p = typeof target === 'string' ? target.trim() : '';
    if(!p || !fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    shell.showItemInFolder(p);
    return { ok: true };
  }catch(e){ return { ok: false, error: (e && e.message) || String(e) }; }
});
ipcMain.handle('folder:read-image', async (event, target) => {
  try{
    const p = typeof target === 'string' ? target.trim() : '';
    if(!p) return { ok: false, error: '未指定文件' };
    const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
    const ext = path.extname(p).toLowerCase();
    if(!MIME[ext]) return { ok: false, error: '仅支持图片预览（PDF / Word 请点“打开”，用系统程序查看）' };
    if(!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    if(fs.statSync(p).size > 12 * 1024 * 1024) return { ok: false, error: '图片超过 12MB，请用系统程序打开' };
    return { ok: true, name: path.basename(p), dataUrl: 'data:' + MIME[ext] + ';base64,' + fs.readFileSync(p).toString('base64') };
  }catch(e){ return { ok: false, error: (e && e.message) || String(e) }; }
});
// ===== v1.0.0 未读角标 / 系统通知 / 快照 / 历史备份 =====
ipcMain.on('app:badge', (event, payload) => {
  badgeState.count = Math.max(0, parseInt(payload && payload.count, 10) || 0);
  badgeState.total = Math.max(0, parseInt(payload && payload.total, 10) || 0);
  refreshTray();
  if(win && !win.isDestroyed()){
    try{
      if(badgeState.count > 0){
        win.setOverlayIcon(nativeImage.createFromBuffer(Buffer.from(DOT_ICON_B64, 'base64')), '有 ' + badgeState.count + ' 条待办提醒');
      } else {
        win.setOverlayIcon(null, '');
      }
    }catch(e){}
  }
});
ipcMain.handle('app:notify', async (event, payload) => {
  try{
    if(process.env.CM_KEEP_USERDATA) return { ok: true, skipped: true }; // 测试模式不弹系统通知
    if(!Notification.isSupported()) return { ok: false, error: '系统不支持通知' };
    const n = new Notification({ title: String((payload && payload.title) || '案件管理台'), body: String((payload && payload.body) || '') });
    n.on('click', () => showWin());
    n.show();
    return { ok: true };
  }catch(e){ return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('data:snapshot', async (event, label) => {
  try{
    if(!fs.existsSync(dbFile())) return { ok: true, skipped: true };
    ensureDir(backupDir());
    const d = new Date();
    const p2 = n => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const safe = String(label || 'snapshot').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 24) || 'snapshot';
    const file = path.join(backupDir(), 'snapshot-' + stamp + '-' + safe + '.json');
    fs.copyFileSync(dbFile(), file);
    pruneSnapshots();
    return { ok: true, file: path.basename(file) };
  }catch(e){ return { ok: false, error: e.message || String(e) }; }
});
const SNAP_KEEP = 20;
function pruneSnapshots(){
  try{
    const dir = backupDir();
    if(!fs.existsSync(dir)) return 0;
    const files = fs.readdirSync(dir).filter(f => /^snapshot-.*\.json$/.test(f));
    if(files.length <= SNAP_KEEP) return 0;
    const withTime = files.map(f => {
      let t = 0;
      try{ t = fs.statSync(path.join(dir, f)).mtimeMs; }catch(e){}
      return { f, t };
    }).sort((a, b) => a.t - b.t || a.f.localeCompare(b.f));
    let removed = 0;
    while(withTime.length > SNAP_KEEP){
      const it = withTime.shift();
      try{ fs.unlinkSync(path.join(dir, it.f)); removed++; }catch(e){}
    }
    return removed;
  }catch(e){ return 0; }
}
ipcMain.handle('backups:list', async () => {
  try{
    const dir = backupDir();
    if(!fs.existsSync(dir)) return { ok: true, items: [] };
    const files = fs.readdirSync(dir).filter(f => /^(backup-|snapshot-).*\.json$/.test(f));
    const items = files.map(f => {
      const full = path.join(dir, f);
      let st = null; try{ st = fs.statSync(full); }catch(e){}
      let cases = null;
      try{ const o = JSON.parse(fs.readFileSync(full, 'utf8')); cases = Array.isArray(o.cases) ? o.cases.length : null; }catch(e){}
      return { name: f, kind: f.indexOf('snapshot-') === 0 ? 'snapshot' : 'daily', size: st ? st.size : 0, mtime: st ? st.mtime.toISOString() : '', cases: cases };
    }).sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)) || String(b.name).localeCompare(String(a.name)));
    return { ok: true, items: items.slice(0, 80) };
  }catch(e){ return { ok: false, error: e.message || String(e), items: [] }; }
});
ipcMain.handle('backups:read', async (event, name) => {
  try{
    const base = path.basename(String(name || ''));
    if(!/^(backup-|snapshot-).*\.json$/.test(base)) return { ok: false, error: '无效的备份文件名' };
    const full = path.join(backupDir(), base);
    if(!fs.existsSync(full)) return { ok: false, error: '备份文件不存在' };
    return { ok: true, name: base, json: fs.readFileSync(full, 'utf8') };
  }catch(e){ return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('settings:open-dir', async () => {
  try{
    ensureDir(dataDir());
    const err = await shell.openPath(dataDir());
    return { ok: !err, error: err || '' };
  }catch(e){
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

// ===== 关闭按钮弹窗的响应：最小化 / 直接退出（可选记住） =====
ipcMain.handle('app:close-response', async (event, payload) => {
  try{
    if(quitFallbackTimer){ clearTimeout(quitFallbackTimer); quitFallbackTimer = null; }
    const action = payload && payload.action;
    const remember = !!(payload && payload.remember);
    if(action === 'cancel') return { ok: true, closeAction: cfg.closeAction };
    if(action !== 'minimize' && action !== 'tray' && action !== 'quit') return { ok: false, error: '无效的关闭方式' };
    if(remember && cfg.closeAction !== action){
      cfg.closeAction = action;
      saveCfg();
      refreshTray();
      if(win && !win.isDestroyed()) win.webContents.send('app:settings-changed', appInfoPayload());
    }
    if(!win || win.isDestroyed()) return { ok: true, closeAction: cfg.closeAction };
    if(action === 'minimize'){ win.minimize(); return { ok: true, closeAction: cfg.closeAction }; }
    if(action === 'tray'){
      if(cfg.tray !== false && tray){ win.hide(); } else { win.minimize(); }
      return { ok: true, closeAction: cfg.closeAction };
    }
    await writeChain;
    forceClose = true;
    // 延后关闭，让本次 IPC 正常返回后再销毁窗口
    setImmediate(() => { if(win && !win.isDestroyed()) win.close(); });
    return { ok: true, closeAction: cfg.closeAction };
  }catch(e){
    return { ok: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.handle('app:quit', async () => {
  if(quitFallbackTimer){ clearTimeout(quitFallbackTimer); quitFallbackTimer = null; }
  await writeChain;
  forceClose = true;
  setImmediate(() => { try{ app.quit(); }catch(e){ if(win) win.close(); } });
  return { ok: true };
});

const gotLock = app.requestSingleInstanceLock();
if(!gotLock){
  app.quit();
}else{
  app.on('second-instance', () => {
    showWin();
  });
  app.whenReady().then(() => { pruneSnapshots(); createWindow(); createTray(); applyLoginItem(); });
  app.on('window-all-closed', () => { if(process.platform !== 'darwin') app.quit(); });
}
