#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const fs = require('fs');
const path = require('path');
const {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  DEDUP_WINDOW_MS,
  safeUnlink,
  sha256,
  getProjectStateInfo,
  atomicWriteJson,
  matchesCompletion,
  matchesBlocked,
  readTailUtf8,
  fileContainsTokenChunked,
  extractLastAssistantMessageDirect,
  extractLastAssistantFromTranscript,
  runCommandWithTreeTimeout,
  computeWorkspaceFingerprint,
  writeHandoverReport,
} = require('./goal-lib.cjs');

const SAME_ERROR_CIRCUIT_BREAK_THRESHOLD = 5;

function readStdinSafe() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (_) {
    return '';
  }
}

function acquireLock(lockPath, staleMs) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (_) {}

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') return false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          safeUnlink(lockPath);
          continue;
        }
      } catch (_) {
        continue;
      }
      return false;
    }
  }
  return false;
}

function emitStopMessage(systemMessage, stderrLine) {
  if (stderrLine) {
    process.stderr.write(`${stderrLine}\n`);
  }
  process.stdout.write(JSON.stringify({ systemMessage }));
}

function normalizeMaxIterations(val) {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
    return val;
  }
  return DEFAULT_MAX_ITERATIONS;
}

function sessionMatchesToken(token, lastOutput, transcriptTail, transcriptPath) {
  if (!token) return false;
  const marker = `GOAL_LOOP_TOKEN=${token}`;
  if (lastOutput && (lastOutput.includes(marker) || lastOutput.includes(token))) {
    return true;
  }
  if (transcriptTail && (transcriptTail.includes(marker) || transcriptTail.includes(token))) {
    return true;
  }
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    return fileContainsTokenChunked(transcriptPath, token);
  }
  return false;
}

function stillOwned(statePath, expectedToken) {
  try {
    if (!fs.existsSync(statePath)) return false;
    const current = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!current || current.active !== true) return false;
    if (expectedToken && current.token !== expectedToken) return false;
    return true;
  } catch (_) {
    return false;
  }
}

