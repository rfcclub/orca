#!/usr/bin/env node
// Runs `orca verify` over every fixture in tests/corpus and writes docs/support-matrix.md from what ran.
//
// A fixture is a directory with:
//   fixture.json  { framework, change, requirement, tool?, baseReplay }  or  { ..., expectRefusal }
//   base/         files committed as the base revision (the source is wrong)
//   test/         added on top of base: the test, openspec config and the change mapping the requirement
//   fix/          copied over afterwards: the source that makes the test pass
// Per fixture the script checks RED (verify fails, runner outcome red), GREEN (verify passes, outcome green)
// and base replay (`verify --base <base commit>`), which either passes with a red base and a green head or is
// refused with the message named in fixture.json. Any other result fails the script.
//
// A negative fixture names `expectRefusal` (a message substring) instead of `baseReplay`. The script copies base/, test/
// and fix/ (if present), runs `orca verify` once, and passes only when verify exits non-zero, its output contains the
// substring and no passing receipt exists. It does not need a runner outcome: a refused run can leave `execution: null`.
//
// A new framework only needs a new fixture directory. `tool` is a command that must run for the fixture to run; a word
// written `$NAME` is read from that environment variable, and an unset variable counts as a missing tool.
// `vendor` maps a path in the fixture to a directory named the same way (`{ "addons/gut": "$ORCA_TEST_GUT" }`): the
// directory is copied in with base/ and committed with it, for a third-party dependency the repository does not carry.
// Each fixture gets a `node_modules` link to the repository's install, so JavaScript runners resolve their packages;
// `"nodeModules": false` leaves it out, for a runner that refuses a project holding symbolic links (godot-gut).
//
// Usage: node scripts/verify-corpus.mjs [--check] [--fixtures <dir>] [--matrix <file>] [--only <name>[,<name>...]]
//   --check   do not write the matrix; fail if the file differs from what ran
//   --only    run only the named fixtures; the matrix is neither written nor checked, since the run is partial
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyRun } from './corpus-result.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(repo, 'dist/cli/index.js');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const check = args.includes('--check');
const fixturesDir = resolve(option('--fixtures') ?? join(repo, 'tests/corpus'));
const matrixFile = resolve(option('--matrix') ?? join(repo, 'docs/support-matrix.md'));
const only = option('--only')?.split(',').filter(Boolean);

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=corpus', '-c', 'user.email=corpus@example.invalid',
  '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Run with a small, fixed environment so a parent package manager or test runner does not change the result.
// Package managers put node_modules/.bin first on PATH, which can shadow the installed bun with another version.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|HOME|TMPDIR|LANG|LC_.*|USER|SHELL|JAVA_HOME|M2_HOME|ORCA_.*)$/.test(k)));
env.PATH = (env.PATH ?? '').split(delimiter).filter(p => !/[\\/]node_modules[\\/]\.bin$/.test(p)).join(delimiter);

function orca(cwd, ...a) {
  const run = spawnSync(process.execPath, [cli, ...a], { cwd, env, encoding: 'utf8', timeout: 180000 });
  return { status: run.status, kind: classifyRun(run).kind, detail: classifyRun(run).detail, output: `${run.stdout}${run.stderr}` };
}

/** A fixture word: `$NAME` is the value of that environment variable (undefined when unset or empty). */
const word = text => (text.startsWith('$') ? env[text.slice(1)] || undefined : text);

function toolAvailable(command) {
  if (!command) return true;
  const words = command.map(word);
  if (words.some(w => w === undefined)) return false;
  return spawnSync(words[0], words.slice(1), { env, stdio: 'ignore' }).status === 0;
}

/** Copies base/ and the fixture's vendor directories into root, so both are in the base commit. */
function copyBase(dir, spec, root) {
  cpSync(join(dir, 'base'), root, { recursive: true });
  for (const [target, source] of Object.entries(spec.vendor ?? {})) {
    const from = word(source);
    if (!from || !existsSync(from)) throw new Error(`vendor ${target}: ${source} is not set or does not exist`);
    cpSync(from, join(root, target), { recursive: true });
  }
}

function receipt(root, change) {
  return JSON.parse(readFileSync(join(root, 'openspec/changes', change, '.orca-verify.json'), 'utf8'));
}

