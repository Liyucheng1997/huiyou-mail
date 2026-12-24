// Mac 的窗口按钮在左上角，样式据此留位（app.css 里的 [data-os='mac']）
if (/^Mac/.test(navigator.platform)) document.documentElement.dataset.os = 'mac';
