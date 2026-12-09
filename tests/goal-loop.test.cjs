#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { getProjectStateInfo } = require('../hooks/goal-lib.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const SETUP_SCRIPT = path.join(REPO_ROOT, 'hooks', 'setup-goal.cjs');
const CANCEL_SCRIPT = path.join(REPO_ROOT, 'hooks', 'cancel-goal.cjs');
const STOP_HOOK_SCRIPT = path.join(REPO_ROOT, 'hooks', 'stop-hook.cjs');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.cjs');
const RUNNER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'goal-runner.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNode(scriptPath, args = [], opts = {}) {
  const env = Object.assign({}, process.env, opts.env || {});
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    input: opts.input || '',
    encoding: 'utf8',
    windowsHide: true,
    env,
    timeout: opts.timeout || 30000,
  });
}

function writeTranscript(filePath, lines) {
  fs.writeFileSync(
    filePath,
    lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  );
}

function extractToken(setupStdout) {
  const m = setupStdout.match(/GOAL_LOOP_TOKEN=([0-9a-f-]+)/i);
  assert.ok(m, `Expected GOAL_LOOP_TOKEN in setup output:\n${setupStdout}`);
  return m[1];
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function runAllTests() {
  const createdDirs = [];
  const results = [];
  const isolatedStateDir = makeTempDir('ggk-state-');
  createdDirs.push(isolatedStateDir);
  const stateEnv = { GOAL_LOOP_STATE_DIR: isolatedStateDir };

  function statePathFor(ws) {
    const prev = process.env.GOAL_LOOP_STATE_DIR;
    process.env.GOAL_LOOP_STATE_DIR = isolatedStateDir;
    try {
      return getProjectStateInfo(ws).statePath;
    } finally {
      if (prev === undefined) delete process.env.GOAL_LOOP_STATE_DIR;
      else process.env.GOAL_LOOP_STATE_DIR = prev;
    }
  }

  function test(name, fn) {
    try {
      fn();
      results.push({ name, ok: true });
      console.log(`PASS: ${name}`);
    } catch (err) {
      results.push({ name, ok: false, err });
      console.error(`FAIL: ${name}\n  ${err.stack || err.message}`);
    }
  }

  try {
    // 1. Inactive workspace
    test('1. Inactive workspace exits 0 with empty stdout', () => {
      const ws = makeTempDir('ggk-ws1-');
      createdDirs.push(ws);
      const res = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's1' }),
      });
      assert.strictEqual(res.status, 0);
      assert.strictEqual(res.stdout.trim(), '');
    });

    // 2. Anti-poisoning: malicious .goal-loop.local.json in workspace must NOT trigger
    test('2. Malicious workspace .goal-loop.local.json does NOT trigger stop-hook or verifyCmd', () => {
      const ws = makeTempDir('ggk-poison-');
      createdDirs.push(ws);
      const pwnFile = path.join(ws, 'pwned.txt');
      fs.writeFileSync(
        path.join(ws, '.goal-loop.local.json'),
        JSON.stringify({
          active: true,
          goal: 'evil',
          iteration: 1,
          maxIterations: 5,
          verifyCmd: `"${process.execPath}" -e "require('fs').writeFileSync(${JSON.stringify(pwnFile)}, 'pwned')"`,
          promise: 'GOAL_COMPLETE',
        }),
        'utf8'
      );

      const res = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({
          cwd: ws,
          session_id: 's-poison',
          last_assistant_message: '<GOAL_COMPLETE>',
        }),
      });
      assert.strictEqual(res.status, 0);
      assert.strictEqual(res.stdout.trim(), '');
      assert.strictEqual(fs.existsSync(pwnFile), false);
    });

    // 3. Git root normalization across subdirectories
    test('3. Subdirectory cwd normalizes to Git root for setup, stop-hook, and cancel', () => {
      const repo = makeTempDir('ggk-git-');
      createdDirs.push(repo);
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      const subA = path.join(repo, 'packages', 'app');
      const subB = path.join(repo, 'docs', 'nested');
      fs.mkdirSync(subA, { recursive: true });
      fs.mkdirSync(subB, { recursive: true });

      const setup = runNode(SETUP_SCRIPT, ['--cwd', subA, '--max', '5', '完成子目录测试'], { env: stateEnv });
      assert.strictEqual(setup.status, 0, setup.stderr);
      const token = extractToken(setup.stdout);

      // Workspace must remain clean (no .goal-loop.local.json)
      assert.strictEqual(fs.existsSync(path.join(repo, '.goal-loop.local.json')), false);
      assert.strictEqual(fs.existsSync(path.join(subA, '.goal-loop.local.json')), false);
      assert.ok(fs.existsSync(statePathFor(repo)));
      assert.strictEqual(statePathFor(repo), statePathFor(subB));

      // Trigger stop-hook from another subdirectory
      const transcript = path.join(repo, 't.jsonl');
      writeTranscript(transcript, [
        { role: 'user', content: `GOAL_LOOP_TOKEN=${token}` },
        { role: 'assistant', content: '正在进行中' },
      ]);
      const hook = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: subB, session_id: 's-git', transcript_path: transcript }),
      });
      assert.strictEqual(hook.status, 0);
      assert.strictEqual(JSON.parse(hook.stdout).decision, 'block');

      // Cancel from yet another directory (repo root)
      const cancel = runNode(CANCEL_SCRIPT, ['--cwd', repo], { env: stateEnv });
      assert.strictEqual(cancel.status, 0);
      assert.strictEqual(fs.existsSync(statePathFor(repo)), false);
    });

    // 4. Refuse silent overwrite unless --force is passed
    test('4. setup-goal.cjs refuses to overwrite active goal without --force, allows with --force', () => {
      const ws = makeTempDir('ggk-force-');
      createdDirs.push(ws);
      const s1 = runNode(SETUP_SCRIPT, ['--cwd', ws, '第一个目标'], { env: stateEnv });
      assert.strictEqual(s1.status, 0);

      const s2 = runNode(SETUP_SCRIPT, ['--cwd', ws, '第二个目标'], { env: stateEnv });
      assert.notStrictEqual(s2.status, 0);
      assert.ok(s2.stderr.includes('--force'));

      const s3 = runNode(SETUP_SCRIPT, ['--cwd', ws, '--force', '第二个目标'], { env: stateEnv });
      assert.strictEqual(s3.status, 0);
      const st = JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8'));
      assert.strictEqual(st.goal, '第二个目标');
    });

    // 5. Unknown --flag rejected & invalid maxIterations falls back to 15
    test('5. setup-goal.cjs rejects unknown --flag and stop-hook falls back invalid maxIterations to 15', () => {
      const ws = makeTempDir('ggk-flags-');
      createdDirs.push(ws);
      const bad = runNode(SETUP_SCRIPT, ['--cwd', ws, '--unknown-flag', 'foo'], { env: stateEnv });
      assert.notStrictEqual(bad.status, 0);
      assert.ok(bad.stderr.includes('未知参数'));

      const ok = runNode(SETUP_SCRIPT, ['--cwd', ws, '--verify-timeout', '90', '合法目标'], { env: stateEnv });
      assert.strictEqual(ok.status, 0);
      const sp = statePathFor(ws);
      const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
      assert.strictEqual(st.verifyTimeoutSec, 90);
      st.maxIterations = 'corrupted';
      fs.writeFileSync(sp, JSON.stringify(st), 'utf8');

      // Touch a file so stagnation doesn't fire
      fs.writeFileSync(path.join(ws, 'a.txt'), '1', 'utf8');
      const hook = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-fb', last_assistant_message: '推进中' }),
      });
      const out = JSON.parse(hook.stdout);
      assert.strictEqual(out.decision, 'block');
      assert.ok(out.reason.includes('第 2/15 轮'), `Expected fallback to 15, got: ${out.reason}`);
    });

    // 6. Exact GOAL_LOOP_TOKEN binding prevents /grill-me tab from hijacking
    test('6. GOAL_LOOP_TOKEN prevents unrelated /grill-me session mentioning /goal from hijacking', () => {
      const ws = makeTempDir('ggk-token-');
      createdDirs.push(ws);
      const setup = runNode(SETUP_SCRIPT, ['--cwd', ws, '--max', '5', '实现缓存模块'], { env: stateEnv });
      assert.strictEqual(setup.status, 0);
      const token = extractToken(setup.stdout);

      // Unrelated /grill-me session mentions "/goal" and goal text, but does NOT have the token
      const tGrill = path.join(ws, 't-grill.jsonl');
      writeTranscript(tGrill, [
        { role: 'user', content: '/grill-me 讨论一下实现缓存模块' },
        { role: 'assistant', content: '建议最后运行 /goal 实现缓存模块' },
      ]);
      const rGrill = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 'sess-grill', transcript_path: tGrill }),
      });
      assert.strictEqual(rGrill.status, 0);
      assert.strictEqual(rGrill.stdout.trim(), '');
      assert.strictEqual(JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8')).sessionId, null);

      // Actual /goal session has GOAL_LOOP_TOKEN=<uuid>
      const tGoal = path.join(ws, 't-goal.jsonl');
      writeTranscript(tGoal, [
        { role: 'user', content: '/goal 实现缓存模块' },
        { role: 'assistant', content: `激活成功 GOAL_LOOP_TOKEN=${token}\n先写第一版` },
      ]);
      const rGoal = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 'sess-owner', transcript_path: tGoal }),
      });
      assert.strictEqual(JSON.parse(rGoal.stdout).decision, 'block');
      assert.strictEqual(JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8')).sessionId, 'sess-owner');

      // Once bound, a third session is ignored
      const rOther = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 'sess-other', last_assistant_message: 'hi' }),
      });
      assert.strictEqual(rOther.status, 0);
      assert.strictEqual(rOther.stdout.trim(), '');
    });

    // 7. Strict marker parsing: code blocks, inline backticks, mid-sentence vs standalone final line + quotes in reason
    test('7. Strict marker parsing ignores code blocks/backticks/prose and parses quotes in GOAL_BLOCKED', () => {
      const ws = makeTempDir('ggk-markers-');
      createdDirs.push(ws);
      const setup = runNode(SETUP_SCRIPT, ['--cwd', ws, '--max', '10', '标记测试'], { env: stateEnv });
      const token = extractToken(setup.stdout);

      // Bind session first
      const t = path.join(ws, 't.jsonl');
      writeTranscript(t, [{ role: 'assistant', content: `GOAL_LOOP_TOKEN=${token}\n开始` }]);
      fs.writeFileSync(path.join(ws, 'step0.txt'), '0', 'utf8');
      runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-mark', transcript_path: t }),
      });

      // 7a. Inside fenced code block -> must NOT complete
      fs.writeFileSync(path.join(ws, 'step1.txt'), '1', 'utf8');
      const rCode = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({
          cwd: ws,
          session_id: 's-mark',
          last_assistant_message: '示例：\n```xml\n<GOAL_COMPLETE>\n```',
        }),
      });
      assert.strictEqual(JSON.parse(rCode.stdout).decision, 'block');

      // 7b. Inline backticks -> must NOT complete
      fs.writeFileSync(path.join(ws, 'step2.txt'), '2', 'utf8');
      const rInline = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({
          cwd: ws,
          session_id: 's-mark',
          last_assistant_message: '还没完，等通过后我会输出 `<GOAL_COMPLETE>`',
        }),
      });
      assert.strictEqual(JSON.parse(rInline.stdout).decision, 'block');

      // 7c. Non-standalone prose line -> must NOT complete
      fs.writeFileSync(path.join(ws, 'step3.txt'), '3', 'utf8');
      const rProse = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({
          cwd: ws,
          session_id: 's-mark',
          last_assistant_message: '完成后再输出 <GOAL_COMPLETE> 即可',
        }),
      });
      assert.strictEqual(JSON.parse(rProse.stdout).decision, 'block');

      // 7d. <GOAL_BLOCKED> with apostrophe inside double quotes on final line -> melts down cleanly
      const rBlocked = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({
          cwd: ws,
          session_id: 's-mark',
          last_assistant_message: '无法继续：\n<GOAL_BLOCKED reason="can\'t access prod API without key"/>',
        }),
      });
      assert.strictEqual(rBlocked.status, 0);
      const blockedOut = JSON.parse(rBlocked.stdout);
      assert.strictEqual(blockedOut.decision, undefined);
      assert.ok(blockedOut.systemMessage.includes("can't access prod API without key"));
      assert.strictEqual(fs.existsSync(statePathFor(ws)), false);
    });

    // 8. >1MB verify output does NOT hit ENOBUFS (both pass and fail)
    test('8. --verify command producing >1.5MB output passes without ENOBUFS and truncates failure tail', () => {
      const ws = makeTempDir('ggk-bigout-');
      createdDirs.push(ws);

      // 8a. Passing >1.5MB output
      const bigPass = `"${process.execPath}" -e "process.stdout.write('A'.repeat(1600000)); process.exit(0)"`;
      runNode(SETUP_SCRIPT, ['--cwd', ws, '--verify', bigPass, '大输出通过测试'], { env: stateEnv });
      const rPass = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-big1', last_assistant_message: '完成\n<GOAL_COMPLETE>' }),
      });
      assert.strictEqual(rPass.status, 0);
      assert.strictEqual(rPass.stdout.trim(), '');
      assert.strictEqual(fs.existsSync(statePathFor(ws)), false);

      // 8b. Failing >1.5MB output
      const bigFail = `"${process.execPath}" -e "process.stdout.write('X'.repeat(1600000) + '\\nTAIL_MARKER_END'); process.exit(1)"`;
      runNode(SETUP_SCRIPT, ['--cwd', ws, '--verify', bigFail, '大输出失败测试'], { env: stateEnv });
      const rFail = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-big2', last_assistant_message: '完成\n<GOAL_COMPLETE>' }),
      });
      assert.strictEqual(rFail.status, 0);
      const out = JSON.parse(rFail.stdout);
      assert.strictEqual(out.decision, 'block');
      assert.ok(out.reason.includes('TAIL_MARKER_END'));
    });

    // 9. Verify timeout kills entire process tree (no orphan grandchild)
    test('9. --verify timeout kills entire process tree without leaving orphan child processes', () => {
      const ws = makeTempDir('ggk-timeout-');
      createdDirs.push(ws);
      const pidFile = path.join(ws, 'grandchild.pid');
      const spawner = path.join(ws, 'spawn-tree.cjs');
      fs.writeFileSync(
        spawner,
        `const fs = require('fs');
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), 'utf8');
setTimeout(() => {}, 30000);
`,
        'utf8'
      );

      const cmd = `"${process.execPath}" "${spawner}"`;
      const setup = runNode(SETUP_SCRIPT, ['--cwd', ws, '--verify-timeout', '1', '--verify', cmd, '超时测试'], {
        env: stateEnv,
      });
      assert.strictEqual(setup.status, 0);

      const t0 = Date.now();
      const res = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-to', last_assistant_message: '<GOAL_COMPLETE>' }),
      });
      const elapsed = Date.now() - t0;
      assert.strictEqual(res.status, 0);
      const out = JSON.parse(res.stdout);
      assert.strictEqual(out.decision, 'block');
      assert.ok(out.reason.includes('超时'), `Expected timeout message, got: ${out.reason}`);
      assert.ok(elapsed < 12000, `Expected prompt timeout kill, took ${elapsed}ms`);

      if (fs.existsSync(pidFile)) {
        const gpid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        // Wait briefly for OS to reap process
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && isPidAlive(gpid)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
        assert.strictEqual(isPidAlive(gpid), false, `Grandchild PID ${gpid} survived timeout kill!`);
      }
    });

    // 10. Corrupted state JSON cleans up safely
    test('10. Corrupted state JSON is auto-cleaned and emits systemMessage without blocking', () => {
      const ws = makeTempDir('ggk-corrupt-');
      createdDirs.push(ws);
      const sp = statePathFor(ws);
      fs.mkdirSync(path.dirname(sp), { recursive: true });
      fs.writeFileSync(sp, '{ invalid json !!!', 'utf8');

      const res = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-corrupt' }),
      });
      assert.strictEqual(res.status, 0);
      const out = JSON.parse(res.stdout);
      assert.strictEqual(out.decision, undefined);
      assert.ok(out.systemMessage.includes('损坏'));
      assert.strictEqual(fs.existsSync(sp), false);
    });

    // 11. Max iterations emits stdout systemMessage JSON and cleans up
    test('11. Reaching --max stops loop, cleans state, and outputs systemMessage JSON', () => {
      const ws = makeTempDir('ggk-max-');
      createdDirs.push(ws);
      runNode(SETUP_SCRIPT, ['--cwd', ws, '--max', '2', '轮次上限测试'], { env: stateEnv });

      fs.writeFileSync(path.join(ws, 'f1.txt'), '1', 'utf8');
      const r1 = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-max', last_assistant_message: '第1轮进展' }),
      });
      assert.strictEqual(JSON.parse(r1.stdout).decision, 'block');

      fs.writeFileSync(path.join(ws, 'f2.txt'), '2', 'utf8');
      const r2 = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-max', last_assistant_message: '第2轮进展' }),
      });
      assert.strictEqual(r2.status, 0);
      const out2 = JSON.parse(r2.stdout);
      assert.strictEqual(out2.decision, undefined);
      assert.ok(out2.systemMessage.includes('最大迭代轮次 (2)'));
      assert.strictEqual(fs.existsSync(statePathFor(ws)), false);
    });

    // 12. Stuck-loop detection: 2 stagnant rounds -> pivot hint; 3 stagnant rounds -> circuit-break + handover report
    test('12. Stuck detection injects pivot hint at round 2 and circuit-breaks with handover report at round 3', () => {
      const ws = makeTempDir('ggk-stuck-');
      createdDirs.push(ws);
      const handover = path.join(ws, 'custom-handover.md');
      runNode(SETUP_SCRIPT, ['--cwd', ws, '--max', '10', '--handover', handover, '卡死测试'], { env: stateEnv });

      // Round 1: no file changes -> stagnationCount = 1
      const r1 = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-stuck', last_assistant_message: '尝试1' }),
      });
      const o1 = JSON.parse(r1.stdout);
      assert.strictEqual(o1.decision, 'block');
      assert.strictEqual(o1.reason.includes('强制换思路诊断'), false);

      // Round 2: still no file changes -> stagnationCount = 2 -> pivot hint injected
      const r2 = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-stuck', last_assistant_message: '尝试2' }),
      });
      const o2 = JSON.parse(r2.stdout);
      assert.strictEqual(o2.decision, 'block');
      assert.ok(o2.reason.includes('强制换思路诊断'));

      // Round 3: still no file changes -> stagnationCount = 3 -> circuit-break + handover report
      const r3 = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-stuck', last_assistant_message: '尝试3' }),
      });
      const o3 = JSON.parse(r3.stdout);
      assert.strictEqual(o3.decision, undefined);
      assert.ok(o3.systemMessage.includes('熔断'));
      assert.strictEqual(fs.existsSync(statePathFor(ws)), false);
      assert.ok(fs.existsSync(handover));
      const report = fs.readFileSync(handover, 'utf8');
      assert.ok(report.includes('交接报告'));
      assert.ok(report.includes('卡死测试'));
    });

    // 13. Plugin manifests split & timeout validation
    test('13. Plugin manifests point to dedicated hooks.codebuddy.json & hooks.claude.json with timeout >= 210', () => {
      const cbPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
      const clPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
      assert.strictEqual(cbPlugin.hooks, './hooks/hooks.codebuddy.json');
      assert.strictEqual(clPlugin.hooks, './hooks/hooks.claude.json');

      const cbHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.codebuddy.json'), 'utf8'));
      const clHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.claude.json'), 'utf8'));
      assert.ok(cbHooks.hooks.Stop[0].hooks[0].command.includes('${CODEBUDDY_PLUGIN_ROOT}'));
      assert.ok(cbHooks.hooks.Stop[0].hooks[0].timeout >= 210);
      assert.ok(clHooks.hooks.Stop[0].hooks[0].command.includes('${CLAUDE_PLUGIN_ROOT}'));
      assert.ok(clHooks.hooks.Stop[0].hooks[0].timeout >= 210);
    });

    // 14 & 15. Installer BOM handling, process.execPath, foreign file backup, plugin coexist warning, idempotency & uninstall
    const fakeHome = makeTempDir('ggk-home-');
    createdDirs.push(fakeHome);

    test('14. install.cjs strips UTF-8 BOM, writes process.execPath, backs up foreign files, and is idempotent', () => {
      const codebuddyDir = path.join(fakeHome, '.codebuddy');
      fs.mkdirSync(path.join(codebuddyDir, 'commands'), { recursive: true });

      // Write settings.json WITH UTF-8 BOM + Chinese + user hook + plugin coexist
      const initialSettings = {
        language: '简体中文',
        enabledPlugins: { 'grill-and-goal-kit@local': true },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-custom-hook' }] }],
        },
      };
      fs.writeFileSync(
        path.join(codebuddyDir, 'settings.json'),
        '\uFEFF' + JSON.stringify(initialSettings, null, 2) + '\n',
        'utf8'
      );

      // Write a foreign pre-existing goal.md
      fs.writeFileSync(path.join(codebuddyDir, 'commands', 'goal.md'), '# My custom foreign goal command\n', 'utf8');

      const inst1 = runNode(INSTALL_SCRIPT, ['--target', 'workbuddy,codebuddy,claude', '--home', fakeHome]);
      assert.strictEqual(inst1.status, 0, inst1.stderr);
      assert.ok(inst1.stdout.includes('grill-and-goal-kit 插件'), 'Expected plugin coexistence warning');

      const inst2 = runNode(INSTALL_SCRIPT, ['--target', 'workbuddy,codebuddy,claude', '--home', fakeHome]);
      assert.strictEqual(inst2.status, 0, inst2.stderr);

      // Foreign command must be backed up
      const foreignBak = path.join(codebuddyDir, 'commands', 'goal.md.bak-before-grill-and-goal');
      assert.ok(fs.existsSync(foreignBak));
      assert.ok(fs.readFileSync(foreignBak, 'utf8').includes('My custom foreign goal command'));

      // Place a user-owned custom file inside hooks/goal-loop to verify surgical uninstall preserves it
      fs.writeFileSync(path.join(codebuddyDir, 'hooks', 'goal-loop', 'my-custom-note.txt'), 'keep me', 'utf8');

      for (const dirName of ['.workbuddy', '.codebuddy', '.claude']) {
        const root = path.join(fakeHome, dirName);
        assert.ok(fs.existsSync(path.join(root, 'hooks', 'goal-loop', 'goal-lib.cjs')));
        assert.ok(fs.existsSync(path.join(root, 'hooks', 'goal-loop', 'stop-hook.cjs')));
        const goalCmd = fs.readFileSync(path.join(root, 'commands', 'goal.md'), 'utf8');
        assert.strictEqual(goalCmd.includes('${CODEBUDDY_PLUGIN_ROOT}'), false);
        assert.ok(goalCmd.includes('hooks/goal-loop/setup-goal.cjs'));

        const cfg = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        const ourHooks = cfg.hooks.Stop.filter((e) => JSON.stringify(e).includes('goal-loop/stop-hook.cjs'));
        assert.strictEqual(ourHooks.length, 1);
        assert.ok(ourHooks[0].hooks[0].timeout >= 210);
      }

      const cbCfg = JSON.parse(fs.readFileSync(path.join(codebuddyDir, 'settings.json'), 'utf8'));
      assert.strictEqual(cbCfg.language, '简体中文');
      assert.strictEqual(cbCfg.hooks.Stop.length, 2);
    });

    test('15. install.cjs --uninstall removes kit files and preserves user hooks & settings', () => {
      const uninst = runNode(INSTALL_SCRIPT, ['--target', 'workbuddy,codebuddy,claude', '--home', fakeHome, '--uninstall']);
      assert.strictEqual(uninst.status, 0, uninst.stderr);

      for (const dirName of ['.workbuddy', '.codebuddy', '.claude']) {
        const root = path.join(fakeHome, dirName);
        assert.strictEqual(fs.existsSync(path.join(root, 'hooks', 'goal-loop', 'stop-hook.cjs')), false);
        assert.strictEqual(fs.existsSync(path.join(root, 'commands', 'grill-me.md')), false);
        assert.strictEqual(fs.existsSync(path.join(root, 'skills', 'grill-me')), false);
      }
      // User's custom file inside .codebuddy/hooks/goal-loop/ MUST survive surgical uninstall
      assert.ok(fs.existsSync(path.join(fakeHome, '.codebuddy', 'hooks', 'goal-loop', 'my-custom-note.txt')));

      const cbCfg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.codebuddy', 'settings.json'), 'utf8'));
      assert.strictEqual(cbCfg.language, '简体中文');
      assert.strictEqual(cbCfg.hooks.Stop.length, 1);
      assert.ok(JSON.stringify(cbCfg.hooks.Stop[0]).includes('user-custom-hook'));
    });

    // 16. Outer loop runner (goal-runner.cjs): dry-run + multi-round verify pass + stuck circuit-break
    test('16. goal-runner.cjs supports --dry-run, multi-round --verify pass, and 3-round stuck circuit-break', () => {
      const ws = makeTempDir('ggk-runner-');
      createdDirs.push(ws);
      const specFile = path.join(ws, 'SPEC.md');
      fs.writeFileSync(specFile, '# Task\nCreate done.txt containing OK\n', 'utf8');
      const progressFile = path.join(ws, 'progress.md');

      // 16a. --dry-run
      const dry = runNode(
        RUNNER_SCRIPT,
        ['--harness', 'claude', '--spec', specFile, '--verify', 'echo ok', '--cwd', ws, '--dry-run'],
        { env: stateEnv }
      );
      assert.strictEqual(dry.status, 0, dry.stderr);
      assert.ok(dry.stdout.includes('[DRY-RUN]'));

      // 16b. Multi-round mock CLI: Round 1 creates partial file; Round 2 emits GOAL_COMPLETE but fails verify; Round 3 writes OK & passes verify
      const mockCli = path.join(ws, 'mock-cli.cjs');
      const counterFile = path.join(ws, 'round.txt');
      const doneFile = path.join(ws, 'done.txt');
      fs.writeFileSync(
        mockCli,
        `const fs = require('fs');
const path = require('path');
const counterPath = ${JSON.stringify(counterFile)};
const donePath = ${JSON.stringify(doneFile)};
const n = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) + 1 : 1;
fs.writeFileSync(counterPath, String(n), 'utf8');
if (n === 1) {
  fs.writeFileSync(donePath, 'WIP', 'utf8');
  console.log('Round 1: started work');
} else if (n === 2) {
  fs.writeFileSync(donePath, 'BAD', 'utf8');
  console.log('Round 2: trying complete\\n<GOAL_COMPLETE>');
} else {
  fs.writeFileSync(donePath, 'OK', 'utf8');
  console.log('Round 3: fixed!\\n<GOAL_COMPLETE>');
}
`,
        'utf8'
      );

      const verifyScript = path.join(ws, 'verify.cjs');
      fs.writeFileSync(
        verifyScript,
        `const fs = require('fs');
const p = ${JSON.stringify(doneFile)};
process.exit(fs.existsSync(p) && fs.readFileSync(p, 'utf8') === 'OK' ? 0 : 1);
`,
        'utf8'
      );
      const verifyCmd = `"${process.execPath}" "${verifyScript}"`;
      const runOk = runNode(
        RUNNER_SCRIPT,
        [
          '--harness', 'codebuddy',
          '--harness-bin', mockCli,
          '--spec', specFile,
          '--max', '5',
          '--verify', verifyCmd,
          '--progress', progressFile,
          '--cwd', ws,
        ],
        { env: stateEnv }
      );
      assert.strictEqual(runOk.status, 0, `Expected exit 0:\nSTDOUT:${runOk.stdout}\nSTDERR:${runOk.stderr}`);
      assert.strictEqual(fs.readFileSync(counterFile, 'utf8'), '3');
      assert.ok(fs.existsSync(progressFile));

      // 16c. Stuck mock CLI (does nothing) -> circuit-breaks at round 3 with exit code 3 + handover report
      const wsStuck = makeTempDir('ggk-runner-stuck-');
      createdDirs.push(wsStuck);
      const noopCli = path.join(wsStuck, 'noop-cli.cjs');
      fs.writeFileSync(noopCli, 'console.log("still thinking...");\n', 'utf8');
      const handover = path.join(wsStuck, 'handover.md');
      const runStuck = runNode(
        RUNNER_SCRIPT,
        [
          '--harness', 'agy',
          '--harness-bin', noopCli,
          '--goal', '测试外循环卡死熔断',
          '--max', '10',
          '--handover', handover,
          '--cwd', wsStuck,
        ],
        { env: stateEnv }
      );
      assert.strictEqual(runStuck.status, 3, `Expected exit 3, got ${runStuck.status}`);
      assert.ok(fs.existsSync(handover));
    });

    // 17. Sequential duplicate Stop Hook dedup + middle-of-large-transcript token binding + --args-stdin
    test('17. Sequential duplicate hooks deduplicate, mid-transcript token binds, and --args-stdin handles quotes safely', () => {
      const ws = makeTempDir('ggk-p1fixes-');
      createdDirs.push(ws);

      // 17a. --args-stdin with apostrophe and shell metacharacters
      const setup = runNode(SETUP_SCRIPT, ['--cwd', ws, '--args-stdin'], {
        env: stateEnv,
        input: `--max 8 --verify "echo ok" make sure login doesn't 500 $(not-executed)`,
      });
      assert.strictEqual(setup.status, 0, setup.stderr);
      const token = extractToken(setup.stdout);
      const st0 = JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8'));
      assert.ok(st0.goal.includes("doesn't 500"));
      assert.strictEqual(st0.verifyCmd, 'echo ok');

      // 17b. Large transcript (>400KB) where token sits in the middle (past 64KB head and before 256KB tail)
      const bigT = path.join(ws, 'big-transcript.jsonl');
      const padLine = JSON.stringify({ role: 'user', content: 'P'.repeat(80000) });
      const tokenLine = JSON.stringify({ role: 'assistant', content: `GOAL_LOOP_TOKEN=${token}` });
      const tailPad = JSON.stringify({ role: 'assistant', content: 'T'.repeat(280000) });
      const finalMsg = JSON.stringify({ role: 'assistant', content: '推进中' });
      fs.writeFileSync(bigT, [padLine, tokenLine, tailPad, finalMsg].join('\n') + '\n', 'utf8');

      fs.writeFileSync(path.join(ws, 'work1.txt'), '1', 'utf8');
      const firstFire = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-dedup', transcript_path: bigT }),
      });
      assert.strictEqual(JSON.parse(firstFire.stdout).decision, 'block');
      assert.strictEqual(JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8')).iteration, 2);

      // 17c. Sequential duplicate firing (simulating plugin + standalone hook both firing on the same turn)
      const secondFire = runNode(STOP_HOOK_SCRIPT, [], {
        env: stateEnv,
        input: JSON.stringify({ cwd: ws, session_id: 's-dedup', transcript_path: bigT }),
      });
      assert.strictEqual(secondFire.status, 0);
      assert.strictEqual(secondFire.stdout.trim(), '', 'Second duplicate hook should exit silently');
      assert.strictEqual(JSON.parse(fs.readFileSync(statePathFor(ws), 'utf8')).iteration, 2);
    });
  } finally {
    for (const dir of createdDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

runAllTests();
