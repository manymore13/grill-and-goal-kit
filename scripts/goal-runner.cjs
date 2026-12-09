#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  safeUnlink,
  getProjectStateInfo,
  atomicWriteText,
  matchesCompletion,
  matchesBlocked,
  tokenizeArgString,
  tailText,
  readTailUtf8,
  killProcessTree,
  runCommandWithTreeTimeout,
  computeWorkspaceFingerprint,
  writeHandoverReport,
} = require('../hooks/goal-lib.cjs');

const SAME_ERROR_CIRCUIT_BREAK_THRESHOLD = 5;

const SUPPORTED_HARNESSES = {
  claude: {
    bin: 'claude',
    buildArgs: (shortPrompt, model, extraArgs) => [
      ...(model ? ['--model', model] : []),
      ...extraArgs,
      '-p',
      shortPrompt,
    ],
  },
  codebuddy: {
    bin: 'codebuddy',
    buildArgs: (shortPrompt, model, extraArgs) => [
      ...(model ? ['--model', model] : []),
      ...extraArgs,
      '-p',
      shortPrompt,
    ],
  },
  agy: {
    bin: 'agy',
    buildArgs: (shortPrompt, model, extraArgs) => [
      ...(model ? ['--model', model] : []),
      ...extraArgs,
      '-p',
      shortPrompt,
    ],
  },
};

let activeChildPid = null;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (activeChildPid) {
      killProcessTree(activeChildPid, true);
    }
    process.exit(130);
  });
}

function printHelp() {
  console.log(`用法 (Usage):
  node scripts/goal-runner.cjs [选项] [--spec SPEC.md | --goal "<目标描述>"] [-- <透传给 Harness 的额外参数>]

说明:
  外部进程清新上下文循环器（Outer Ralph Loop）。每轮启动一个全新短会话，
  将完整 Prompt 写入 ~/.goal-loop/<hash>.prompt.md 并以安全单行指令触发 Harness，
  避免 Windows cmd.exe 截断/转义问题及超长过夜任务的上下文退化（Context Rot）。

选项 (Options):
  --harness <codebuddy|claude|agy>  目标 CLI Harness（默认 claude）
  --harness-bin <路径>              自定义 Harness 可执行文件或 Node 脚本路径（可用于测试/自定义路径）
  --harness-args "<参数>"           透传给 Harness 的额外参数（如 "--permission-mode acceptEdits"）
  --spec <文件>                     任务规格文件路径（如 SPEC.md）
  --goal "<文本>"                   直接指定目标描述（未提供 --spec 时必填）
  --max <N>                         最大轮次限制（默认 ${DEFAULT_MAX_ITERATIONS}，0 表示不设上限）
  --verify "<命令>"                 硬验收命令（退出码为 0 才允许放行完成）
  --verify-timeout <秒>             验收命令超时秒数（默认 ${DEFAULT_VERIFY_TIMEOUT_SEC}）
  --turn-timeout <秒>               单轮 Agent 会话超时秒数（默认 600）
  --progress <文件>                 跨轮进度文件路径（默认写入 ~/.goal-loop/<hash>.progress.md）
  --handover <文件>                 熔断交接报告输出路径（默认写入 ~/.goal-loop/<hash>.handover.md）
  --model <模型名>                  透传给 Harness 的 --model 参数
  --promise <标记名>                自定义完成标记名（默认 GOAL_COMPLETE）
  --cwd <目录>                      工作目录（默认当前目录，自动归一化到 Git 仓库根目录）
  --dry-run                         仅打印第 1 轮调用命令与 Prompt，不实际执行
  -h, --help                        显示帮助`);
}

function parseIntFlag(val, name, allowZero) {
  const re = allowZero ? /^\d+$/ : /^[1-9]\d*$/;
  if (val === undefined || !re.test(val)) {
    throw new Error(`参数 ${name} 需要${allowZero ? '非负整数' : '正整数'}，实际收到: ${val ?? '(空)'}`);
  }
  return Number(val);
}