async function main() {
  const stdinRaw = readStdinSafe().trim();
  let hookInput = {};
  if (stdinRaw) {
    try {
      hookInput = JSON.parse(stdinRaw);
    } catch (_) {
      hookInput = {};
    }
  }

  const cwd = hookInput.cwd ? path.resolve(hookInput.cwd) : process.cwd();
  const info = getProjectStateInfo(cwd);
  const statePath = info.statePath;

  if (!fs.existsSync(statePath)) {
    return;
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) {
      safeUnlink(statePath);
      emitStopMessage(
        '⚠️ /goal 状态文件损坏，已自动清理并放行。',
        `⚠️ /goal 状态文件损坏，已自动清理并放行: ${err.message}`
      );
    }
    return;
  }

  if (!state || state.active !== true) {
    return;
  }

  const incomingSessionId = hookInput.session_id || null;
  if (state.sessionId && incomingSessionId && state.sessionId !== incomingSessionId) {
    return;
  }

  // Prefer host-provided last_assistant_message; only read transcript tail (256KB) as fallback
  let lastOutput = extractLastAssistantMessageDirect(hookInput.last_assistant_message);
  let transcriptTail = null;
  if (!lastOutput && hookInput.transcript_path && fs.existsSync(hookInput.transcript_path)) {
    transcriptTail = readTailUtf8(hookInput.transcript_path);
    lastOutput = extractLastAssistantFromTranscript(transcriptTail);
  }

  // Exact session binding via GOAL_LOOP_TOKEN (with full chunked scan fallback on long first turns)
  if (!state.sessionId && incomingSessionId) {
    if (hookInput.transcript_path && fs.existsSync(hookInput.transcript_path)) {
      const hasToken = sessionMatchesToken(state.token, lastOutput, transcriptTail, hookInput.transcript_path);
      if (!hasToken) {
        return;
      }
    }
    state.sessionId = incomingSessionId;
  }

  // Build turn deduplication key WITHOUT state.iteration so sequential duplicate hooks match
  let transcriptSize = 0;
  if (hookInput.transcript_path) {
    try {
      transcriptSize = fs.statSync(hookInput.transcript_path).size;
    } catch (_) {}
  }
  const turnKey = sha256(`${incomingSessionId || 'no-session'}|${transcriptSize}|${lastOutput || ''}`);

  if (
    state.lastHandledTurnKey &&
    state.lastHandledTurnKey === turnKey &&
    typeof state.lastHandledAtMs === 'number' &&
    Date.now() - state.lastHandledAtMs < DEDUP_WINDOW_MS
  ) {
    return;
  }

  const verifyTimeoutSec =
    Number(state.verifyTimeoutSec) > 0 ? Number(state.verifyTimeoutSec) : DEFAULT_VERIFY_TIMEOUT_SEC;
  const lockAcquired = acquireLock(info.lockPath, (verifyTimeoutSec + 60) * 1000);
  if (!lockAcquired) {
    return;
  }

  try {
    // Re-read state under lock to prevent race with concurrent duplicate hook
    if (!fs.existsSync(statePath)) {
      return;
    }
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (_) {
      return;
    }
    if (!state || state.active !== true) {
      return;
    }
    if (
      state.lastHandledTurnKey === turnKey &&
      typeof state.lastHandledAtMs === 'number' &&
      Date.now() - state.lastHandledAtMs < DEDUP_WINDOW_MS
    ) {
      return;
    }
    if (!state.sessionId && incomingSessionId) {
      state.sessionId = incomingSessionId;
    }

    const myToken = state.token || '';

    // 1. Check <GOAL_BLOCKED> escape hatch
    if (state.allowBlocked !== false && lastOutput) {
      const blockedReason = matchesBlocked(lastOutput);
      if (blockedReason !== null) {
        if (!stillOwned(statePath, myToken)) return;
        safeUnlink(statePath);
        const msg = `⛔ /goal 检测到外部阻塞信号，已熔断退出: ${blockedReason}`;
        emitStopMessage(msg, msg);
        return;
      }
    }

    // 2. Check completion marker + optional --verify gate
    const promiseName = state.promise || 'GOAL_COMPLETE';
    let verifyFailureOutput = '';
    let verifyFailureHash = '';

    if (lastOutput && matchesCompletion(lastOutput, promiseName)) {
      const verifyCmd = (state.verifyCmd || '').trim();
      if (!verifyCmd) {
        if (!stillOwned(statePath, myToken)) return;
        safeUnlink(statePath);
        return;
      }

      const verifyCwd = state.projectRoot || info.projectRoot;
      const res = await runCommandWithTreeTimeout(verifyCmd, verifyCwd, verifyTimeoutSec);

      // Re-verify ownership after potentially long verify run (guard against /cancel-goal or --force)
      if (!stillOwned(statePath, myToken)) {
        return;
      }

      if (res.exitCode === 0 && !res.timedOut) {
        safeUnlink(statePath);
        return;
      }

      const timeoutNote = res.timedOut ? `（命令超时 > ${verifyTimeoutSec}s，已终止进程树）` : '';
      verifyFailureOutput = `退出码: ${res.exitCode ?? 'null'}${timeoutNote}\n${res.outputTail}`;
      verifyFailureHash = res.outputHash;
    }

    const currentIter = Number.isInteger(state.iteration) && state.iteration > 0 ? state.iteration : 1;
    const maxIter = normalizeMaxIterations(state.maxIterations);

    // 3. Stagnation detection:
    //    - stagnationCount tracks consecutive rounds with ZERO workspace changes (hard break at 3)
    //    - sameErrorCount tracks consecutive identical verifyFailureHash (pivot hint at 2, hard break at 5)
    const projectRoot = state.projectRoot || info.projectRoot;
    const currentFingerprint = computeWorkspaceFingerprint(projectRoot);
    const history = Array.isArray(state.history) ? state.history.slice() : [];
    const prevEntry = history.length > 0 ? history[history.length - 1] : null;
    const baselineFingerprint = prevEntry
      ? prevEntry.workspaceFingerprint
      : state.initialWorkspaceFingerprint || '';

    const noCodeProgress = Boolean(baselineFingerprint) && currentFingerprint === baselineFingerprint;
    const sameVerifyError =
      Boolean(verifyFailureHash) &&
      Boolean(prevEntry && prevEntry.verifyFailureHash) &&
      verifyFailureHash === prevEntry.verifyFailureHash;

    const stagnationCount = noCodeProgress ? (Number(state.stagnationCount) || 0) + 1 : 0;
    const sameErrorCount = sameVerifyError ? (Number(state.sameErrorCount) || 0) + 1 : 0;

    history.push({
      iteration: currentIter,
      workspaceFingerprint: currentFingerprint,
      verifyFailureHash: verifyFailureHash || '',
      timestamp: new Date().toISOString(),
    });
    const recentHistory = history.slice(-3);

    // 3a. Circuit-break at 3 consecutive zero-progress rounds (or 5 identical verify errors)
    const shouldCircuitBreak =
      stagnationCount >= 3 || sameErrorCount >= SAME_ERROR_CIRCUIT_BREAK_THRESHOLD;

    if (shouldCircuitBreak) {
      if (!stillOwned(statePath, myToken)) return;
      const handoverPath = state.handoverPath || info.handoverPath;
      const triggerReason =
        stagnationCount >= 3
          ? '连续 3 轮工作区无任何代码/文件变更进展'
          : `连续 ${sameErrorCount} 轮触发完全相同的验收失败报错指纹`;
      let handoverNote = handoverPath;
      try {
        writeHandoverReport(handoverPath, {
          projectRoot,
          goal: state.goal,
          triggerReason,
          iteration: currentIter,
          maxIterations: maxIter,
          verifyCmd: state.verifyCmd || '',
          history: recentHistory,
          lastFailureOutput: verifyFailureOutput || state.lastFailureOutput || '',
        });
      } catch (err) {
        handoverNote = `（交接报告写入失败: ${err.message}）`;
      }
      safeUnlink(statePath);
      const msg = `🛑 /goal 已自动熔断（${triggerReason}），交接报告: ${handoverNote}`;
      emitStopMessage(msg, msg);
      return;
    }

    // 4. Max iterations guardrail
    if (maxIter > 0 && currentIter >= maxIter) {
      if (!stillOwned(statePath, myToken)) return;
      safeUnlink(statePath);
      const msg = `🛑 /goal 已达到最大迭代轮次 (${maxIter})，已自动停止。`;
      emitStopMessage(msg, msg);
      return;
    }

    // 5. Advance to next iteration
    if (!stillOwned(statePath, myToken)) return;
    const nextIter = currentIter + 1;
    state.iteration = nextIter;
    state.stagnationCount = stagnationCount;
    state.sameErrorCount = sameErrorCount;
    state.history = recentHistory;
    state.lastFailureOutput = verifyFailureOutput || '';
    state.lastHandledTurnKey = turnKey;
    state.lastHandledAtMs = Date.now();
    state.updatedAt = new Date().toISOString();
    atomicWriteJson(statePath, state);

    const iterLabel = maxIter > 0 ? `第 ${nextIter}/${maxIter} 轮` : `第 ${nextIter} 轮（无上限）`;
    const needPivot = stagnationCount === 2 || sameErrorCount === 2;

    const parts = [`[Goal Loop 自动续跑 · ${iterLabel}]`, `原始目标：${state.goal}`];

    if (verifyFailureOutput) {
      parts.push(
        `\n【⚠️ 验收门禁未通过 — 已拒绝放行完成信号】\n执行验收命令 \`${state.verifyCmd}\` 失败：\n\`\`\`\n${verifyFailureOutput}\n\`\`\`\n请立即定位并修复上述失败原因，再次实测通过后再在最终回复末尾独立行输出完成标记。`
      );
    }

    if (needPivot) {
      parts.push(
        '\n【🔁 强制换思路诊断 — 已连续 2 轮无进展或重复相同报错】\n系统检测到进展停滞。若继续零进展，循环将自动熔断并生成交接报告。\n请立即停止重复之前的尝试，改为：\n1. 从头重新检查报错根因、相关文件与环境前提，列出至少 2 个与此前不同的假设；\n2. 构造最小复现或在隔离步骤中逐项排除假设，采用全新方案落地改动并实测；\n3. 仅在确认属于真实外部阻塞（缺凭证/人工授权）时才使用阻塞信号退出。'
      );
    }

    const verifyHint = state.verifyCmd
      ? `4. 结束前必须实际运行 \`${state.verifyCmd}\` 并确认退出码为 0；Stop Hook 会在放行前独立复跑该命令。`
      : '4. 结束前请逐项核验全部交付物与验收标准，确认无遗漏、无占位符、无未修错误。';

    const blockedHint =
      state.allowBlocked !== false
        ? '- 若遇到**真实外部阻塞**（如缺少 API Key/登录凭证、需人工扫码/CAPTCHA、需高危权限确认），才允许在回复最后一行独立输出阻塞标签（`GOAL_BLOCKED` 包裹具体原因）熔断停止；普通报错或测试失败绝不可使用。'
        : '- 本次目标已禁用外部阻塞熔断，请持续排查并解决遇到的问题。';

    parts.push(
      '',
      '请基于当前工作区已有文件、git 变更与工具输出继续推进，不要重复已完成的工作：',
      '1. 先检查当前剩余缺口与待办项，直接推进下一步实质性修改或验证。',
      '2. 每完成关键修改后务必实测，不能口头假设通过。',
      '3. 若仍未完全达标，继续输出阶段进展并推进；不要以“建议你接下来……”提前收尾。',
      verifyHint,
      `5. 仅当全部目标 genuinely 完成且验证通过时，在回复的**最后一行单独输出** \`<${promiseName}>\`（勿放进代码块或行内反引号）。`,
      blockedHint
    );

    const systemMessage = `🔄 /goal ${iterLabel}${state.verifyCmd ? ` | 门禁: ${state.verifyCmd}` : ''}${
      needPivot ? ' | ⚠️ 触发换思路诊断' : ''
    } | 完成后末行输出 <${promiseName}> | 随时可 /cancel-goal 终止`;

    process.stdout.write(
      JSON.stringify({
        decision: 'block',
        reason: parts.join('\n'),
        systemMessage,
      })
    );
  } finally {
    safeUnlink(info.lockPath);
  }
}

main().catch((err) => {
  process.stderr.write(`⚠️ /goal Stop Hook 内部异常，已放行以避免卡死会话: ${err && err.message ? err.message : err}\n`);
});
