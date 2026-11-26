// Captures the change-review viewer: entity and column popovers, the reject composer, the Changes panel with feedback,
// and the static export. Writes to SHOTS_DIR, else tmp/review-ux-shots.

import { chromium } from 'playwright';
import { resolve, join } from 'path';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { serveCommand } from '../../src/server/server';

const ROOT = resolve(import.meta.dir, '../..');
const FIXTURE = join(ROOT, 'models/key-inherited');
const OUT = process.env.SHOTS_DIR ?? join(ROOT, 'tmp/review-ux-shots');
const PORT = 3346;
const BASE = `http://localhost:${PORT}`;
mkdirSync(OUT, { recursive: true });

const root = mkdtempSync(join(tmpdir(), 'ignatius-review-shots-'));
const dir = join(root, 'model');
const leftovers = new Set([join(FIXTURE, '.ignatius'), join(FIXTURE, '.gitignore')]);
cpSync(FIXTURE, dir, { recursive: true, filter: source => !leftovers.has(source) });

const handle = serveCommand(dir, { port: PORT });
while (!existsSync(join(dir, '.ignatius/baseline.json'))) await Bun.sleep(50);

const DAY = 24 * 60 * 60 * 1000;
const age = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
const edit = (file: string, change: (text: string) => string) => writeFileSync(join(dir, file), change(readFileSync(join(dir, file), 'utf8')));

edit('data/identity/Person.md', t => t.replace('  birthdate:\n', '  nickname:\n    type: text\n    desc: "Added."\n  pronouns:\n    type: text\n    desc: "Added."\n  birthdate:\n'));
age(join(dir, 'data/identity/Person.md'), 2 * DAY);
edit('data/identity/Business.md', t => `${t}\nA business may trade under several names.\n`);
age(join(dir, 'data/identity/Business.md'), 12 * 60 * 1000);
edit('flows/order-to-cash/Issue-Invoice.md', t => t.replace('number: 2\n', 'number: 2\ndescription: "Bills the customer for a confirmed order."\n'));
mkdirSync(join(dir, '.ignatius/changes'), { recursive: true });
const note = (file: string, text: string, ms: number) => {
  writeFileSync(join(dir, '.ignatius/changes', file), text);
  age(join(dir, '.ignatius/changes', file), ms);
};
note('person-names.md', [
  '---',
  'title: Greet people by name',
  'entities:',
  '  Person:',
  '    why: Support staff address customers personally.',
  '    columns:',
  '      nickname: What support calls the customer.',
  '      pronouns: How support refers to the customer.',
  '---',
  '',
  'Support wants personal greetings, so Person gains two optional name columns.',
  '',
].join('\n'), 2 * DAY);
note('business-names.md', [
  '---',
  'title: Trading names',
  'entities:',
  '  Business:',
  '    why: A business may trade under several names.',
  '---',
  '',
  'Trading names explained.',
  '',
].join('\n'), 12 * 60 * 1000);
await Bun.sleep(1_000);

const browser = await chromium.launch();
const shots: string[] = [];
const shoot = async (page: import('playwright').Page, name: string) => {
  const file = join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  shots.push(file);
};

try {
  for (const theme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript((mode) => localStorage.setItem('ignatius-theme', mode), theme);
    const page = await context.newPage();
    await page.route('**/events', route => route.abort());
    await page.goto(`${BASE}/#view=dict`);
    const badge = page.locator('#entity-Person .dict-entity-header .change-badge--button');
    await badge.waitFor({ timeout: 20_000 });
    await badge.scrollIntoViewIfNeeded();
    await badge.click();
    await page.locator('[data-ignatius="change-popover"]').waitFor();
    await shoot(page, `entity-popover-${theme}`);

    if (theme === 'dark') {
      await page.keyboard.press('Escape');
      const tag = page.locator('#entity-Person tr:has(code:text-is("nickname")) .change-tag--button');
      await tag.click();
      await page.locator('[data-ignatius="change-popover"]').waitFor();
      await shoot(page, 'column-popover-dark');
      await page.keyboard.press('Escape');

      await badge.click();
      await page.locator('[data-action="reject"]').click();
      await page.locator('[data-ignatius="feedback-composer"] textarea').fill('Hold off until the nickname rules are settled.');
      await shoot(page, 'reject-composer-dark');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');

      // Post feedback through the UI so the panel has a rejection and a comment to list.
      await badge.click();
      await page.locator('[data-action="comment"]').click();
      await page.locator('[data-ignatius="feedback-composer"] textarea').fill('Are nicknames shown on invoices?');
      await page.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').click();
      await page.locator('[data-ignatius="feedback-section"] [data-kind="comment"]').waitFor();
      await page.locator('[data-action="reject"]').click();
      await page.locator('[data-ignatius="feedback-composer"] textarea').fill('Hold off until the nickname rules are settled.');
      await page.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').click();
      await page.locator('[data-ignatius="feedback-section"] [data-kind="reject"]').waitFor();
      await page.keyboard.press('Escape');
      await shoot(page, 'changes-panel-newest-dark');
    }
    await context.close();
  }

  const exported = join(root, 'export.html');
  const proc = Bun.spawn(['bun', join(ROOT, 'src/cli/cli.ts'), 'export', dir, '-o', exported], { stdout: 'pipe', stderr: 'pipe' });
  if ((await proc.exited) !== 0) throw new Error(`export failed: ${await new Response(proc.stderr).text()}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`file://${exported}#view=dict`);
  await page.waitForSelector('.changes-panel', { timeout: 20_000 });
  const badge = page.locator('#entity-Person .dict-entity-header .change-badge--button');
  await badge.scrollIntoViewIfNeeded();
  await badge.click();
  await shoot(page, 'static-export-panel');
} finally {
  await browser.close();
  handle.stop(true);
  rmSync(root, { recursive: true, force: true });
}

console.log(shots.join('\n'));