function parseArgs(argv) {
  const opts = {
    harness: 'claude',
    harnessBin: '',
    extraArgs: [],
    specPath: '',
    goal: '',
    maxIterations: DEFAULT_MAX_ITERATIONS,
    verifyCmd: '',
    verifyTimeoutSec: DEFAULT_VERIFY_TIMEOUT_SEC,
    turnTimeoutSec: 600,
    progressPath: '',
    handoverPath: '',
    model: '',
    promise: 'GOAL_COMPLETE',
    cwd: process.cwd(),
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      opts.extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--harness' || arg.startsWith('--harness=')) {
      const raw = arg === '--harness' ? argv[++i] : arg.slice('--harness='.length);
      const val = (raw || '').toLowerCase();
      if (!SUPPORTED_HARNESSES[val]) {
        throw new Error(`--harness 仅支持 codebuddy | claude | agy，收到: ${raw ?? '(空)'}`);
      }
      opts.harness = val;
      continue;
    }
    if (arg === '--harness-bin' || arg.startsWith('--harness-bin=')) {
      const val = arg === '--harness-bin' ? argv[++i] : arg.slice('--harness-bin='.length);
      if (!val) throw new Error('--harness-bin 不能为空');
      opts.harnessBin = val.includes('/') || val.includes('\\') || /\.(cjs|mjs|js|exe|cmd|bat)$/i.test(val)
        ? path.resolve(val)
        : val;
      continue;
    }
    if (arg === '--harness-args' || arg.startsWith('--harness-args=')) {
      const val = arg === '--harness-args' ? argv[++i] : arg.slice('--harness-args='.length);
      if (val === undefined) throw new Error('--harness-args 需要参数字符串');
      opts.extraArgs.push(...tokenizeArgString(val));
      continue;
    }
    if (arg === '--spec' || arg.startsWith('--spec=')) {
      const val = arg === '--spec' ? argv[++i] : arg.slice('--spec='.length);
      if (!val) throw new Error('--spec 需要指定文件路径');
      opts.specPath = path.resolve(val);
      continue;
    }
    if (arg === '--goal' || arg.startsWith('--goal=')) {
      const val = arg === '--goal' ? argv[++i] : arg.slice('--goal='.length);
      if (!val) throw new Error('--goal 不能为空');
      opts.goal = val;
      continue;
    }
    if (arg === '--max' || arg.startsWith('--max=')) {
      const val = arg === '--max' ? argv[++i] : arg.slice('--max='.length);
      opts.maxIterations = parseIntFlag(val, '--max', true);
      continue;
    }
    if (arg === '--verify' || arg.startsWith('--verify=')) {
      const val = arg === '--verify' ? argv[++i] : arg.slice('--verify='.length);
      if (val === undefined) throw new Error('--verify 需要指定命令');
      opts.verifyCmd = val;
      continue;
    }
    if (arg === '--verify-timeout' || arg.startsWith('--verify-timeout=')) {
      const val = arg === '--verify-timeout' ? argv[++i] : arg.slice('--verify-timeout='.length);
      opts.verifyTimeoutSec = parseIntFlag(val, '--verify-timeout', false);
      continue;
    }
    if (arg === '--turn-timeout' || arg.startsWith('--turn-timeout=')) {
      const val = arg === '--turn-timeout' ? argv[++i] : arg.slice('--turn-timeout='.length);
      opts.turnTimeoutSec = parseIntFlag(val, '--turn-timeout', false);
      continue;
    }
    if (arg === '--progress' || arg.startsWith('--progress=')) {
      const val = arg === '--progress' ? argv[++i] : arg.slice('--progress='.length);
      if (!val) throw new Error('--progress 需要指定文件路径');
      opts.progressPath = path.resolve(val);
      continue;
    }
    if (arg === '--handover' || arg.startsWith('--handover=')) {
      const val = arg === '--handover' ? argv[++i] : arg.slice('--handover='.length);
      if (!val) throw new Error('--handover 需要指定文件路径');
      opts.handoverPath = path.resolve(val);
      continue;
    }
    if (arg === '--model' || arg.startsWith('--model=')) {
      const val = arg === '--model' ? argv[++i] : arg.slice('--model='.length);
      if (!val) throw new Error('--model 不能为空');
      opts.model = val;
      continue;
    }
    if (arg === '--promise' || arg.startsWith('--promise=')) {
      const raw = arg === '--promise' ? argv[++i] : arg.slice('--promise='.length);
      const val = (raw || '').trim();
      if (!val) throw new Error('--promise 不能为空');
      opts.promise = val;
      continue;
    }
    if (arg === '--cwd' || arg.startsWith('--cwd=')) {
      const val = arg === '--cwd' ? argv[++i] : arg.slice('--cwd='.length);
      if (!val) throw new Error('--cwd 需要指定目录');
      opts.cwd = path.resolve(val);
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

function buildRoundPrompt(ctx) {
  const sections = [
    `[Outer Goal Loop · 第 ${ctx.iteration}${ctx.maxIterations > 0 ? `/${ctx.maxIterations}` : ''} 轮 · 清新上下文]`,
    '',
    '## 任务目标 / 规格',
    ctx.specContent,
  ];

  if (ctx.progressContent) {
    sections.push('', '## 既有进度记录', ctx.progressContent);
  }

  if (ctx.lastFailureOutput) {
    sections.push(
      '',
      '## 上一轮验收失败摘要',
      '```text',
      ctx.lastFailureOutput,
      '```',
      '请优先定位并修复上述失败原因。'
    );
  }

  if (ctx.needPivot) {
    sections.push(
      '',
      '## 🔁 强制换思路诊断（已连续 2 轮无进展或重复相同报错）',
      '请停止重复之前的失败尝试：重新核对根因与假设，构造最小复现，采用与前两轮不同的实现策略并实测验证。若继续零进展，外部循环器将自动熔断并生成交接报告。'
    );
  }

  sections.push(
    '',
    '## 本轮执行要求',
    `1. 检查当前工作区（\`${ctx.projectRoot}\`）现状与进度记录，直接推进尚未完成的实质性工作，不要重复已完成部分。`,
    `2. 关键进展与剩余待办请同步记录到进度文件：\`${ctx.progressPath}\`。`,
    ctx.verifyCmd
      ? `3. 结束前必须实测验收命令 \`${ctx.verifyCmd}\` 且退出码为 0；外部循环器会在放行前独立复跑该命令。`
      : '3. 结束前请逐项核验全部交付物与验收标准，确保无遗漏、无占位符。',
    `4. 仅当全部目标 genuinely 完成且验证通过时，在回复的**最后一行单独输出** \`<${ctx.promise}>\`（勿放进代码块或反引号）。`,
    '5. 若遇到必须人类介入的真实外部阻塞（缺凭证/人工授权/CAPTCHA），才可在最后一行单独输出 `<GOAL_BLOCKED>原因</GOAL_BLOCKED>`。'
  );

  return sections.join('\n');
}

function runHarnessTurn(harness, harnessBin, args, cwd, timeoutSec) {
  return new Promise((resolve) => {
    const tmpOut = path.join(
      os.tmpdir(),
      `goal-runner-turn-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`
    );
    let outFd;
    try {
      outFd = fs.openSync(tmpOut, 'w', 0o600);
    } catch (err) {
      resolve({ exitCode: null, timedOut: false, output: `无法创建临时日志: ${err.message}` });
      return;
    }

    const bin = harnessBin || SUPPORTED_HARNESSES[harness].bin;
    const isNodeScript = /\.(cjs|mjs|js)$/i.test(bin);
    const spawnCmd = isNodeScript ? process.execPath : bin;
    const spawnArgs = isNodeScript ? [bin, ...args] : args;
    const isWin = process.platform === 'win32';
    // Only use shell on Windows for non-.exe shims (e.g., .cmd); the short prompt has zero shell metacharacters
    const useShell = isWin && !isNodeScript && !bin.toLowerCase().endsWith('.exe');

    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        shell: useShell,
        detached: !isWin,
        windowsHide: true,
        stdio: ['ignore', outFd, outFd],
      });
    } catch (err) {
      try { fs.closeSync(outFd); } catch (_) {}
      safeUnlink(tmpOut);
      resolve({ exitCode: null, timedOut: false, output: `Harness 启动失败 (${spawnCmd}): ${err.message}` });
      return;
    }

    activeChildPid = child.pid;
    let timedOut = false;
    let settled = false;
    let spawnErrMsg = '';

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, false);
    }, timeoutSec * 1000);
    timer.unref();

    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildPid = null;

      if (timedOut && !isWin && child.pid) {
        killProcessTree(child.pid, true);
      }

      try { fs.closeSync(outFd); } catch (_) {}
      let output = '';
      try {
        output = readTailUtf8(tmpOut, 256 * 1024);
      } catch (_) {}
      safeUnlink(tmpOut);
      if (spawnErrMsg && !output) {
        output = `Harness 执行失败 (${spawnCmd}): ${spawnErrMsg}`;
      }
      resolve({ exitCode: timedOut ? null : code, timedOut, output });
    }

    child.on('error', (err) => {
      spawnErrMsg = err && err.message ? err.message : String(err);
      finish(null);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

function appendProgress(progressPath, line) {
  const existing = fs.existsSync(progressPath) ? fs.readFileSync(progressPath, 'utf8') : '# Goal Runner 进度日志\n\n';
  atomicWriteText(progressPath, `${existing.trimEnd()}\n${line}\n`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ 参数错误: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.specPath && !opts.goal) {
    console.error('❌ 请通过 --spec <文件> 或 --goal "<目标>" 提供任务说明。');
    printHelp();
    process.exitCode = 1;
    return;
  }

  let specContent = opts.goal;
  if (opts.specPath) {
    if (!fs.existsSync(opts.specPath)) {
      console.error(`❌ 指定的 --spec 文件不存在: ${opts.specPath}`);
      process.exitCode = 1;
      return;
    }
    const fileText = fs.readFileSync(opts.specPath, 'utf8').trim();
    if (!fileText) {
      console.error(`❌ 指定的 --spec 文件为空: ${opts.specPath}`);
      process.exitCode = 1;
      return;
    }
    specContent = opts.goal ? `${opts.goal}\n\n${fileText}` : fileText;
  }

  if (!fs.existsSync(opts.cwd)) {
    console.error(`❌ 指定的 --cwd 目录不存在: ${opts.cwd}`);
    process.exitCode = 1;
    return;
  }

  const info = getProjectStateInfo(opts.cwd);
  const projectRoot = info.projectRoot;
  const progressPath = opts.progressPath || path.join(info.stateDir, `${info.hash}.progress.md`);
  const handoverPath = opts.handoverPath || info.handoverPath;
  const promptPath = path.join(info.stateDir, `${info.hash}.prompt.md`);
  const goalLabel = opts.goal || (opts.specPath ? `SPEC: ${path.basename(opts.specPath)}` : 'Outer Goal Loop');

  const promptPosix = promptPath.replace(/\\/g, '/');
  // Single-line, zero-metacharacter dispatch instruction safe for Windows cmd.exe and POSIX alike
  const shortDispatchPrompt = `Read and execute all instructions in the prompt file: ${promptPosix}`;

  const round1Prompt = buildRoundPrompt({
    iteration: 1,
    maxIterations: opts.maxIterations,
    specContent,
    progressContent: fs.existsSync(progressPath) ? readTailUtf8(progressPath, 16 * 1024).trim() : '',
    lastFailureOutput: '',
    needPivot: false,
    projectRoot,
    progressPath,
    verifyCmd: opts.verifyCmd,
    promise: opts.promise,
  });

  if (opts.dryRun) {
    const bin = opts.harnessBin || SUPPORTED_HARNESSES[opts.harness].bin;
    const args = SUPPORTED_HARNESSES[opts.harness].buildArgs(shortDispatchPrompt, opts.model, opts.extraArgs);
    console.log('[DRY-RUN] Outer Goal Runner 配置预览:');
    console.log(`- Harness: ${opts.harness} (${bin})`);
    console.log(`- 参数: ${JSON.stringify(args)}`);
    console.log(`- 项目根目录: ${projectRoot}`);
    console.log(`- 最大轮次: ${opts.maxIterations === 0 ? '无上限' : opts.maxIterations}`);
    console.log(`- 验收命令: ${opts.verifyCmd || '（未设置）'}`);
    console.log(`- Prompt 文件: ${promptPath}`);
    console.log(`- 进度文件: ${progressPath}`);
    console.log(`- 交接报告: ${handoverPath}`);
    console.log('\n--- 第 1 轮 Prompt 内容预览 ---\n');
    console.log(round1Prompt);
    return;
  }

  const fpOpts = { ignorePath: progressPath };
  let prevFingerprint = computeWorkspaceFingerprint(projectRoot, fpOpts);
  let prevVerifyHash = '';
  let lastFailureOutput = '';
  let stagnationCount = 0;
  let sameErrorCount = 0;
  const history = [];

  for (let iteration = 1; opts.maxIterations === 0 || iteration <= opts.maxIterations; iteration++) {
    const progressContent = fs.existsSync(progressPath) ? readTailUtf8(progressPath, 16 * 1024).trim() : '';
    const prompt = buildRoundPrompt({
      iteration,
      maxIterations: opts.maxIterations,
      specContent,
      progressContent,
      lastFailureOutput,
      needPivot: stagnationCount === 2 || sameErrorCount === 2,
      projectRoot,
      progressPath,
      verifyCmd: opts.verifyCmd,
      promise: opts.promise,
    });

    // Write full multiline prompt to file so Windows cmd.exe never truncates or interprets metacharacters
    atomicWriteText(promptPath, prompt, { mode: 0o600 });

    const args = SUPPORTED_HARNESSES[opts.harness].buildArgs(shortDispatchPrompt, opts.model, opts.extraArgs);
    console.log(`\n🔄 [Outer Loop] 启动第 ${iteration}${opts.maxIterations > 0 ? `/${opts.maxIterations}` : ''} 轮 (${opts.harness})...`);

    const turn = await runHarnessTurn(opts.harness, opts.harnessBin, args, projectRoot, opts.turnTimeoutSec);
    if (turn.timedOut) {
      console.error(`⚠️ [Outer Loop] 第 ${iteration} 轮会话超时 (> ${opts.turnTimeoutSec}s)，已终止进程树。`);
    }

    const blockedReason = matchesBlocked(turn.output);
    if (blockedReason !== null) {
      appendProgress(progressPath, `- [第 ${iteration} 轮] ⛔ 外部阻塞熔断: ${blockedReason}`);
      console.error(`⛔ [Outer Loop] 检测到外部阻塞信号，已退出: ${blockedReason}`);
      process.exitCode = 2;
      return;
    }

    let verifyFailureHash = '';
    let roundFailureOutput = '';

    if (matchesCompletion(turn.output, opts.promise)) {
      if (!opts.verifyCmd.trim()) {
        appendProgress(progressPath, `- [第 ${iteration} 轮] ✅ 检测到 <${opts.promise}>，任务完成。`);
        console.log(`✅ [Outer Loop] 第 ${iteration} 轮达成目标并放行。`);
        return;
      }

      console.log(`🔍 [Outer Loop] 检测到 <${opts.promise}>，正在执行硬验收: ${opts.verifyCmd}`);
      const verifyRes = await runCommandWithTreeTimeout(opts.verifyCmd, projectRoot, opts.verifyTimeoutSec);
      if (verifyRes.exitCode === 0 && !verifyRes.timedOut) {
        appendProgress(progressPath, `- [第 ${iteration} 轮] ✅ 硬验收通过 (${opts.verifyCmd})，任务完成。`);
        console.log(`✅ [Outer Loop] 第 ${iteration} 轮硬验收通过，任务完成！`);
        return;
      }

      const timeoutNote = verifyRes.timedOut ? `（命令超时 > ${opts.verifyTimeoutSec}s）` : '';
      roundFailureOutput = `退出码: ${verifyRes.exitCode ?? 'null'}${timeoutNote}\n${verifyRes.outputTail}`;
      verifyFailureHash = verifyRes.outputHash;
      console.error(`❌ [Outer Loop] 第 ${iteration} 轮验收未通过，继续下一轮修复。`);
    } else if (turn.exitCode !== 0) {
      roundFailureOutput = `Harness CLI 退出码 ${turn.exitCode ?? 'null'}:\n${tailText(turn.output.trim() || '(无输出)', 1500)}`;
    }

    lastFailureOutput = roundFailureOutput;

    const currentFingerprint = computeWorkspaceFingerprint(projectRoot, fpOpts);
    const noCodeProgress = currentFingerprint === prevFingerprint;
    const sameVerifyError = Boolean(verifyFailureHash) && verifyFailureHash === prevVerifyHash;
    stagnationCount = noCodeProgress ? stagnationCount + 1 : 0;
    sameErrorCount = sameVerifyError ? sameErrorCount + 1 : 0;

    history.push({
      iteration,
      workspaceFingerprint: currentFingerprint,
      verifyFailureHash,
      timestamp: new Date().toISOString(),
    });
    const recentHistory = history.slice(-3);

    appendProgress(
      progressPath,
      `- [第 ${iteration} 轮] 未完成（stagnation=${stagnationCount}，sameErr=${sameErrorCount}，fp=${currentFingerprint.slice(0, 8)}${
        verifyFailureHash ? `，err=${verifyFailureHash.slice(0, 8)}` : ''
      }）`
    );

    if (stagnationCount >= 3 || sameErrorCount >= SAME_ERROR_CIRCUIT_BREAK_THRESHOLD) {
      const triggerReason =
        stagnationCount >= 3
          ? '连续 3 轮工作区无任何代码/文件变更进展'
          : `连续 ${sameErrorCount} 轮触发完全相同的验收失败报错指纹`;
      writeHandoverReport(handoverPath, {
        projectRoot,
        goal: goalLabel,
        triggerReason,
        iteration,
        maxIterations: opts.maxIterations,
        verifyCmd: opts.verifyCmd,
        history: recentHistory,
        lastFailureOutput,
      });
      console.error(`🛑 [Outer Loop] 自动熔断（${triggerReason}），交接报告已写入: ${handoverPath}`);
      process.exitCode = 3;
      return;
    }

    prevFingerprint = currentFingerprint;
    prevVerifyHash = verifyFailureHash;
  }

  writeHandoverReport(handoverPath, {
    projectRoot,
    goal: goalLabel,
    triggerReason: `达到最大迭代轮次 (${opts.maxIterations})`,
    iteration: opts.maxIterations,
    maxIterations: opts.maxIterations,
    verifyCmd: opts.verifyCmd,
    history: history.slice(-3),
    lastFailureOutput,
  });
  console.error(`🛑 [Outer Loop] 已达到最大轮次 (${opts.maxIterations})，交接报告已写入: ${handoverPath}`);
  process.exitCode = 4;
}

main().catch((err) => {
  console.error(`❌ [Outer Loop] 未预期异常: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
