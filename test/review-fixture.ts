// Shared setup for the change-review store checks: a temp copy of models/key-inherited to edit freely.
import { resolve, join } from 'path';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

export const ROOT = resolve(import.meta.dir, '..');
const FIXTURE = join(ROOT, 'models/key-inherited');
const tempRoots: string[] = [];

export function copyFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'ignatius-review-ux-'));
  tempRoots.push(root);
  const dir = join(root, 'model');
  const leftovers = new Set([join(FIXTURE, '.ignatius'), join(FIXTURE, '.gitignore')]);
  cpSync(FIXTURE, dir, { recursive: true, filter: source => !leftovers.has(source) });
  return dir;
}

export function cleanup(): void {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
}

let failures = 0;

export function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    console.log('PASS: ' + name);
    return;
  }
  failures++;
  console.error('FAIL: ' + name);
  if (detail !== undefined) console.error(typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2));
}

export function finish(label: string): never {
  cleanup();
  if (failures > 0) {
    console.error('\n' + failures + ' check(s) failed');
    process.exit(1);
  }
  console.log('\nAll ' + label + ' checks passed');
  process.exit(0);
}

export function edit(dir: string, file: string, from: string, to: string): void {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  if (!text.includes(from)) throw new Error('fixture edit: "' + from + '" not found in ' + file);
  writeFileSync(path, text.replace(from, to));
}

export function addColumn(dir: string, file: string, column: string): void {
  edit(dir, file, 'columns:\n', 'columns:\n  ' + column + ':\n    type: text\n    desc: "Added."\n');
}

export function writeNote(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, '.ignatius/changes'), { recursive: true });
  writeFileSync(join(dir, '.ignatius/changes', name), text);
}

export function noteFiles(dir: string): string[] {
  const path = join(dir, '.ignatius/changes');
  return existsSync(path) ? readdirSync(path) : [];
}
