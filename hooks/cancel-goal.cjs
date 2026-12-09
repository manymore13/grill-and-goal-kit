#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const fs = require('fs');
const path = require('path');
const { getProjectStateInfo, cleanupTempFiles, safeUnlink } = require('./goal-lib.cjs');

function parseCwd(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cwd' && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (argv[i].startsWith('--cwd=')) {
      return path.resolve(argv[i].slice('--cwd='.length));
    }
  }
  return process.cwd();
}

function main() {
  const cwd = parseCwd(process.argv.slice(2));
  const info = getProjectStateInfo(cwd);
  const removedTmp = cleanupTempFiles(info.statePath);

  if (!fs.existsSync(info.statePath)) {
    console.log(`ℹ️ 当前项目 (${info.projectRoot}) 没有正在运行的 /goal 循环。${removedTmp ? `（已顺带清理 ${removedTmp} 个残留临时文件）` : ''}`);
    process.exit(0);
  }

  let summary = '';
  try {
    const state = JSON.parse(fs.readFileSync(info.statePath, 'utf8'));
    summary = `（第 ${state.iteration ?? '?'} 轮，目标：${state.goal ?? '未知'}）`;
  } catch (_) {}

  // Remove only the state file; leave any active .lock to the running hook's finally block
  // (the running hook checks token ownership before writing back, preventing resurrection)
  safeUnlink(info.statePath);
  console.log(`🛑 已终止并清理当前项目 (${info.projectRoot}) 的 /goal 长程循环${summary}。`);
}

main();
