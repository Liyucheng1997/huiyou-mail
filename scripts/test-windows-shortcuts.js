// npx electron scripts/test-windows-shortcuts.js
const { app, shell } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeStaleShortcuts } = require('../src/main/windows-shortcuts');

app.whenReady().then(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yizhan-links-'));
  const programs = path.join(root, 'Microsoft/Windows/Start Menu/Programs');
  const oldExe = path.join(root, 'Huiyou Mail.exe');
  const id = 'test.yizhan.shortcuts';
  const check = () => removeStaleShortcuts(root, oldExe, id);
  try {
    fs.mkdirSync(programs, { recursive: true });
    const shortcut = (name, target, appUserModelId = id) => {
      const file = path.join(programs, name + '.lnk');
      assert.ok(shell.writeShortcutLink(file, 'create', { target, appUserModelId }));
      return file;
    };
    fs.writeFileSync(oldExe, '');
    const toast = shortcut('Huiyou Mail', oldExe);
    const menu = shortcut('汇邮', oldExe);
    const current = shortcut('驿站', process.execPath);
    check();
    assert.ok(fs.existsSync(toast) && fs.existsSync(menu));
    fs.unlinkSync(oldExe);
    check();
    check();
    assert.ok(!fs.existsSync(toast) && !fs.existsSync(menu));
    assert.ok(fs.existsSync(current));
    shortcut('Huiyou Mail', oldExe, 'test.another.app');
    shortcut('汇邮', path.join(root, 'other', 'Huiyou Mail.exe'));
    check();
    assert.ok(fs.existsSync(toast) && fs.existsSync(menu));
    console.log('Windows shortcut migration passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}).then(() => app.quit(), (err) => {
  console.error(err);
  app.exit(1);
});
