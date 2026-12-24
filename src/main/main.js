// 驿站 主进程：窗口、托盘、IPC、定时同步、新邮件通知。
const { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, Notification, nativeImage, nativeTheme, powerMonitor, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const APP_NAME = '驿站';
const APP_ID = 'io.github.liyucheng1997.huiyou-mail';
// 新旧安装版共用原配置目录和应用 ID。改显示名不能切换账户、凭据或缓存。
const userData = process.env.HUIYOU_USER_DATA || path.join(app.getPath('appData'), 'Huiyou Mail');
app.setPath('userData', userData);
app.setPath('sessionData', userData);
app.setName(APP_NAME);

const store = require('./store');
const mail = require('./mail-service');
const providers = require('./providers');
const oauth = require('./oauth');
const ai = require('./ai-service');
const triage = require('./triage-service');
const followup = require('./followup-service');
const outbox = require('./outbox');
const updater = require('./update-service');
const mac = require('./mac');

const isMac = process.platform === 'darwin';
const isDev = process.argv.includes('--dev');
// 任务栏按这个 ID 归组并缓存图标。开发时跑的是 electron.exe（Electron 图标），
// 用不同的 ID，免得 Windows 把安装版的任务栏图标记成 Electron 的
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? APP_ID : APP_ID + '.dev');

let win = null;
let tray = null;
let quitting = false;
let syncTimer = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

// Windows 按系统 DPI 从 ICO 读取窗口和托盘各自需要的尺寸。通知正文仍用 PNG。
const iconPath = (ext = 'png') => path.join(__dirname, '..', '..', 'build', `icon.${ext}`);
const windowIcon = iconPath(process.platform === 'win32' ? 'ico' : 'png');
const noticeIcon = isMac ? undefined : iconPath(); // Mac 的通知自带应用图标

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function titleColors(dark) {
  return dark ? { color: '#0d1d20', symbolColor: '#f5f8f7', height: 54 } : { color: '#f5f8f7', symbolColor: '#182e2d', height: 54 };
}

function isDark() {
  const t = store.settings.get().theme;
  return t === 'dark' || (t === 'system' && nativeTheme.shouldUseDarkColors);
}

function createWindow() {
  const st = store.state.get();
  const b = st.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1280,
    height: b.height || 820,
    x: b.x,
    y: b.y,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: APP_NAME,
    icon: windowIcon,
    backgroundColor: isDark() ? '#0d1d20' : '#f5f8f7',
    titleBarStyle: 'hidden',
    // Mac 用系统自己的三个圆按钮，放到 54px 高的顶栏中间
    ...(isMac ? { trafficLightPosition: { x: 18, y: 20 } } : { titleBarOverlay: titleColors(isDark()) }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (st.maximized) win.maximize();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    // 随系统启动时先不打开窗口（Mac 的登录项不能带参数，要问系统）
    if (!process.argv.includes('--hidden') && !(isMac && app.getLoginItemSettings().wasOpenedAtLogin)) win.show();
  });

  // 邮件里的链接一律交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    }
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'r') win.webContents.reload();
  });

  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    const maximized = win.isMaximized();
    store.state.set({ maximized, ...(maximized || win.isMinimized() ? {} : { bounds: win.getBounds() }) });
  };
  win.on('resize', debounce(saveBounds, 500));
  win.on('move', debounce(saveBounds, 500));
  win.on('close', (e) => {
    saveBounds();
    if (quitting) return;
    // Mac 的习惯：关窗口不退出，应用留在程序坞里继续收信，点图标再打开
    if (isMac) {
      e.preventDefault();
      if (!win.isFullScreen()) return win.hide();
      win.once('leave-full-screen', () => win.hide()); // 全屏时直接隐藏会留下一块黑屏
      win.setFullScreen(false);
    } else if (store.settings.get().closeToTray && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => (win = null));
  // 回到窗口多半是要看信：提前把读信连接连好
  win.on('focus', () => mail.warmReaders());
  if (isDev) win.webContents.openDevTools({ mode: 'detach' });
}

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function openAnd(command) {
  showWindow();
  send('app:command', command);
}

function createTray() {
  if (process.platform === 'win32') {
    tray = new Tray(windowIcon);
    screen.on('display-metrics-changed', (_event, _display, metrics) => {
      if (metrics.includes('scaleFactor') && !tray.isDestroyed()) tray.setImage(windowIcon);
    });
  } else {
    tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 }));
  }
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开驿站', click: showWindow },
      { label: '写邮件', click: () => openAnd('compose') },
      { label: '立即收信', click: () => syncAll() },
      { type: 'separator' },
      { label: '退出', click: () => ((quitting = true), app.quit()) },
    ])
  );
  tray.on('click', showWindow);
}

