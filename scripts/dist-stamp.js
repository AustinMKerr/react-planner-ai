#!/usr/bin/env node
'use strict';

/*
 * Guards against shipping a stale bundle.
 *
 * The Render free instance has 512 MB and the webpack build peaks around
 * 750 MB, so the deploy serves the committed `demo/dist` instead of building.
 * That is only safe if the committed bundle actually matches the source, so:
 *
 *   npm run build:deploy   rebuilds and writes demo/dist/.build-stamp
 *   npm run verify-dist    recomputes and fails if they disagree
 *
 * The stamp is a content hash of every source file, not an mtime — a fresh
 * clone rewrites mtimes, so they would tell us nothing.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const STAMP = path.join(ROOT, 'demo', 'dist', '.build-stamp');

// Everything that ends up inside the bundle.
const SOURCES = ['src', 'demo/src'];
const ALSO = ['package.json', 'demo/webpack.config.js', '.babelrc'];

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function computeStamp() {
  const files = [];
  SOURCES.forEach(rel => walk(path.join(ROOT, rel), files));
  ALSO.forEach(rel => {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full)) files.push(full);
  });

  const hash = crypto.createHash('sha256');
  files
    .map(f => path.relative(ROOT, f).split(path.sep).join('/'))
    .sort()
    .forEach(rel => {
      hash.update(rel);
      hash.update('\0');
      hash.update(fs.readFileSync(path.join(ROOT, rel)));
      hash.update('\0');
    });

  return hash.digest('hex');
}

function write() {
  fs.writeFileSync(STAMP, computeStamp() + '\n');
  console.log('[dist-stamp] wrote demo/dist/.build-stamp');
}

function verify() {
  const indexHtml = path.join(ROOT, 'demo', 'dist', 'index.html');
  if (!fs.existsSync(indexHtml)) {
    fail('demo/dist is missing entirely.');
  }
  if (!fs.existsSync(STAMP)) {
    fail('demo/dist has no .build-stamp, so it cannot be checked against the source.');
  }

  const recorded = fs.readFileSync(STAMP, 'utf8').trim();
  const actual = computeStamp();

  if (recorded !== actual) {
    fail(
      'demo/dist was built from different source than what is committed here.\n' +
      `  committed bundle: ${recorded.slice(0, 12)}\n` +
      `  current source:   ${actual.slice(0, 12)}`
    );
  }

  console.log('[dist-stamp] demo/dist matches the committed source.');
}

function fail(reason) {
  console.error(
    '\n[dist-stamp] BUILD STOPPED — the committed bundle is stale.\n\n' +
    `  ${reason}\n\n` +
    '  This deploy serves the committed demo/dist rather than building on\n' +
    '  Render, because the webpack build needs ~750 MB and a free instance\n' +
    '  has 512 MB. So the bundle has to be rebuilt and committed by hand:\n\n' +
    '      npm run build:deploy\n' +
    '      git add demo/dist && git commit -m "Rebuild bundle"\n\n' +
    '  Alternatively, move to a paid instance and restore the webpack build\n' +
    '  command in render.yaml (see the comment there).\n'
  );
  process.exit(1);
}

const mode = process.argv[2];
if (mode === 'write') write();
else if (mode === 'verify') verify();
else {
  console.error('usage: dist-stamp.js write|verify');
  process.exit(2);
}
