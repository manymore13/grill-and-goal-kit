#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  HOOK_TIMEOUT_SEC,
  getProjectStateInfo,
  atomicWriteJson,
  tokenizeArgString,
  computeWorkspaceFingerprint,
} = require('./goal-lib.cjs');

function printHelp() {
  console.log(`用法 (Usage):
  node setup-goal.cjs [选项] <目标描述>
  echo '--max 15 --verify "npm test" 目标' | node setup-goal.cjs --args-stdin

选项 (Options):
  --max, --max-iterations <N>   最大轮次限制（默认 ${DEFAULT_MAX_ITERATIONS}，0 表示不设上限）
  --verify "<命令>"             结束前必跑的硬验收命令（退出码为 0 才允许完成标记放行）
  --verify-timeout <秒>         验收命令超时秒数（默认 ${DEFAULT_VERIFY_TIMEOUT_SEC}）
  --promise "<标记名>"          自定义完成标记名称（默认 GOAL_COMPLETE）
  --no-blocked                  禁用 <GOAL_BLOCKED> 外部阻塞熔断出口
  --handover "<路径>"           卡死熔断时交接报告的输出路径（默认写入用户状态目录）
  --force                       若该项目已有活跃 /goal，强制覆盖
  --cwd "<目录>"                指定工作目录（自动归一化到 Git 仓库根目录）
  --args-stdin                  从标准输入读取原始参数字符串并在 Node 内安全分词（防 Shell 注入/引号错误）
  -h, --help                    显示此帮助`);
}

function parsePositiveInt(val, flagName) {
  if (val === undefined || !/^[1-9]\d*$/.test(val)) {
    throw new Error(`参数 ${flagName} 需要一个正整数，实际收到: ${val ?? '(空)'}`);
  }
  return Number(val);
}

function parseNonNegativeInt(val, flagName) {
  if (val === undefined || !/^\d+$/.test(val)) {
    throw new Error(`参数 ${flagName} 需要一个非负整数，实际收到: ${val ?? '(空)'}`);
  }
  return Number(val);
}

function parseArgs(argv) {
  const opts = {
    maxIterations: DEFAULT_MAX_ITERATIONS,
    verifyCmd: '',
    verifyTimeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC,
    promise: 'GOAL_COMPLETE',
    allowBlocked: true,
    force: false,
    handoverPath: '',
    cwd: process.cwd(),
    goalParts: [],
  };

  let stopFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (stopFlags) {
      opts.goalParts.push(arg);
      continue;
    }
    if (arg === '--') {
      stopFlags = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--max' || arg === '--max-iterations') {
      opts.maxIterations = parseNonNegativeInt(argv[++i], arg);
      continue;
    }
    if (arg.startsWith('--max=')) {
      opts.maxIterations = parseNonNegativeInt(arg.slice('--max='.length), '--max');
      continue;
    }
    if (arg.startsWith('--max-iterations=')) {
      opts.maxIterations = parseNonNegativeInt(arg.slice('--max-iterations='.length), '--max-iterations');
      continue;
    }
    if (arg === '--verify') {
      const val = argv[++i];
      if (val === undefined) throw new Error('--verify 需要指定验收命令字符串');
      opts.verifyCmd = val;
      continue;
    }
    if (arg.startsWith('--verify=')) {
      opts.verifyCmd = arg.slice('--verify='.length);
      continue;
    }
    if (arg === '--verify-timeout') {
      opts.verifyTimeoutSec = parsePositiveInt(argv[++i], '--verify-timeout');
      continue;
    }
    if (arg.startsWith('--verify-timeout=')) {
      opts.verifyTimeoutSec = parsePositiveInt(arg.slice('--verify-timeout='.length), '--verify-timeout');
      continue;
    }
    if (arg === '--promise') {
      const val = argv[++i];
      if (!val || !val.trim()) throw new Error('--promise 需要指定非空标记名');
      opts.promise = val.trim();
      continue;
    }
    if (arg.startsWith('--promise=')) {
      const val = arg.slice('--promise='.length).trim();
      if (!val) throw new Error('--promise 需要指定非空标记名');
      opts.promise = val;
      continue;
    }
    if (arg === '--no-blocked') {
      opts.allowBlocked = false;
      continue;
    }
    if (arg === '--force') {
      opts.force = true;
      continue;
    }
    if (arg === '--handover') {
      const val = argv[++i];
      if (!val || !val.trim()) throw new Error('--handover 需要指定输出文件路径');
      opts.handoverPath = path.resolve(val.trim());
      continue;
    }
    if (arg.startsWith('--handover=')) {
      const val = arg.slice('--handover='.length).trim();
      if (!val) throw new Error('--handover 需要指定输出文件路径');
      opts.handoverPath = path.resolve(val);
      continue;
    }
    if (arg === '--cwd') {
      const val = argv[++i];
      if (!val) throw new Error('--cwd 需要指定目录路径');
      opts.cwd = path.resolve(val);
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      const val = arg.slice('--cwd='.length);
      if (!val) throw new Error('--cwd 需要指定目录路径');
      opts.cwd = path.resolve(val);
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`未知参数: ${arg}（如目标描述本身以 -- 开头，请在其前使用 -- 分隔）`);
    }
    opts.goalParts.push(arg);
  }

  return opts;
}

