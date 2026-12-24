// 发布新版本：打包 → 先更新本机装的驿站 → 推送 → 上传到 GitHub Releases（已安装的客户端会自动检测并更新）
//   npm run release                    发布 package.json 里的当前版本
//   npm run release -- --local         只打包并更新本机装的版本，不推送、不发布（先自己用用看）
//   npm run release -- --skip-build    用 dist/ 里已经打好的包（刚用 --local 试过，接着发布）
//   npm run release -- --skip-install  不动本机装的版本
// 发布说明：有 release-notes/<版本>.md 就用它，没有就用上个版本以来的提交标题。
// Mac 安装包只能在 Mac 上打：Release 发布后由 GitHub Actions（.github/workflows/mac.yml）打好再补传上去，约十来分钟。
// 需要已登录的 gh（gh auth login）。
import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';

const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
const out = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const fail = (msg) => {
  console.error('\n✖ ' + msg);
  process.exit(1);
};
const flags = new Set(process.argv.slice(2));
const localOnly = flags.has('--local');

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const tag = 'v' + version;
const setup = `dist/Yizhan-Setup-${version}.exe`;
const files = [setup, `${setup}.blockmap`, `dist/Yizhan-${version}-portable.exe`, 'dist/latest.yml'];

if (!localOnly) {
  try {
    out('gh auth status');
  } catch {
    fail('需要先登录 GitHub：gh auth login');
  }
  if (out('git status --porcelain')) fail('工作区有未提交的修改，请先提交。');
  if (out(`git ls-remote --tags origin ${tag}`)) fail(`${tag} 已经发布过，请先改 package.json 里的版本号。`);
}

if (!flags.has('--skip-build')) {
  console.log(`\n▶ 打包 ${tag}`);
  run('npx electron-builder --win --x64 --publish never');
}
for (const f of files) if (!existsSync(f)) fail(`没有找到 ${f}，请先打包（去掉 --skip-build）。`);
if (!readFileSync('dist/latest.yml', 'utf8').includes(`version: ${version}`)) fail(`dist/latest.yml 不是 ${version} 的，请重新打包。`);

// 先把本机装的更新掉（几十秒），再慢慢上传 GitHub，不用干等
if (!flags.has('--skip-install')) {
  console.log('\n▶ 更新本机安装的驿站');
  try {
    run(`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1 -Setup "${setup}" -Version ${version}`);
  } catch {
    if (localOnly) fail('本机更新失败。');
    console.error('⚠ 本机更新失败，继续发布到 GitHub（可稍后手动运行 scripts/install-local.ps1）');
  }
}
if (localOnly) {
  console.log(`\n✔ 本机已是 ${version}。满意后运行：npm run release -- --skip-build --skip-install`);
  process.exit(0);
}

console.log(`\n▶ 推送代码和 ${tag}`);
if (!out(`git tag -l ${tag}`)) run(`git tag ${tag}`);
run('git push origin HEAD');
run(`git push origin ${tag}`);

// 发布说明
const custom = `release-notes/${version}.md`;
let notes;
if (existsSync(custom)) notes = readFileSync(custom, 'utf8').trim();
else {
  const prev = out('git ls-remote --tags --sort=-v:refname origin "v*"')
    .split('\n')
    .map((l) => l.split('refs/tags/')[1])
    .find((t) => t && !t.endsWith('^{}') && t !== tag);
  if (prev) {
    try {
      run(`git fetch origin tag ${prev} --no-tags`);
    } catch {}
  }
  let log = '';
  try {
    log = out(`git log ${prev ? prev + '..' : ''}${tag} --format="- %s"`);
  } catch {}
  notes = log || '- 改进与修复';
}
notes += `\n\n**下载哪个**\n- \`Yizhan-Setup-${version}.exe\`：安装版（推荐）；已安装的会自动更新\n- \`Yizhan-${version}-portable.exe\`：便携版，免安装\n- \`Yizhan-${version}-mac.dmg\`：Mac 版，Apple 芯片和 Intel 通用（发布后十来分钟自动补传）\n- \`latest.yml\` 和 \`.blockmap\` 是自动更新用的文件，不需要下载\n`;
writeFileSync('dist/notes.md', notes);

console.log('\n▶ 上传到 GitHub Releases');
run(`gh release create ${tag} ${files.map((f) => `"${f}"`).join(' ')} --title "驿站 ${version}" --notes-file dist/notes.md`);

console.log(`\n✔ 已发布 ${tag}：https://github.com/Liyucheng1997/huiyou-mail/releases/tag/${tag}`);
console.log('  Mac 安装包正在 GitHub Actions 上打包，完成后会自动传到这个 Release：gh run list --workflow mac.yml');