// ---------- 同步调度 ----------
const firstRun = new Set();
async function syncAccount(id) {
  try {
    if (!firstRun.has(id)) {
      try {
        await mail.listFolders(id);
      } catch (err) {
        mail.reportError(id, err);
        throw err;
      }
      firstRun.add(id);
      send('mail:folders', { accountId: id });
    }
    // 已发送也在后台收，会话里才能看到自己的回复；收件箱放最后，连接就停在收件箱等推送
    const sent = mail.folderBySpecial(id, '\\Sent');
    if (sent) await mail.syncFolder(id, sent.path).catch(() => {});
    await mail.syncFolder(id, mail.inboxPath(id));
  } catch {
    // 错误已经通过 mail:status 告诉界面
  }
}

async function syncAll() {
  await Promise.all(store.accounts.list().map((a) => syncAccount(a.id)));
  if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) mail.warmReaders();
}

function scheduleSync() {
  clearInterval(syncTimer);
  const minutes = Math.max(1, Number(store.settings.get().syncInterval) || 3);
  syncTimer = setInterval(syncAll, minutes * 60 * 1000);
}

// ---------- 新邮件通知 ----------
function notify({ accountId, path: p, newMessages }) {
  if (!newMessages || !newMessages.length || !store.settings.get().notifications || !Notification.isSupported()) return;
  if (p !== mail.inboxPath(accountId)) return;
  if (win && win.isVisible() && win.isFocused()) return;
  const acc = store.accounts.get(accountId);
  const first = newMessages[0];
  const n = new Notification({
    title: newMessages.length > 1 ? `${acc ? acc.email : ''} 收到 ${newMessages.length} 封新邮件` : first.from.name || first.from.address,
    body: newMessages.length > 1 ? newMessages.slice(0, 3).map((m) => `${m.from.name || m.from.address}：${m.subject}`).join('\n') : `${first.subject}\n${first.snippet || ''}`.trim(),
    icon: noticeIcon,
    silent: false,
  });
  n.on('click', () => {
    showWindow();
    send('mail:open', { accountId, path: p, uid: first.uid });
  });
  n.show();
}

