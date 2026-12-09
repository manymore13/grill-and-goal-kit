#!/usr/bin/env node
// grill-and-goal-kit
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PATTERNS = [
  /[A-Za-z]:\\Users\\[^\\\s"']+/g,
  /[A-Za-z]:\/Users\/[^\/\s"']+/g,
  /\/Users\/[A-Za-z0-9._-]+\//g,
  /\/home\/[A-Za-z0-9._-]+\//g,
];

const hits = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
    if (rel === 'scripts/check-privacy.cjs') continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const re of PATTERNS) {
      re.lastIndex = 0;
      const m = text.match(re);
      if (m) {
        hits.push({ file: rel, match: m[0] });
      }
    }
  }
}

walk(REPO_ROOT);

if (hits.length > 0) {
  console.error('Privacy check failed: found potential local absolute path leak:', hits);
  process.exit(1);
}

console.log('Privacy check passed: 0 local path leaks found.');
