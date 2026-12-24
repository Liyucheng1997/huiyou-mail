// 只在 Mac 上用的部分：系统菜单。
// ⌘C / ⌘V / ⌘Q 等都由系统菜单提供，没有菜单的话输入框里连复制粘贴都不能用。
// 界面自己处理了的按键（preventDefault）不会再触发菜单；窗口收起来时，⌘N、⌘, 由这里接手。
const { Menu } = require('electron');

function menu({ command, sync, show }) {
  return Menu.buildFromTemplate([
    {
      label: '驿站',
      submenu: [
        { role: 'about', label: '关于驿站' },
        { type: 'separator' },
        { label: '设置…', accelerator: 'Cmd+,', click: () => command('settings') },
        { type: 'separator' },
        { role: 'hide', label: '隐藏驿站' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出驿站' },
      ],
    },
    {
      label: '邮件',
      submenu: [
        { label: '写邮件', accelerator: 'Cmd+N', click: () => command('compose') },
        { label: '立即收信', accelerator: 'Cmd+R', click: sync },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      role: 'window',
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'togglefullscreen', label: '全屏' },
        { type: 'separator' },
        { label: '打开主窗口', accelerator: 'Cmd+0', click: show },
        { role: 'close', label: '关闭' },
      ],
    },
  ]);
}

module.exports = { menu };
