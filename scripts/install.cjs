#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { HOOK_TIMEOUT_SEC, stripBom, atomicWriteText } = require('../hooks/goal-lib.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');

const TARGET_DIR_MAP = {
  workbuddy: '.workbuddy',
  codebuddy: '.codebuddy',
  claude: '.claude',
};

const COMMAND_FILES = ['grill-me.md', 'goal.md', 'cancel-goal.md'];
const SKILL_NAMES = ['grill-me', 'goal'];
const HOOK_FILES = ['goal-lib.cjs', 'setup-goal.cjs', 'cancel-goal.cjs', 'stop-hook.cjs'];
const HOOK_MARKER = 'goal-loop/stop-hook.cjs';
const OWNERSHIP_MARKERS = ['<!-- grill-and-goal-kit -->', '// grill-and-goal-kit'];

function printHelp() {
  console.log(`用法 (Usage):
  node scripts/install.cjs [选项]

选项 (Options):
  --target <workbuddy|codebuddy|claude|all>  目标 Harness（支持逗号分隔；默认自动检测已存在目录）
  --mode <dual|commands|skills>              安装入口模式（默认 dual，同时安装 commands 和 skills）
  --skip-hook                                仅安装 commands/skills 与脚本，不写入 settings.json Stop Hook
  --uninstall                                卸载本套件（保留已有其他配置与自定义 Hook）
  --home <dir>                               覆盖用户主目录（用于隔离测试）
  --dry-run                                  预览变更，不实际写入文件
  -h, --help                                 显示帮助`);
}

function parseArgs(argv) {
  const opts = {
    targets: null,
    mode: 'dual',
    skipHook: false,
    uninstall: false,
    home: os.homedir(),
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--target' || arg.startsWith('--target=')) {
      const val = arg === '--target' ? argv[++i] : arg.slice('--target='.length);
      if (!val) throw new Error('--target 不能为空');
      opts.targets = val.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      continue;
    }
    if (arg === '--mode' || arg.startsWith('--mode=')) {
      const raw = arg === '--mode' ? argv[++i] : arg.slice('--mode='.length);
      const val = (raw || '').toLowerCase();
      if (!['dual', 'commands', 'skills'].includes(val)) {
        throw new Error(`--mode 仅支持 dual | commands | skills，收到: ${raw ?? '(空)'}`);
      }
      opts.mode = val;
      continue;
    }
    if (arg === '--skip-hook') {
      opts.skipHook = true;
      continue;
    }
    if (arg === '--uninstall') {
      opts.uninstall = true;
      continue;
    }
    if (arg === '--home' || arg.startsWith('--home=')) {
      const val = arg === '--home' ? argv[++i] : arg.slice('--home='.length);
      if (!val) throw new Error('--home 需要指定目录');
      opts.home = path.resolve(val);
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  return opts;
}

function resolveTargets(rawTargets, homeDir) {
  if (!rawTargets || rawTargets.length === 0) {
    const detected = Object.keys(TARGET_DIR_MAP).filter((name) =>
      fs.existsSync(path.join(homeDir, TARGET_DIR_MAP[name]))
    );
    if (detected.length === 0) {
      throw new Error(`在 ${homeDir} 下未检测到 .workbuddy / .codebuddy / .claude 目录，请使用 --target 显式指定。`);
    }
    return detected;
  }

  const expanded = [];
  for (const item of rawTargets) {
    if (item === 'all') {
      expanded.push(...Object.keys(TARGET_DIR_MAP));
    } else if (TARGET_DIR_MAP[item]) {
      expanded.push(item);
    } else {
      throw new Error(`不支持的 target: ${item}（支持 workbuddy, codebuddy, claude, all）`);
    }
  }
  return Array.from(new Set(expanded));
}

function stableNodePath() {
  const exe = process.execPath;
  let realExe;
  try {
    realExe = fs.realpathSync(exe);
  } catch (_) {
    return exe;
  }
  const binName = process.platform === 'win32' ? 'node.exe' : 'node';
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, binName);
    try {
      if (fs.existsSync(cand) && fs.realpathSync(cand) === realExe) {
        return cand;
      }
    } catch (_) {}
  }
  return exe;
}