function runRefusal(dir, spec) {
  const root = mkdtempSync(join(tmpdir(), 'orca-corpus-'));
  try {
    copyBase(dir, spec, root);
    git(root, 'init', '-q');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    if (spec.nodeModules !== false) symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
    cpSync(join(dir, 'test'), root, { recursive: true });
    if (existsSync(join(dir, 'fix'))) cpSync(join(dir, 'fix'), root, { recursive: true });

    const run = orca(root, 'verify', spec.change);
    if (run.kind === 'interrupted') return fail(`REFUSAL: verify did not finish (${run.detail}).\n${run.output}`);
    if (run.kind === 'passed') return fail('REFUSAL: expected verify to refuse, but it passed');
    if (!run.output.includes(spec.expectRefusal)) return fail(`REFUSAL: message missing "${spec.expectRefusal}"\n${run.output}`);
    const file = join(root, 'openspec/changes', spec.change, '.orca-verify.json');
    if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).passed === true) return fail('REFUSAL: a passing receipt was written');
    return { ok: true, refused: { fixture: basename(dir), framework: spec.framework, message: spec.expectRefusal } };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runFixture(dir, spec) {
  const root = mkdtempSync(join(tmpdir(), 'orca-corpus-'));
  try {
    copyBase(dir, spec, root);
    git(root, 'init', '-q');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD').trim();
    // Runners resolve their packages from the repository's own install.
    if (spec.nodeModules !== false) symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
    cpSync(join(dir, 'test'), root, { recursive: true });

    const red = orca(root, 'verify', spec.change);
    if (red.status === 0) return fail('RED: verify passed with the broken source');
    const redOutcome = receipt(root, spec.change).execution?.outcome;
    if (redOutcome !== 'red') return fail(`RED: runner outcome was ${redOutcome}, expected red\n${red.output}`);

    cpSync(join(dir, 'fix'), root, { recursive: true });
    const green = orca(root, 'verify', spec.change);
    if (green.status !== 0) return fail(`GREEN: verify failed with the fixed source\n${green.output}`);
    const greenReceipt = receipt(root, spec.change);
    if (greenReceipt.execution?.outcome !== 'green' || greenReceipt.passed !== true) return fail('GREEN: receipt is not green');

    const replay = orca(root, 'verify', spec.change, '--base', base);
    let replayCell;
    if (spec.baseReplay.expect === 'pass') {
      if (replay.status !== 0) return fail(`BASE REPLAY: expected a pass\n${replay.output}`);
      const r = receipt(root, spec.change).replay;
      if (r?.base?.outcome !== 'red' || r?.head?.outcome !== 'green') return fail('BASE REPLAY: expected a red base and a green head');
      replayCell = 'RED → GREEN';
    } else if (spec.baseReplay.expect === 'refused') {
      if (replay.kind === 'interrupted') return fail(`BASE REPLAY: verify did not finish (${replay.detail})\n${replay.output}`);
      if (replay.kind === 'passed') return fail('BASE REPLAY: expected a refusal, but verify passed');
      if (!replay.output.includes(spec.baseReplay.message)) {
        return fail(`BASE REPLAY: refusal message missing "${spec.baseReplay.message}"\n${replay.output}`);
      }
      replayCell = 'refused';
    } else return fail(`unknown baseReplay.expect: ${spec.baseReplay.expect}`);
    return { ok: true, row: { fixture: basename(dir), framework: spec.framework, requirement: spec.requirement, red: 'yes', green: 'yes', replay: replayCell } };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const fail = message => ({ ok: false, message });

const cell = text => String(text).replace(/\|/g, '\\|');

function matrix(rows, refused) {
  const lines = [
    '# Verify support matrix',
    '',
    '<!-- Generated by scripts/verify-corpus.mjs from the fixtures in tests/corpus. Do not edit by hand. -->',
    '',
    'Each row is a combination that `pnpm corpus` ran. A framework without a fixture is not listed.',
    '',
    '| Fixture | Framework | Mapped requirement | RED | GREEN | Base replay |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(r => `| ${r.fixture} | ${r.framework} | ${r.requirement} | ${r.red} | ${r.green} | ${r.replay} |`),
    '',
  ];
  if (refused.length) {
    lines.push('## Refused cases', '',
      'Each case passes only when `orca verify` refuses it with the message shown.', '',
      '| Fixture | Framework | Expected message |', '| --- | --- | --- |',
      ...refused.map(r => `| ${r.fixture} | ${r.framework} | ${cell(r.message)} |`), '');
  }
  return lines.join('\n');
}

if (!existsSync(cli)) { console.error('dist/cli/index.js is missing. Run `pnpm build` first.'); process.exit(1); }
if (!existsSync(join(repo, 'node_modules'))) { console.error('node_modules is missing. Run `pnpm install` first.'); process.exit(1); }

const all = readdirSync(fixturesDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
const unknown = (only ?? []).filter(n => !all.includes(n));
if (unknown.length) { console.error(`No such fixture: ${unknown.join(', ')}`); process.exit(1); }
const names = only ? all.filter(n => only.includes(n)) : all;
if (!names.length) { console.error(`No fixtures in ${fixturesDir}`); process.exit(1); }

const rows = [];
const refused = [];
let failures = 0;
for (const name of names) {
  const dir = join(fixturesDir, name);
  const spec = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8'));
  if (!toolAvailable(spec.tool)) {
    console.log(`FAIL ${name}: required tool \`${spec.tool.join(' ')}\` is not available`);
    failures++;
    continue;
  }
  let result;
  try { result = spec.expectRefusal ? runRefusal(dir, spec) : runFixture(dir, spec); } catch (error) { result = fail(String(error?.stack ?? error)); }
  if (result.ok) { console.log(`ok   ${name}`); if (result.row) rows.push(result.row); else refused.push(result.refused); }
  else { console.log(`FAIL ${name}: ${result.message}`); failures++; }
}

if (failures) { console.error(`${failures} fixture(s) failed. The matrix was not written.`); process.exit(1); }

if (only) { console.log(`${names.length} fixture(s) passed; partial run, matrix not checked`); process.exit(0); }

const text = matrix(rows, refused);
if (check) {
  const current = existsSync(matrixFile) ? readFileSync(matrixFile, 'utf8') : '';
  if (current !== text) { console.error(`${matrixFile} is stale. Run \`pnpm corpus\` and commit the result.`); process.exit(1); }
} else writeFileSync(matrixFile, text);
console.log(check ? 'matrix is current' : `wrote ${matrixFile}`);
