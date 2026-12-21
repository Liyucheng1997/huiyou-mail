const { shell } = require('electron');
const fs = require('fs');
const path = require('path');

// 旧版通知注册的个人快捷方式独立于安装器创建的“汇邮”。改名后若仍占用
// 同一个 AppUserModelID，Windows 可能从失效的目标读取任务栏图标和通知署名。
function removeStaleShortcuts(appData, oldExe, appId) {
  if (fs.existsSync(oldExe)) return;
  const programs = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  for (const name of ['Huiyou Mail.lnk', '汇邮.lnk']) {
    const file = path.join(programs, name);
    if (!fs.existsSync(file)) continue;
    try {
      const link = shell.readShortcutLink(file);
      if (link.appUserModelId === appId && path.relative(oldExe, link.target) === '') {
        fs.unlinkSync(file);
      }
    } catch (err) {
      // 无法读取或修改开始菜单时仍要正常启动。
      console.warn('无法清理旧快捷方式', name, err.message);
    }
  }
}

module.exports = { removeStaleShortcuts };