function ensureDir(dirPath, dryRun) {
  if (!dryRun) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function resolveWritablePath(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      return fs.realpathSync(filePath);
    }
  } catch (_) {}
  return filePath;
}

function writeUtf8Atomic(filePath, content, dryRun) {
  if (!dryRun) {
    const targetPath = resolveWritablePath(filePath);
    atomicWriteText(targetPath, content, { mode: 0o644 });
  }
}

function isKitOwnedFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    if (OWNERSHIP_MARKERS.some((m) => content.includes(m))) return true;
    return (
      content.includes('hooks/goal-loop/setup-goal.cjs') ||
      content.includes('hooks/goal-loop/cancel-goal.cjs') ||
      content.includes('结构化需求深挖与决策对齐')
    );
  } catch (_) {
    return false;
  }
}

function backupIfForeign(dstPath, dryRun) {
  if (!fs.existsSync(dstPath)) return null;
  if (isKitOwnedFile(dstPath)) return null;
  const backupPath = `${dstPath}.bak-before-grill-and-goal`;
  if (!dryRun && !fs.existsSync(backupPath)) {
    fs.copyFileSync(dstPath, backupPath);
  }
  return backupPath;
}

function removeKitFileIfOwned(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  if (!isKitOwnedFile(filePath)) return false;
  if (!dryRun) fs.unlinkSync(filePath);
  return true;
}

function removeDirIfEmpty(dirPath, dryRun) {
  if (dryRun || !fs.existsSync(dirPath)) return;
  try {
    if (fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch (_) {}
}

function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

function renderTemplate(rawContent, hookRootPosix, nodeExecPosix) {
  let out = rawContent;
  out = out
    .split('node "${CODEBUDDY_PLUGIN_ROOT}/hooks/')
    .join(`"${nodeExecPosix}" "${hookRootPosix}/`);
  out = out
    .split('node "${CLAUDE_PLUGIN_ROOT}/hooks/')
    .join(`"${nodeExecPosix}" "${hookRootPosix}/`);
  out = out.split('${CODEBUDDY_PLUGIN_ROOT}/hooks/').join(`${hookRootPosix}/`);
  out = out.split('${CLAUDE_PLUGIN_ROOT}/hooks/').join(`${hookRootPosix}/`);
  out = out.replace(/^> 提示：若在 Claude Code 原生插件模式下运行.*\r?\n/gm, '');
  return out;
}

function isOurHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER));
  }
  return typeof entry.command === 'string' && entry.command.includes(HOOK_MARKER);
}

function detectPluginCoexistence(settings) {
  if (!settings || typeof settings !== 'object') return false;
  const serialized = JSON.stringify({
    enabledPlugins: settings.enabledPlugins,
    plugins: settings.plugins,
    extraKnownMarketplaces: settings.extraKnownMarketplaces,
  });
  return serialized.includes('grill-and-goal-kit');
}