function main() {
  let rawArgv = process.argv.slice(2);
  if (rawArgv.includes('--args-stdin')) {
    const stdinText = fs.readFileSync(0, 'utf8').trim();
    const extraArgv = rawArgv.filter((a) => a !== '--args-stdin');
    rawArgv = [...extraArgv, ...tokenizeArgString(stdinText)];
  }

  let opts;
  try {
    opts = parseArgs(rawArgv);
  } catch (err) {
    console.error(`❌ 参数错误: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const goal = opts.goalParts.join(' ').trim();
  if (!goal) {
    console.error('❌ 请提供明确的目标描述。');
    printHelp();
    process.exit(1);
  }

  fs.mkdirSync(opts.cwd, { recursive: true });
  const info = getProjectStateInfo(opts.cwd);

  if (fs.existsSync(info.statePath) && !opts.force) {
    try {
      const existing = JSON.parse(fs.readFileSync(info.statePath, 'utf8'));
      if (existing && existing.active === true) {
        const existingGoal = existing.goal || '（无法读取）';
        const existingIter = existing.iteration ?? '?';
        console.error(`❌ 当前项目 (${info.projectRoot}) 已有活跃的 /goal 循环（第 ${existingIter} 轮，目标：${existingGoal}）。`);
        console.error('   请先运行 /cancel-goal 终止旧循环，或传入 --force 强制覆盖。');
        process.exit(1);
      }
    } catch (_) {
      // Corrupted existing state file can be safely overwritten
    }
  }

  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  const initialFingerprint = computeWorkspaceFingerprint(info.projectRoot);

  const state = {
    version: 2,
    active: true,
    token,
    goal,
    iteration: 1,
    maxIterations: opts.maxIterations,
    verifyCmd: opts.verifyCmd,
    verifyTimeoutSec: opts.verifyTimeoutSec,
    promise: opts.promise,
    allowBlocked: opts.allowBlocked,
    sessionId: null,
    projectRoot: info.projectRoot,
    cwd: info.projectRoot,
    handoverPath: opts.handoverPath || info.handoverPath,
    initialWorkspaceFingerprint: initialFingerprint,
    stagnationCount: 0,
    sameErrorCount: 0,
    history: [],
    lastFailureOutput: '',
    lastHandledTurnKey: null,
    lastHandledAtMs: 0,
    createdAt: now,
    updatedAt: now,
  };

  atomicWriteJson(info.statePath, state);

  const maxLabel = opts.maxIterations === 0 ? '无上限' : `${opts.maxIterations} 轮`;
  console.log('✅ /goal 长程循环已激活');
  console.log(`GOAL_LOOP_TOKEN=${token}`);
  console.log(`- 项目根目录: ${info.projectRoot}`);
  console.log(`- 目标: ${goal}`);
  console.log(`- 轮次上限: ${maxLabel}`);
  console.log(`- 硬验收命令: ${opts.verifyCmd || '（未设置，基于自检清单与完成标记放行）'}`);
  if (opts.verifyCmd) {
    console.log(`- 验收超时: ${opts.verifyTimeoutSec}s`);
    if (opts.verifyTimeoutSec > HOOK_TIMEOUT_SEC - 30) {
      console.log(`⚠️ 提示: --verify-timeout (${opts.verifyTimeoutSec}s) 接近或超过默认 Stop Hook 超时 (${HOOK_TIMEOUT_SEC}s)，请同步调大 Hook 配置中的 timeout。`);
    }
  }
  console.log(`- 完成标记: 末尾独立行输出 <${opts.promise}>${opts.allowBlocked ? '（真实外部阻塞可在末尾独立行输出 <GOAL_BLOCKED>原因</GOAL_BLOCKED> 熔断）' : ''}`);
  console.log(`- 状态文件: ${info.statePath}`);
  console.log('- 手动终止: 运行 /cancel-goal');
}

main();
