// grill-and-goal-kit
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_VERIFY_TIMEOUT_SEC = 180;
const HOOK_TIMEOUT_SEC = 240;
const MAX_VERIFY_TAIL_CHARS = 2500;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const VERIFY_READ_TAIL_BYTES = 32 * 1024;
const DEDUP_WINDOW_MS = 10000;

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const arr = new Int32Array(sab);
    Atomics.wait(arr, 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if SharedArrayBuffer is unavailable
    }
  }
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

function stripBom(str) {
  if (typeof str !== 'string') return '';
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizePathCase(p) {
  if (process.platform === 'win32' && /^[a-z]:/.test(p)) {
    return p[0].toUpperCase() + p.slice(1);
  }
  return p;
}

function safeRealpath(dirPath) {
  const resolved = path.resolve(dirPath || process.cwd());
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    return normalizePathCase(real);
  } catch (_) {
    return normalizePathCase(resolved);
  }
}

function resolveProjectRoot(cwd) {
  const start = safeRealpath(cwd || process.cwd());
  let current = start;
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) {
      return safeRealpath(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return start;
    }
    current = parent;
  }
}

function getStateDir() {
  if (process.env.GOAL_LOOP_STATE_DIR && process.env.GOAL_LOOP_STATE_DIR.trim()) {
    return path.resolve(process.env.GOAL_LOOP_STATE_DIR.trim());
  }
  return path.join(os.homedir(), '.goal-loop');
}

function getProjectStateInfo(cwd) {
  const projectRoot = resolveProjectRoot(cwd);
  const hash = sha256(projectRoot);
  const stateDir = getStateDir();
  const statePath = path.join(stateDir, `${hash}.json`);
  const handoverPath = path.join(stateDir, `${hash}.handover.md`);
  const lockPath = path.join(stateDir, `${hash}.lock`);
  return { projectRoot, hash, stateDir, statePath, handoverPath, lockPath };
}

function atomicWriteText(filePath, content, opts = {}) {
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : 3;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;

  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: opts.mode || 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt === retries) {
          throw err;
        }
        sleepSync(40 * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

function atomicWriteJson(filePath, data, opts = {}) {
  atomicWriteText(filePath, JSON.stringify(data, null, 2) + '\n', opts);
}

function cleanupTempFiles(statePath) {
  const dir = path.dirname(statePath);
  const base = path.basename(statePath);
  let removed = 0;
  if (!fs.existsSync(dir)) return 0;
  const staleThresholdMs = 60 * 1000;
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(`${base}.tmp.`)) {
        const full = path.join(dir, entry);
        try {
          const st = fs.statSync(full);
          if (now - st.mtimeMs > staleThresholdMs) {
            fs.unlinkSync(full);
            removed++;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return removed;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripMarkdownCode(text) {
  if (!text || typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/);
  const out = [];
  let fence = null;
  let fencedBuffer = [];

  for (const line of lines) {
    if (!fence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (openMatch) {
        fence = { char: openMatch[1][0], len: openMatch[1].length };
        fencedBuffer = [line];
        continue;
      }
      const stripped = line.replace(/(`+)([^`\n]*?)\1/g, '');
      out.push(stripped);
    } else {
      fencedBuffer.push(line);
      const closeRe = new RegExp(`^\\s*${escapeRegex(fence.char)}{${fence.len},}\\s*$`);
      if (closeRe.test(line)) {
        fence = null;
        fencedBuffer = [];
      }
    }
  }

  // If a fence was never closed, keep its lines so an unclosed fence cannot hide trailing text
  if (fence && fencedBuffer.length > 0) {
    for (const l of fencedBuffer) {
      out.push(l.replace(/(`+)([^`\n]*?)\1/g, ''));
    }
  }

  return out.join('\n');
}

function getLastNonEmptyLine(text) {
  const cleaned = stripMarkdownCode(text);
  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function matchesCompletion(text, promiseName) {
  const lastLine = getLastNonEmptyLine(text);
  if (!lastLine) return false;
  const escaped = escapeRegex(promiseName || 'GOAL_COMPLETE');
  const directRe = new RegExp(`^<${escaped}\\s*\\/?>$`, 'i');
  const promiseRe = new RegExp(`^<promise>\\s*${escaped}\\s*<\\/promise>$`, 'i');
  return directRe.test(lastLine) || promiseRe.test(lastLine);
}

function matchesBlocked(text) {
  const lastLine = getLastNonEmptyLine(text);
  if (!lastLine) return null;

  const pairMatch = lastLine.match(
    /^<GOAL_BLOCKED(?:\s+reason=(?:"([^"]*)"|'([^']*)'))?\s*>([\s\S]*?)<\/GOAL_BLOCKED>$/i
  );
  if (pairMatch) {
    const reason = (pairMatch[3] || pairMatch[1] || pairMatch[2] || '').trim();
    return reason || '未提供具体阻塞说明';
  }

  const selfMatch = lastLine.match(
    /^<GOAL_BLOCKED\s+reason=(?:"([^"]*)"|'([^']*)')\s*\/?>$/i
  );
  if (selfMatch) {
    const reason = (selfMatch[1] || selfMatch[2] || '').trim();
    return reason || '未提供具体阻塞说明';
  }

  return null;
}

function tokenizeArgString(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!hasToken || current.endsWith('='))) {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function tailText(str, maxChars = MAX_VERIFY_TAIL_CHARS) {
  if (!str) return '';
  return str.length <= maxChars ? str : `...（已截断前部输出）...\n${str.slice(-maxChars)}`;
}

function readTailUtf8(filePath, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return '';
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8');
    }
    const start = stat.size - maxBytes;
    const buf = Buffer.alloc(maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, start);
      const text = buf.slice(0, bytesRead).toString('utf8');
      const firstNewline = text.indexOf('\n');
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return '';
  }
}