// ---------- 到期提醒 ----------
function remindDue() {
  const s = store.settings.get();
  if (s.dueReminders === false || !Notification.isSupported()) return;
  const list = triage.takeReminders();
  if (!list.length) return;
  const today = new Date().toDateString();
  const when = (m) => {
    const d = new Date(m.ai.dueAt);
    const time = m.ai.dueTimed ? ` ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
    return (d.toDateString() === today ? '今天' : '明天') + time;
  };
  const n = new Notification({
    title: list.length > 1 ? `${list.length} 件事快到期了` : `${when(list[0])}到期`,
    body: list.length > 1 ? list.slice(0, 3).map((m) => `${when(m)}：${m.ai.summary}`).join('\n') : list[0].ai.summary,
    icon: noticeIcon,
  });
  n.on('click', () => {
    showWindow();
    if (list.length > 1) send('app:command', 'overview');
    else send('mail:open', { accountId: list[0].accountId, path: list[0].path, uid: list[0].uid });
  });
  n.show();
}

// ---------- IPC ----------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), name: APP_NAME, packaged: app.isPackaged, platform: process.platform }));
  handle('app:open-external', (url) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
  });
  handle('app:set-title-colors', (dark) => {
    if (win && !isMac) win.setTitleBarOverlay(titleColors(dark));
  });
  // count：你不在时新来的邮件数（任务栏角标）；unread：总未读数（只放在托盘提示里）
  handle('app:set-badge', ({ count, unread = 0, dataUrl }) => {
    if (!win) return;
    if (isMac) return void app.setBadgeCount(count); // 程序坞图标上的数字
    win.setOverlayIcon(count > 0 && dataUrl ? nativeImage.createFromDataURL(dataUrl) : null, count > 0 ? `${count} 封新邮件` : '');
    win.setTitle(count > 0 ? `${APP_NAME}（${count} 封新邮件）` : APP_NAME);
    if (tray) tray.setToolTip(unread > 0 ? `${APP_NAME} · ${unread} 封未读` : APP_NAME);
  });
  handle('app:system-dark', () => nativeTheme.shouldUseDarkColors);

  handle('settings:get', () => store.settings.get());
  handle('settings:set', (patch) => {
    const next = store.settings.set(patch);
    if ('syncInterval' in patch) scheduleSync();
    if ('aiEffort' in patch || 'aiModel' in patch) ai.reset();
    if ('aiSource' in patch || 'claudePath' in patch) ai.sourceChanged();
    if (patch.aiAuto === true || patch.aiFollowUp === true || 'aiDays' in patch) triage.autoSoon(1000);
    if (patch.aiAuto === false) triage.stop();
    if ('openAtLogin' in patch) app.setLoginItemSettings({ openAtLogin: !!patch.openAtLogin, args: ['--hidden'] });
    return next;
  });
  handle('state:get', () => store.state.get());
  handle('state:set', (patch) => store.state.set(patch));

  handle('providers:list', () => providers.PROVIDERS);
  handle('providers:detect', async (email) => {
    const id = await providers.detectByMx(email);
    return { id, guess: providers.guess(email) };
  });

  handle('accounts:list', () => store.accounts.publicList());
  // oauthTicket：刚在浏览器里登录拿到的“票”；否则用填的密码，或已保存的凭据
  async function credentialsFor(account, password, oauthTicket) {
    if (oauthTicket) return { accessToken: oauth.ticket(oauthTicket).accessToken };
    if (password) return { pass: password };
    const saved = account.id && store.accounts.get(account.id);
    if (saved && saved.auth === 'oauth2') return { accessToken: await oauth.accessToken(saved) };
    return { pass: account.id ? store.accounts.password(account.id) : '' };
  }
  handle('accounts:test', async ({ account, password, oauthTicket }) => {
    const cred = await credentialsFor(account, password, oauthTicket);
    const acc = oauthTicket ? { ...account, auth: 'oauth2', oauthProvider: oauth.ticket(oauthTicket).provider } : account;
    return mail.testAccount(acc, cred);
  });
  handle('accounts:save', async ({ account, password, oauthTicket }) => {
    const isNew = !account.id;
    if (isNew) {
      account.id = crypto.randomUUID();
      account.createdAt = Date.now();
    }
    let secret = {};
    if (oauthTicket) {
      const t = oauth.ticket(oauthTicket);
      account.auth = 'oauth2';
      account.oauthProvider = t.provider;
      secret = { refreshToken: t.refreshToken };
      oauth.prime(account.id, t);
      oauth.dropTicket(oauthTicket);
    } else if (password) {
      account.auth = 'password';
      delete account.oauthProvider;
      secret = { password };
      oauth.forget(account.id);
    }
    const saved = store.accounts.save(account, secret);
    await mail.disconnect(saved.id);
    firstRun.delete(saved.id);
    syncAccount(saved.id).then(() => triage.autoSoon());
    return store.accounts.publicList().find((a) => a.id === saved.id);
  });
  handle('accounts:remove', async (id) => {
    await mail.disconnect(id);
    oauth.forget(id);
    store.accounts.remove(id);
    mail.removeAccountCache(id);
    firstRun.delete(id);
  });
  handle('accounts:reorder', (ids) => store.accounts.reorder(ids));

  handle('ai:status', () => ai.fullStatus());
  handle('ai:set-key', (value) => ai.setKey(value));
  handle('ai:send', (payload) => ai.send(payload));
  handle('ai:interrupt', () => ai.interrupt());
  handle('ai:reset', () => ai.reset());
  handle('ai:approve', ({ requestId, ok }) => ai.answerApproval(requestId, ok));
  handle('ai:resolve', (id) => ai.resolve(id));
  handle('ai:translate', (req) => {
    ai.translate(req); // 结果通过 ai:translate 事件流式推送
    return true;
  });
  handle('ai:translate-cancel', (requestId) => ai.cancelTranslate(requestId));
  handle('ai:translation', (ref) => ai.cachedTranslation(ref));
  // AI 整理（“邮件总览”）
  handle('triage:list', () => triage.list());
  handle('triage:status', () => triage.status());
  handle('triage:run', () => {
    triage
      .start()
      .catch(() => {})
      .then(triage.checkFollowUps); // 进度通过 triage:status 事件推送
    return true;
  });
  handle('triage:stop', () => triage.stop());
  handle('triage:one', (ref) => triage.one(ref));
  handle('triage:done', ({ keys, done }) => triage.setDone(keys, done));
  handle('triage:set-category', ({ key, category, hint }) => triage.setCategory(key, category, hint));
  handle('triage:lessons', () => triage.lessonCount());
  handle('triage:clear-lessons', () => triage.clearLessons());
  handle('followup:done', ({ key, done }) => followup.setDone(key, done));
  handle('blocklist:list', () => store.blocklist.list());
  handle('blocklist:add', ({ senders, reason }) => store.blocklist.add(senders, reason));
  handle('blocklist:remove', (senders) => store.blocklist.remove(senders));

  handle('oauth:status', () => oauth.status());
  handle('oauth:start', async ({ provider, loginHint }) => {
    try {
      return await oauth.authorize(provider, { loginHint });
    } finally {
      // 浏览器里登录完，把驿站带回前台
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    }
  });
  handle('oauth:cancel', () => oauth.cancel());

  handle('mail:sync-all', () => syncAll());
  handle('mail:status-all', () => mail.statusAll());
  handle('mail:folders', (accountId) => mail.loadFolders(accountId));
  handle('mail:refresh-folders', async (accountId) => {
    const list = await mail.listFolders(accountId);
    send('mail:folders', { accountId });
    return list;
  });
  handle('mail:sync', ({ accountId, path: p }) => mail.syncFolder(accountId, p));
  handle('mail:load-older', ({ accountId, path: p }) => mail.loadOlder(accountId, p));
  handle('mail:messages', (view) => triage.decorate(mail.getMessages(view)));
  handle('mail:unread', () => mail.unreadSummary());
  handle('mail:read', ({ accountId, path: p, uid }) => mail.readMessage(accountId, p, uid));
  handle('mail:thread', ({ accountId, path: p, uid, references }) => mail.thread(accountId, p, uid, references));
  handle('mail:flags', ({ accountId, path: p, uids, patch }) => mail.setFlags(accountId, p, uids, patch));
  handle('mail:mark-all-read', ({ accountId, path: p }) => mail.markAllRead(accountId, p));
  handle('mail:move', ({ accountId, path: p, uids, dest }) => mail.moveMessages(accountId, p, uids, dest));
  handle('mail:delete', ({ accountId, path: p, uids, permanent }) => mail.deleteMessages(accountId, p, uids, { permanent }));
  handle('mail:archive', ({ accountId, path: p, uids }) => mail.archiveMessages(accountId, p, uids));
  handle('mail:spam', ({ accountId, path: p, uids }) => mail.markSpam(accountId, p, uids));
  handle('mail:search', ({ accountId, path: p, query }) => mail.search(accountId, p, query));
  handle('mail:create-folder', ({ accountId, name }) => mail.createFolder(accountId, name));
  handle('mail:contacts', () => mail.contacts());
  handle('mail:undo', (id) => mail.undoMove(id));
  handle('mail:send', (draft) => mail.send(draft));
  handle('outbox:queue', ({ draft, delay }) => outbox.queue(draft, delay));
  handle('outbox:cancel', (id) => outbox.cancel(id));
  handle('outbox:take', (id) => outbox.take(id));
  handle('mail:save-draft', (draft) => mail.saveDraft(draft));

  handle('mail:save-attachment', async ({ accountId, path: p, uid, index }) => {
    const a = await mail.attachmentContent(accountId, p, uid, index);
    const res = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), a.filename) });
    if (res.canceled || !res.filePath) return null;
    fs.writeFileSync(res.filePath, a.content);
    return res.filePath;
  });
  handle('mail:open-attachment', async ({ accountId, path: p, uid, index }) => {
    const a = await mail.attachmentContent(accountId, p, uid, index);
    const dir = path.join(os.tmpdir(), 'huiyou-mail', crypto.randomUUID().slice(0, 8));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, a.filename.replace(/[\\/:*?"<>|]/g, '_'));
    fs.writeFileSync(file, a.content);
    const err = await shell.openPath(file);
    if (err) throw new Error(err);
    return file;
  });
  handle('mail:pick-files', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    if (res.canceled) return [];
    return res.filePaths.map((f) => ({ path: f, name: path.basename(f), size: fs.statSync(f).size }));
  });
  handle('mail:file-info', (paths) =>
    paths.filter((f) => fs.existsSync(f) && fs.statSync(f).isFile()).map((f) => ({ path: f, name: path.basename(f), size: fs.statSync(f).size }))
  );

  handle('cache:size', () => mail.cacheSize());
  handle('cache:clear', () => mail.clearBodyCache());

  updater.register(ipcMain);
}

app.whenReady().then(() => {
  if (!app.requestSingleInstanceLock()) return;
  Menu.setApplicationMenu(isMac ? mac.menu({ command: openAnd, sync: () => syncAll(), show: showWindow }) : null);
  if (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR && process.platform === 'win32') {
    const oldPath = path.join(path.dirname(process.execPath), 'Huiyou Mail.exe');
    require('./windows-shortcuts').removeStaleShortcuts(app.getPath('appData'), oldPath, APP_ID);
    const args = ['--hidden'];
    if (store.settings.get().openAtLogin && app.getLoginItemSettings({ path: oldPath, args }).openAtLogin) {
      app.setLoginItemSettings({ openAtLogin: true, args });
    }
  }
  mail.init({
    emit: (channel, payload) => {
      send(channel, payload);
      if (channel === 'mail:changed') {
        notify(payload);
        // 收件箱来了新邮件：让 AI 读一遍
        if (payload.newMessages && payload.newMessages.length && payload.path === mail.inboxPath(payload.accountId)) triage.autoSoon();
      }
    },
  });
  ai.init((channel, payload) => send(channel, payload), triage.aiChanged);
  triage.init((channel, payload) => send(channel, payload));
  outbox.init((channel, payload) => {
    send(channel, payload);
    // 窗口收起来了也要让人知道没发出去
    if (payload.state === 'failed' && !(win && win.isVisible() && win.isFocused()) && Notification.isSupported()) {
      const n = new Notification({ title: '邮件没有发出去', body: `${payload.subject || '（无主题）'}\n${payload.error || ''}`.trim(), icon: noticeIcon });
      n.on('click', showWindow);
      n.show();
    }
  });
  registerIpc();
  createWindow();
  if (isMac) app.on('activate', showWindow); // 点程序坞图标
  else createTray();
  nativeTheme.on('updated', () => send('theme:system-changed', nativeTheme.shouldUseDarkColors));
  updater.init({
    send,
    beforeInstall: () => {
      quitting = true;
      return outbox.flush();
    },
  });
  scheduleSync();
  // 启动后先同步一次（界面会显示缓存，再刷新），收完让 AI 把新邮件读一遍
  setTimeout(() => syncAll().then(() => (triage.autoSoon(500), outbox.rescue())), 600);
  setTimeout(remindDue, 60 * 1000);
  setInterval(remindDue, 10 * 60 * 1000);
  // 休眠醒来：旧连接已经失效，换新的再收一次，不然要干等到超时
  powerMonitor.on('resume', () => {
    mail.dropConnections();
    setTimeout(() => syncAll().then(() => triage.autoSoon(500)), 3000);
  });
});

let flushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  // 还有信等着发：发完再退
  if (outbox.pending() && !flushed) {
    e.preventDefault();
    outbox.flush().finally(() => {
      flushed = true;
      app.quit();
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  ai.reset();
  triage.stop();
  followup.stop();
  triage.flush();
  mail.disconnectAll();
});
