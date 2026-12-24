const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  loadData: () => ipcRenderer.sendSync('db:load'),
  saveData: (json) => ipcRenderer.invoke('db:save', json),
  dataDir: () => ipcRenderer.sendSync('data:dir'),
  pickImport: () => ipcRenderer.invoke('import:pick'),
  // 系统设置
  getSettings: () => ipcRenderer.invoke('settings:get'),
  pickDataDir: () => ipcRenderer.invoke('settings:pick-dir'),
  inspectDir: (dir) => ipcRenderer.invoke('settings:inspect-dir', dir),
  setDataDir: (dir, mode) => ipcRenderer.invoke('settings:set-dir', { dir, mode }),
  saveAppSettings: (patch) => ipcRenderer.invoke('settings:save-app', patch),
  openDataDir: () => ipcRenderer.invoke('settings:open-dir'),
  // 关闭窗口按钮：主进程询问 / 响应 / 立即退出
  onCloseRequest: (cb) => {
    const listener = (event, info) => { try{ cb(info || {}); }catch(e){ console.error(e); } };
    ipcRenderer.on('app:close-request', listener);
    return () => ipcRenderer.removeListener('app:close-request', listener);
  },
  respondClose: (action, remember) => ipcRenderer.invoke('app:close-response', { action: action, remember: !!remember }),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  // v1.0.0：托盘 / 开机自启 / 未读角标 / 通知 / 备份增强
  onSettingsChanged: (cb) => {
    const listener = (event, info) => { try{ cb(info || {}); }catch(e){ console.error(e); } };
    ipcRenderer.on('app:settings-changed', listener);
    return () => ipcRenderer.removeListener('app:settings-changed', listener);
  },
  setBadge: (payload) => ipcRenderer.send('app:badge', payload || {}),
  setTitleBarTheme: (isDark) => ipcRenderer.send('ui:titlebar-theme', !!isDark),
  notify: (title, body) => ipcRenderer.invoke('app:notify', { title: title, body: body }),
  snapshot: (label) => ipcRenderer.invoke('data:snapshot', label),
  listBackups: () => ipcRenderer.invoke('backups:list'),
  readBackup: (name) => ipcRenderer.invoke('backups:read', name),
  pickMirrorDir: () => ipcRenderer.invoke('settings:pick-mirror'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  // v1.1.0 案件文件夹（浏览 / 打开 / 图片预览）
  pickCaseFolder: () => ipcRenderer.invoke('folder:pick'),
  listCaseFolder: (dir) => ipcRenderer.invoke('folder:list', dir),
  openPath: (p) => ipcRenderer.invoke('folder:open', p),
  revealPath: (p) => ipcRenderer.invoke('folder:reveal', p),
  readImageFile: (p) => ipcRenderer.invoke('folder:read-image', p),
  onQuitRequest: (cb) => {
    const listener = () => { try{ cb(); }catch(e){ console.error(e); } };
    ipcRenderer.on('app:quit-request', listener);
    return () => ipcRenderer.removeListener('app:quit-request', listener);
  }
});