function fileContainsTokenChunked(filePath, token) {
  if (!filePath || !token || !fs.existsSync(filePath)) return false;
  const chunkSize = 256 * 1024;
  const overlap = Buffer.byteLength(token, 'utf8') + 32;
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(chunkSize);
    let pos = stat.size;
    let carry = '';
    while (pos > 0) {
      const readLen = Math.min(chunkSize, pos);
      pos -= readLen;
      const bytesRead = fs.readSync(fd, buf, 0, readLen, pos);
      const chunkStr = buf.slice(0, bytesRead).toString('utf8') + carry;
      if (chunkStr.includes(token)) {
        return true;
      }
      carry = chunkStr.slice(0, overlap);
    }
    return false;
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function extractLastAssistantMessageDirect(msg) {
  if (typeof msg === 'string') return msg;
  if (msg && typeof msg === 'object') {
    return extractTextFromContent(msg.content ?? msg.text);
  }
  return '';
}

function extractLastAssistantFromTranscript(transcriptRaw) {
  if (!transcriptRaw) return '';
  const lines = transcriptRaw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (entry.isSidechain === true) continue;
    const role = entry.role || entry.type || entry.message?.role;
    if (role !== 'assistant') continue;
    const text = extractTextFromContent(entry.message?.content ?? entry.content);
    if (text.trim()) return text;
  }
  return '';
}

function killProcessTree(pid, forceImmediatePosix = false) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch (_) {}
    try {
      process.kill(pid, 'SIGKILL');
    } catch (_) {}
  } else {
    const sig = forceImmediatePosix ? 'SIGKILL' : 'SIGTERM';
    try {
      process.kill(-pid, sig);
    } catch (_) {
      try {
        process.kill(pid, sig);
      } catch (_) {}
    }
    if (!forceImmediatePosix) {
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (_) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (_) {}
        }
      }, 1000).unref();
    }
  }
}

function normalizeFailureForHash(rawTail) {
  // Strip volatile timestamps and millisecond durations so identical failures hash stably
  return String(rawTail || '')
    .slice(-4000)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<TS>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/gi, '<DUR>');
}

