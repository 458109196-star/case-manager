// 重新打包脚本：改完 case-manager-app/app/index.html（或 rules/*.json、main.js、preload.js）后，运行本文件即可更新发布包
// 用法：在本文件所在目录执行  node 重新打包.mjs
// 说明：使用本地 node_modules 里的 @electron/packager 与「构建缓存」里的离线 Electron 包（v45.8.2），不需要联网。
// 会先自动运行「同步规则.mjs」把 rules/*.json 同步进 app/rules-data.js，再用新构建整体替换 release/案件管理台-win32-x64。
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncRules } from './同步规则.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(root, 'case-manager-app');
const zipDir = path.join(root, '构建缓存');
const out = path.join(appDir, 'release_next');
const finalDir = path.join(appDir, 'release', '案件管理台-win32-x64');
const ELECTRON_ZIP = 'electron-v45.8.2-win32-x64.zip';

// 先把 rules/*.json 同步进 app/rules-data.js，避免改了规则表忘记同步
try{
  const r = syncRules();
  console.log('规则已同步：' + r.rules + ' 条，节假日 ' + r.years.join(' / '));
}catch(e){
  console.error('规则同步失败：' + (e && e.message || e));
  process.exit(1);
}

if (!fs.existsSync(path.join(zipDir, ELECTRON_ZIP))) {
  console.error('找不到离线 Electron 包：' + zipDir + '\\' + ELECTRON_ZIP);
  console.error('请确认「构建缓存」文件夹和解压出来的项目在同一个目录下。');
  process.exit(1);
}

const { packager } = await import(pathToFileURL(path.join(appDir, 'node_modules', '@electron', 'packager', 'dist', 'index.js')).href);
console.log('开始打包（离线，Electron v45.8.2）…');
const t0 = Date.now();
let paths;
try{
  paths = await packager({
    dir: appDir,
    name: '案件管理台',
    platform: 'win32',
    arch: 'x64',
    out: out,
    asar: true,
    overwrite: true,
    prune: true,
    electronZipDir: zipDir,
    // 关键：ignore 匹配的是相对路径（以 / 开头），必须排除旧 release，否则会被打进 app.asar
    ignore: [/^\/release(\/|$)/]
  });
}catch(e){
  console.error('打包失败：' + (e && e.message || e));
  process.exit(1);
}

const newDir = paths[0];
const newAsar = path.join(newDir, 'resources', 'app.asar');
const size = fs.statSync(newAsar).size;
if (size > 60 * 1024 * 1024) {
  console.warn('警告：新 app.asar 体积异常（' + (size / 1048576).toFixed(1) + 'MB），可能误把别的目录打进去了，已停止覆盖。');
  try { fs.rmSync(out, { recursive: true, force: true }); } catch (e) {}
  process.exit(1);
}

// 发布版 exe 改名为「案件管理器.exe」（界面内产品名仍为案件管理台）
try{
  const srcExe = path.join(newDir, '案件管理台.exe');
  const dstExe = path.join(newDir, '案件管理器.exe');
  if (fs.existsSync(srcExe)) fs.renameSync(srcExe, dstExe);
}catch(e){
  console.error('重命名 exe 失败：' + (e && e.message || e));
  process.exit(1);
}

// 用新构建整体替换 release/案件管理台-win32-x64（Electron 运行时 + resources）
// 某些安全软件 / 索引服务会锁住目录本身（允许覆盖文件但不允许重命名），此时回退为“原地覆盖 + 清理旧版残留”。
function listRel(dir, base, out){
  for(const n of fs.readdirSync(dir)){
    const p = path.join(dir, n);
    const rel = path.relative(base, p);
    let st = null; try { st = fs.statSync(p); } catch (e) { continue; }
    if(st.isDirectory()){ out.add(rel); listRel(p, base, out); } else out.add(rel);
  }
}
// 用 robocopy 复制整个目录（比 fs.cpSync 在 Windows 大目录上更稳）
function copyTree(src, dst){
  fs.mkdirSync(dst, { recursive: true });
  const r = spawnSync('robocopy', [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { windowsHide: true });
  if(r.error) throw r.error;
  if(r.status == null || r.status >= 8) throw new Error('robocopy 复制失败（退出码 ' + r.status + '）');
}
function replaceReleaseDir(newDir, finalDir){
  let oldDir = null;
  try{
    if (fs.existsSync(finalDir)) {
      oldDir = finalDir + '.old-' + Date.now();
      fs.renameSync(finalDir, oldDir);
    }
    copyTree(newDir, finalDir);
    if (oldDir) fs.rmSync(oldDir, { recursive: true, force: true });
    return 'replace';
  }catch(e){
    if (oldDir && !fs.existsSync(finalDir)) { try { fs.renameSync(oldDir, finalDir); } catch (_) {} }
    // 回退：原地覆盖
    copyTree(newDir, finalDir);
    // 清理新构建里不存在的旧文件（尽力而为，失败忽略）
    try{
      const nextSet = new Set(); listRel(newDir, newDir, nextSet);
      const curSet = new Set(); listRel(finalDir, finalDir, curSet);
      for(const rel of curSet){
        if(nextSet.has(rel)) continue;
        try { fs.unlinkSync(path.join(finalDir, rel)); } catch (e2) {}
      }
    }catch(e3){}
    return 'overwrite';
  }
}
let mode;
try{
  mode = replaceReleaseDir(newDir, finalDir);
}catch(e){
  console.error('替换发布目录失败：' + (e && e.message || e));
  console.error('请先关闭正在运行的「案件管理器.exe」后重试。');
  process.exit(1);
}
try { fs.rmSync(out, { recursive: true, force: true }); } catch (e) {}
console.log('打包完成：已更新 ' + finalDir + (mode === 'overwrite' ? '（原地覆盖）' : ''));
console.log('新 app.asar 体积 ' + (size / 1048576).toFixed(1) + 'MB，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒。');
console.log('现在可以双击 release/案件管理台-win32-x64/案件管理器.exe 查看效果。');
