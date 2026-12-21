#!/usr/bin/env node
// Docs gate for commits made by Claude (Bash tool).   Usage: docs-check.mjs pre | post   (hook input on stdin)
//  pre : blocks `git commit` when code is being committed and nobody has checked specs, docs, CLAUDE.md, AGENTS.md,
//        .claude/rules, openspec/config.yaml and code comments since the last attempt. Claude must review them and run docs-ack.mjs with a one-line note.
//  post: after the commit, attaches that note to the commit as a local git note (refs/notes/kit-docs, never pushed by default).
// Disable with KIT_DOCS_CHECK=0. The hook never blocks because of its own errors.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const mode = process.argv[2];
const TTL_MS = 15 * 60 * 1000;
const DOC = /\.(md|mdx|txt|png|jpe?g|gif|svg)$|^(openspec|docs)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
const ackScript = join(dirname(fileURLToPath(import.meta.url)), 'docs-ack.mjs');

const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const lines = (s) => (s || '').split('\n').filter(Boolean);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  try {
    if (process.env.KIT_DOCS_CHECK === '0') process.exit(0);
    run(JSON.parse(raw || '{}'));
  } catch {
    process.exit(0);
  }
});

function parseCommit(command, cwd) {
  if (!/(^|[;&|(\s])git\s+(-C\s+("[^"]+"|\S+)\s+)?commit\b/.test(command) || /--dry-run/.test(command)) return null;
  const c = /git\s+-C\s+("[^"]+"|\S+)\s+commit/.exec(command);
  return {
    dir: c ? resolve(cwd, c[1].replace(/^"|"$/g, '')) : cwd,
    all: /\bcommit\b[^;&|]*(\s-[a-z]*a[a-z]*(\s|$)|\s--all\b)/.test(command),
    adds: /\bgit\s+(-C\s+("[^"]+"|\S+)\s+)?add\b/.test(command),
  };
}

function run(input) {
  const command = input.tool_input?.command;
  if (input.tool_name !== 'Bash' || !command) process.exit(0);
  const info = parseCommit(command, input.cwd || process.cwd());
  if (!info) process.exit(0);

  const top = git(info.dir, ['rev-parse', '--show-toplevel']).stdout.trim();
  const gitDir = git(info.dir, ['rev-parse', '--absolute-git-dir']).stdout.trim();
  if (!top || !gitDir) process.exit(0);
  const ackFile = join(gitDir, 'my-kit', 'docs-ack.json');
  const ack = existsSync(ackFile) ? JSON.parse(readFileSync(ackFile, 'utf8')) : null;

  if (mode === 'post') return post(top, ackFile, ack);

  // pre
  if (ack && Date.now() - ack.ts < TTL_MS) process.exit(0);

  const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  const hasHead = git(top, ['rev-parse', '--verify', 'HEAD']).status === 0;
  let files = lines(git(top, ['diff', '--cached', '--name-only']).stdout);
  if (info.all || info.adds) files.push(...lines(git(top, ['diff', hasHead ? 'HEAD' : EMPTY_TREE, '--name-only']).stdout));
  if (info.adds) files.push(...lines(git(top, ['ls-files', '-o', '--exclude-standard']).stdout));
  files = [...new Set(files)];
  if (!files.length || files.every((f) => DOC.test(f.replace(/\\/g, '/')))) process.exit(0);

  const project = resolve(input.cwd || info.dir);
  const bases = [...new Set([top, project, info.dir])];
  const found = new Set();
  for (const base of bases) {
    for (const n of ['CLAUDE.md', 'AGENTS.md', 'README.md', 'docs', 'openspec', 'openspec/config.yaml', '.claude/rules']) {
      if (existsSync(join(base, n))) found.add(relative(top, join(base, n)).replace(/\\/g, '/') || n);
    }
  }
  const changesDir = join(top, 'openspec', 'changes');
  const active = existsSync(changesDir) ? readdirSync(changesDir).filter((n) => n !== 'archive' && !n.startsWith('.')) : [];
  const missing = rulePackagesNotInstalled(bases);

  console.error(
    [
      'my-kit docs check: this commit changes code. Before committing, check whether it needs updates in:',
      ...[...found].map((f) => `  - ${f}`),
      active.length ? `Active OpenSpec changes: ${active.join(', ')}` : null,
      '',
      'Go through: specs (do they match the new behavior? update the change or archive it), docs and README (setup, API, behavior),',
      'CLAUDE.md and AGENTS.md (commands, structure, conventions), and code comments that are now wrong.',
      '.claude/rules and openspec/config.yaml: do they still name the libraries, patterns and CI/tooling the code actually uses?',
      'A rule that prescribes something not in package.json is wrong: fix the rule, not the code.',
      missing.length
        ? `Named in .claude/rules but not in package.json (a hint only, may include words that are not packages): ${missing.join(', ')}`
        : null,
      'Update what is needed and `git add` it. Then run:',
      `  node "${ackScript}" "<one line: what you checked and updated, or why nothing needed it>"`,
      'and run the commit again. The note is attached to the commit as a local git note.',
    ].filter((l) => l !== null).join('\n'),
  );
  process.exit(2);
}

// Package-like names in backticks in .claude/rules/*.md that no package.json next to them depends on.
// A hint for the message only: it never blocks, and its own errors just return [] so the docs gate still runs.
function rulePackagesNotInstalled(bases) {
  try {
    const keywords = 'any unknown never void null undefined true false type interface enum const let var async await readonly';
    const known = new Set([...keywords.split(' '), ...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
    let hasPkg = false;
    const ruleFiles = [];
    for (const base of bases) {
      const pkgFile = join(base, 'package.json');
      if (existsSync(pkgFile)) {
        hasPkg = true;
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'scripts']) {
          for (const n of Object.keys(pkg[k] ?? {})) known.add(n);
        }
      }
      // The project's own skills, agents, hooks and rules are named in rules too; they are not packages.
      for (const kind of ['skills', 'agents', 'hooks', 'rules']) {
        const dir = join(base, '.claude', kind);
        if (!existsSync(dir)) continue;
        for (const n of readdirSync(dir)) {
          known.add(n.replace(/\.(md|mjs|js)$/, ''));
          if (kind === 'rules' && n.endsWith('.md')) ruleFiles.push(join(dir, n));
        }
      }
    }
    if (!hasPkg) return [];
    // npm-style names; unscoped names with a dot are skipped (file names like `.env.example`, `docs-ack.mjs`).
    const PKG = /^(@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*|[a-z0-9][a-z0-9_-]*)$/;
    const missing = new Set();
    for (const f of ruleFiles) {
      for (const [, name] of readFileSync(f, 'utf8').matchAll(/`([^`\s]+)`/g)) {
        if (PKG.test(name) && !known.has(name)) missing.add(name);
      }
    }
    return [...missing].sort().slice(0, 15);
  } catch {
    return [];
  }
}

function post(top, ackFile, ack) {
  if (!ack) process.exit(0);
  const head = git(top, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
  if (!head || head === ack.head) process.exit(0); // no new commit yet: the commit did not happen, keep the ack
  git(top, ['notes', '--ref=kit-docs', 'add', '-f', '-m', `Docs check: ${ack.note}`, 'HEAD']);
  rmSync(ackFile, { force: true });
  process.exit(0);
}