function runCommandWithTreeTimeout(cmd, cwd, timeoutSec = DEFAULT_VERIFY_TIMEOUT_SEC, opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = (Number(timeoutSec) > 0 ? Number(timeoutSec) : DEFAULT_VERIFY_TIMEOUT_SEC) * 1000;
    const tailChars = Number(opts.tailChars) > 0 ? Number(opts.tailChars) : MAX_VERIFY_TAIL_CHARS;
    const tmpDir = os.tmpdir();
    const tmpOut = path.join(
      tmpDir,
      `goal-loop-cmd-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`
    );

    let outFd;
    try {
      outFd = fs.openSync(tmpOut, 'w', 0o600);
    } catch (err) {
      resolve({
        exitCode: null,
        timedOut: false,
        outputTail: `无法创建临时输出文件: ${err.message}`,
        outputHash: sha256(`open-error:${err.message}`),
      });
      return;
    }

    const isWin = process.platform === 'win32';
    let child;
    try {
      child = spawn(cmd, {
        cwd,
        shell: true,
        detached: !isWin,
        windowsHide: true,
        stdio: ['ignore', outFd, outFd],
        env: opts.env || process.env,
      });
    } catch (err) {
      try { fs.closeSync(outFd); } catch (_) {}
      safeUnlink(tmpOut);
      resolve({
        exitCode: null,
        timedOut: false,
        outputTail: `命令启动失败: ${err.message}`,
        outputHash: sha256(`spawn-error:${err.message}`),
      });
      return;
    }

    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, false);
    }, timeoutMs);
    timer.unref();

    function finish(exitCode) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      // On POSIX timeout, synchronously SIGKILL the detached process group before resolving
      // so grandchildren ignoring SIGTERM cannot outlive the hook process
      if (timedOut && !isWin && child.pid) {
        killProcessTree(child.pid, true);
      }

      try { fs.closeSync(outFd); } catch (_) {}

      let rawTail = '';
      try {
        rawTail = readTailUtf8(tmpOut, VERIFY_READ_TAIL_BYTES).trim();
      } catch (_) {}
      safeUnlink(tmpOut);

      const outputTail = tailText(rawTail || '(无输出)', tailChars);
      const normalizedForHash = `${exitCode ?? 'null'}|${timedOut ? 'TIMEOUT' : 'OK'}|${normalizeFailureForHash(rawTail)}`;
      resolve({
        exitCode: timedOut ? null : exitCode,
        timedOut,
        outputTail,
        outputHash: sha256(normalizedForHash),
      });
    }

    child.on('error', () => {
      finish(null);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

function computeWorkspaceFingerprint(projectRoot, opts = {}) {
  const ignoreRel = opts.ignorePath
    ? path.relative(projectRoot, path.resolve(opts.ignorePath)).replace(/\\/g, '/')
    : '';

  try {
    if (fs.existsSync(path.join(projectRoot, '.git'))) {
      const headRes = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      const hasHead = headRes.status === 0;
      const diffArgs = hasHead
        ? ['diff', 'HEAD', '--no-ext-diff', '--binary']
        : ['diff', '--no-ext-diff', '--binary'];
      const diffRes = spawnSync('git', diffArgs, {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      const untrackedRes = spawnSync('git', ['ls-files', '-o', '--exclude-standard', '-z'], {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });

      if (diffRes.status === 0 && untrackedRes.status === 0) {
        const hash = crypto.createHash('sha256');
        hash.update(`HEAD:${hasHead ? (headRes.stdout || '').trim() : 'NONE'}\n`);
        hash.update('DIFF:\n');
        hash.update(diffRes.stdout || '');
        hash.update('\nUNTRACKED:\n');

        const untrackedFiles = (untrackedRes.stdout || '').split('\0').filter(Boolean).sort();
        for (const rel of untrackedFiles) {
          const normRel = rel.replace(/\\/g, '/');
          if (ignoreRel && normRel === ignoreRel) continue;
          try {
            const st = fs.statSync(path.join(projectRoot, rel));
            hash.update(`${normRel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
          } catch (_) {
            hash.update(`${normRel}:?\n`);
          }
        }
        return hash.digest('hex');
      }
    }
  } catch (_) {}

  // Fallback for non-git directories: recursive walk (max depth 4, max 500 files)
  try {
    const hash = crypto.createHash('sha256');
    let count = 0;
    const MAX_FILES = 500;
    const MAX_DEPTH = 4;

    function walk(dir, depth) {
      if (depth > MAX_DEPTH || count >= MAX_FILES) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (_) {
        return;
      }
      for (const d of entries) {
        if (count >= MAX_FILES) break;
        if (d.name === '.git' || d.name === 'node_modules') continue;
        const full = path.join(dir, d.name);
        const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
        if (ignoreRel && rel === ignoreRel) continue;
        if (d.isSymbolicLink()) continue;
        if (d.isDirectory()) {
          walk(full, depth + 1);
        } else {
          count++;
          try {
            const st = fs.statSync(full);
            hash.update(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
          } catch (_) {
            hash.update(`${rel}:?\n`);
          }
        }
      }
    }

    walk(projectRoot, 0);
    return hash.digest('hex');
  } catch (_) {
    return sha256(`unavailable:${projectRoot}`);
  }
}

function safeFence(content) {
  const matches = String(content || '').match(/`{3,}/g) || [];
  let maxLen = 2;
  for (const m of matches) {
    if (m.length > maxLen) maxLen = m.length;
  }
  return '`'.repeat(maxLen + 1);
}

function writeHandoverReport(handoverPath, info) {
  const historyRows = (info.history || [])
    .map(
      (h) =>
        `| 第 ${h.iteration} 轮 | \`${(h.workspaceFingerprint || '').slice(0, 12)}\` | \`${
          h.verifyFailureHash ? h.verifyFailureHash.slice(0, 12) : '—'
        }\` | ${h.timestamp || ''} |`
    )
    .join('\n');

  const failureBody = info.lastFailureOutput || '（无验收失败日志，连续多轮未产生代码或文件变更）';
  const fence = safeFence(failureBody);

  const content = [
    '# `/goal` 熔断交接报告 (Handover Report)',
    '',
    `- **生成时间**: ${new Date().toISOString()}`,
    `- **项目根目录**: \`${info.projectRoot}\``,
    `- **原始目标**: ${info.goal}`,
    `- **触发原因**: ${info.triggerReason}`,
    `- **已执行轮次**: ${info.iteration}${info.maxIterations > 0 ? ` / ${info.maxIterations}` : ''}`,
    `- **验收命令**: ${info.verifyCmd ? `\`${info.verifyCmd}\`` : '（未配置）'}`,
    '',
    '## 最近轮次进展指纹',
    '',
    '| 轮次 | 工作区变更指纹 | 验收报错指纹 | 时间 |',
    '| :--- | :--- | :--- | :--- |',
    historyRows || '| — | — | — | — |',
    '',
    '## 最近一次失败摘要',
    '',
    `${fence}text`,
    failureBody,
    fence,
    '',
    '## 建议人工接手步骤',
    '',
    '1. 检查上方失败日志或 `git diff`，确认当前卡点是否属于环境/权限/外部依赖问题。',
    '2. 调整实现思路或缩小任务范围后，可重新运行 `/goal` 继续推进（或使用 `node scripts/goal-runner.cjs` 以全新上下文接力）。',
    '',
  ].join('\n');

  atomicWriteText(handoverPath, content);
  return handoverPath;
}

module.exports = {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  HOOK_TIMEOUT_SEC,
  MAX_VERIFY_TAIL_CHARS,
  MAX_TRANSCRIPT_TAIL_BYTES,
  DEDUP_WINDOW_MS,
  safeUnlink,
  stripBom,
  sha256,
  safeRealpath,
  resolveProjectRoot,
  getStateDir,
  getProjectStateInfo,
  atomicWriteText,
  atomicWriteJson,
  cleanupTempFiles,
  escapeRegex,
  stripMarkdownCode,
  getLastNonEmptyLine,
  matchesCompletion,
  matchesBlocked,
  tokenizeArgString,
  tailText,
  readTailUtf8,
  fileContainsTokenChunked,
  extractTextFromContent,
  extractLastAssistantMessageDirect,
  extractLastAssistantFromTranscript,
  killProcessTree,
  runCommandWithTreeTimeout,
  computeWorkspaceFingerprint,
  writeHandoverReport,
};