function readSettingsJson(settingsPath) {
  const raw = fs.readFileSync(settingsPath, 'utf8');
  const cleaned = stripBom(raw);
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} 根节点必须是 JSON 对象`);
  }
  return { raw, settings: parsed };
}

function patchSettingsInstall(settingsPath, hookRootPosix, nodeExecPosix, dryRun) {
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    const parsed = readSettingsJson(settingsPath);
    settings = parsed.settings;
    const backupPath = `${settingsPath}.bak-before-grill-and-goal`;
    if (!fs.existsSync(backupPath) && !dryRun) {
      fs.writeFileSync(backupPath, parsed.raw, 'utf8');
    }
  }

  const pluginCoexist = detectPluginCoexistence(settings);

  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    settings.hooks = {};
  }
  if (!Array.isArray(settings.hooks.Stop)) {
    settings.hooks.Stop = [];
  }

  const desiredEntry = {
    hooks: [
      {
        type: 'command',
        command: `"${nodeExecPosix}" "${hookRootPosix}/stop-hook.cjs"`,
        timeout: HOOK_TIMEOUT_SEC,
      },
    ],
  };

  // Deduplicate any pre-existing kit entries, preserving non-kit hooks inside shared groups
  let updated = false;
  const nextStop = [];
  for (const entry of settings.hooks.Stop) {
    if (!isOurHookEntry(entry)) {
      nextStop.push(entry);
      continue;
    }
    if (Array.isArray(entry.hooks)) {
      const otherHooks = entry.hooks.filter(
        (h) => !(h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER))
      );
      if (otherHooks.length > 0) {
        nextStop.push({ ...entry, hooks: otherHooks });
      }
    }
    updated = true;
  }
  nextStop.push(desiredEntry);
  settings.hooks.Stop = nextStop;

  writeUtf8Atomic(settingsPath, JSON.stringify(settings, null, 2) + '\n', dryRun);
  return {
    action: updated ? 'updated' : 'added',
    pluginCoexist,
  };
}

function patchSettingsUninstall(settingsPath, dryRun) {
  if (!fs.existsSync(settingsPath)) return 'missing';
  const parsed = readSettingsJson(settingsPath);
  const settings = parsed.settings;

  if (!settings.hooks || !Array.isArray(settings.hooks.Stop)) {
    return 'unchanged';
  }

  let removedAny = false;
  const nextStop = [];
  for (const entry of settings.hooks.Stop) {
    if (!isOurHookEntry(entry)) {
      nextStop.push(entry);
      continue;
    }
    removedAny = true;
    if (Array.isArray(entry.hooks)) {
      const otherHooks = entry.hooks.filter(
        (h) => !(h && typeof h.command === 'string' && h.command.includes(HOOK_MARKER))
      );
      if (otherHooks.length > 0) {
        nextStop.push({ ...entry, hooks: otherHooks });
      }
    }
  }

  if (!removedAny) {
    return 'unchanged';
  }

  if (nextStop.length === 0) {
    delete settings.hooks.Stop;
  } else {
    settings.hooks.Stop = nextStop;
  }
  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  writeUtf8Atomic(settingsPath, JSON.stringify(settings, null, 2) + '\n', dryRun);
  return 'removed';
}

function installTarget(targetName, opts) {
  const targetDir = path.join(opts.home, TARGET_DIR_MAP[targetName]);
  const hookDestDir = path.join(targetDir, 'hooks', 'goal-loop');
  const hookRootPosix = toPosixPath(hookDestDir);
  const nodeExecPosix = toPosixPath(stableNodePath());

  // Validate settings.json BEFORE writing any files so a malformed settings file doesn't half-install
  const settingsPath = path.join(targetDir, 'settings.json');
  if (!opts.skipHook && fs.existsSync(settingsPath)) {
    readSettingsJson(settingsPath);
  }

  ensureDir(targetDir, opts.dryRun);
  ensureDir(hookDestDir, opts.dryRun);

  const backups = [];

  for (const file of HOOK_FILES) {
    const src = path.join(REPO_ROOT, 'hooks', file);
    const dst = path.join(hookDestDir, file);
    const bak = backupIfForeign(dst, opts.dryRun);
    if (bak) backups.push(bak);
    writeUtf8Atomic(dst, fs.readFileSync(src, 'utf8'), opts.dryRun);
  }

  if (opts.mode === 'dual' || opts.mode === 'commands') {
    const cmdDir = path.join(targetDir, 'commands');
    ensureDir(cmdDir, opts.dryRun);
    for (const file of COMMAND_FILES) {
      const src = path.join(REPO_ROOT, 'commands', file);
      const dst = path.join(cmdDir, file);
      const bak = backupIfForeign(dst, opts.dryRun);
      if (bak) backups.push(bak);
      const rendered = renderTemplate(fs.readFileSync(src, 'utf8'), hookRootPosix, nodeExecPosix);
      writeUtf8Atomic(dst, rendered, opts.dryRun);
    }
  }

  if (opts.mode === 'dual' || opts.mode === 'skills') {
    for (const skill of SKILL_NAMES) {
      const src = path.join(REPO_ROOT, 'skills', skill, 'SKILL.md');
      const skillDir = path.join(targetDir, 'skills', skill);
      ensureDir(skillDir, opts.dryRun);
      const dst = path.join(skillDir, 'SKILL.md');
      const bak = backupIfForeign(dst, opts.dryRun);
      if (bak) backups.push(bak);
      const rendered = renderTemplate(fs.readFileSync(src, 'utf8'), hookRootPosix, nodeExecPosix);
      writeUtf8Atomic(dst, rendered, opts.dryRun);
    }
  }

  let hookAction = 'skipped (--skip-hook)';
  let pluginCoexist = false;
  if (!opts.skipHook) {
    const res = patchSettingsInstall(settingsPath, hookRootPosix, nodeExecPosix, opts.dryRun);
    hookAction = res.action;
    pluginCoexist = res.pluginCoexist;
  }

  console.log(`${opts.dryRun ? '[DRY-RUN] ' : ''}✅ [${targetName}] 安装完成 -> ${targetDir}`);
  console.log(`   - 模式: ${opts.mode}`);
  console.log(`   - Node 路径: ${nodeExecPosix}（若后续卸载或更换 Node 版本路径，请重跑本安装脚本）`);
  console.log(`   - Hook 引擎: ${hookDestDir}`);
  console.log(`   - settings.json Stop Hook: ${hookAction}`);
  if (backups.length > 0) {
    console.log(`   - ⚠️ 已自动备份原有非本套件文件 (${backups.length} 个):`);
    for (const b of backups) {
      console.log(`     * ${b}`);
    }
  }
  if (pluginCoexist) {
    console.log('   - ⚠️ 检测到 settings.json 中同时启用了 grill-and-goal-kit 插件；Stop Hook 内置运行期去重锁，但建议二选一（或使用 --skip-hook）。');
  }
}

function uninstallTarget(targetName, opts) {
  const targetDir = path.join(opts.home, TARGET_DIR_MAP[targetName]);
  if (!fs.existsSync(targetDir)) {
    console.log(`ℹ️ [${targetName}] 目录不存在，跳过: ${targetDir}`);
    return;
  }

  for (const file of COMMAND_FILES) {
    removeKitFileIfOwned(path.join(targetDir, 'commands', file), opts.dryRun);
  }
  for (const skill of SKILL_NAMES) {
    const skillDir = path.join(targetDir, 'skills', skill);
    const skillMd = path.join(skillDir, 'SKILL.md');
    if (removeKitFileIfOwned(skillMd, opts.dryRun)) {
      removeDirIfEmpty(skillDir, opts.dryRun);
    }
  }

  // Surgically remove ONLY kit-owned hook files, preserving any user files in hooks/goal-loop/
  const hookDir = path.join(targetDir, 'hooks', 'goal-loop');
  for (const file of HOOK_FILES) {
    removeKitFileIfOwned(path.join(hookDir, file), opts.dryRun);
  }
  removeDirIfEmpty(hookDir, opts.dryRun);

  const settingsPath = path.join(targetDir, 'settings.json');
  const hookAction = patchSettingsUninstall(settingsPath, opts.dryRun);

  console.log(`${opts.dryRun ? '[DRY-RUN] ' : ''}🧹 [${targetName}] 卸载完成 (${targetDir})，settings.json Stop Hook: ${hookAction}`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ 参数错误: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  let targets;
  try {
    targets = resolveTargets(opts.targets, opts.home);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }

  let hadError = false;
  for (const target of targets) {
    try {
      if (opts.uninstall) {
        uninstallTarget(target, opts);
      } else {
        installTarget(target, opts);
      }
    } catch (err) {
      hadError = true;
      console.error(`❌ [${target}] 操作失败: ${err.message}`);
    }
  }

  if (hadError) {
    process.exit(1);
  }
}

main();
