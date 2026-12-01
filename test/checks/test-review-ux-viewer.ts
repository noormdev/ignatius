// The change popover gives each item its note's reason and a live viewer approves, rejects, comments and withdraws from it.
// The Changes panel lists the feedback and sorts by time. Shots: tmp/review-ux-viewer/.

import { chromium } from 'playwright';
import { resolve, join } from 'path';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { serveCommand } from '../../src/server/server';

const ROOT = resolve(import.meta.dir, '../..');
const BUNDLE = join(ROOT, 'dist/static/index.js');
const FIXTURE = join(ROOT, 'models/key-inherited');
const SHOTS = join(ROOT, 'tmp', 'review-ux-viewer');
const PORT = 3344;
const BASE = `http://localhost:${PORT}`;

if (!existsSync(BUNDLE)) {
  console.log('SKIP: dist/static/index.js not built (run `bun run build:bundle`). CI builds it before checks.');
  process.exit(0);
}
mkdirSync(SHOTS, { recursive: true });

const fail = (m: string): never => { console.error('FAIL:', m); process.exit(1); };
function assert(cond: boolean, label: string) {
  if (!cond) fail(label);
  console.log(`  PASS  ${label}`);
}

const root = mkdtempSync(join(tmpdir(), 'ignatius-review-ux-'));
const dir = join(root, 'model');
const leftovers = new Set([join(FIXTURE, '.ignatius'), join(FIXTURE, '.gitignore')]);
cpSync(FIXTURE, dir, { recursive: true, filter: source => !leftovers.has(source) });

const handle = serveCommand(dir, { port: PORT });
const browser = await chromium.launch();

try {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !existsSync(join(dir, '.ignatius/baseline.json'))) await Bun.sleep(200);
  assert(existsSync(join(dir, '.ignatius/baseline.json')), 'serve writes the baseline');

  const DAY = 24 * 60 * 60 * 1000;
  const stamp = (file: string, ageMs: number) => utimesSync(file, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));

  const personFile = join(dir, 'data/identity/Person.md');
  writeFileSync(personFile, readFileSync(personFile, 'utf8').replace('  birthdate:\n', '  nickname:\n    type: text\n    desc: "Added."\n  pronouns:\n    type: text\n    desc: "Added."\n  birthdate:\n'));
  stamp(personFile, 2 * DAY);
  const businessFile = join(dir, 'data/identity/Business.md');
  writeFileSync(businessFile, `${readFileSync(businessFile, 'utf8')}\nA business may trade under several names.\n`);
  stamp(businessFile, 5 * 60 * 1000);

  mkdirSync(join(dir, '.ignatius/changes'), { recursive: true });
  const personNote = join(dir, '.ignatius/changes/person-names.md');
  writeFileSync(personNote, [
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
    'Support wants personal greetings.',
    '',
  ].join('\n'));
  stamp(personNote, 2 * DAY);
  const businessNote = join(dir, '.ignatius/changes/business-names.md');
  writeFileSync(businessNote, [
    '---',
    'title: Trading names',
    'entities:',
    '  Business:',
    '    why: A business may trade under several names.',
    '---',
    '',
    'Trading names explained.',
    '',
  ].join('\n'));
  stamp(businessNote, 5 * 60 * 1000);
  await Bun.sleep(1_000);

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  const popover = page.locator('[data-ignatius="change-popover"]');
  const panel = page.locator('.changes-panel');
  const openPersonPopover = async () => {
    if (await popover.count() === 0) {
      await personHeading.hover();
      await personBadge.click();
    }
    await popover.waitFor({ timeout: 5_000 });
  };
  const feedbackRows = page.locator('[data-ignatius="feedback-section"] [data-ignatius="feedback-row"]');

  await page.goto(`${BASE}/#view=dict`);
  const personBadge = page.locator('#entity-Person .dict-entity-header .change-badge--button');
  const personHeading = page.locator('#entity-Person .dict-entity-header .schema-name-heading');
  await personBadge.waitFor({ timeout: 15_000 });
  await personBadge.scrollIntoViewIfNeeded();

  // Reasons per item
  await personHeading.hover();
  await personBadge.click();
  await popover.waitFor({ timeout: 5_000 });
  const reasons = await popover.innerText();
  assert(reasons.includes('What support calls the customer.') && reasons.includes('How support refers to the customer.'),
    'the entity popover gives each item its own reason');
  assert(await popover.locator('[data-ignatius="change-popover-item"]').count() === 2, 'one row per item');
  assert(await popover.locator('details.change-popover-fullnote').count() === 1 && await popover.locator('details[open]').count() === 0,
    'the full note is folded when items carry reasons');
  await page.screenshot({ path: join(SHOTS, 'entity-popover.png') });

  // Escape cancels the composer before the popover
  await popover.locator('[data-action="comment"]').click();
  await popover.locator('[data-ignatius="feedback-composer"] textarea').waitFor();
  const submit = popover.locator('[data-ignatius="feedback-composer"] [data-action="submit"]');
  assert(await submit.isDisabled() && (await submit.innerText()) === 'Post comment', 'a comment cannot be submitted empty, and its button is named for the act');
  assert((await popover.locator('.review-composer-label').innerText()).trim() === 'Comment', 'the comment composer has a visible label');
  await page.keyboard.press('Escape');
  assert(await popover.locator('[data-ignatius="feedback-composer"]').count() === 0 && await popover.count() === 1, 'Escape closes the composer and keeps the popover');
  await page.keyboard.press('Escape');
  assert(await popover.count() === 0, 'a second Escape closes the popover');

  // Column tag popover is scoped to its column
  const nicknameName = page.locator('#entity-Person .dict-attr-table .schema-name:has(> code:text-is("nickname"))');
  const nicknameTag = nicknameName.locator('.change-tag--button');
  await nicknameTag.scrollIntoViewIfNeeded();
  await nicknameName.hover();
  await nicknameTag.click();
  await popover.waitFor({ timeout: 5_000 });
  const scoped = await popover.innerText();
  assert(scoped.includes('Person.nickname') && scoped.includes('What support calls the customer.') && !scoped.includes('pronouns'),
    'a column tag opens a popover scoped to that column');
  assert(await popover.locator('[data-action="approve"], [data-action="reject"]').count() === 0, 'a column popover offers Comment, not Approve or Reject');
  await page.screenshot({ path: join(SHOTS, 'column-popover.png') });
  await page.keyboard.press('Escape');

  // Comment through the UI
  await openPersonPopover();
  await popover.locator('[data-action="comment"]').click();
  await popover.locator('[data-ignatius="feedback-composer"] textarea').fill('Please confirm nicknames are optional.');
  await popover.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').click();
  await feedbackRows.first().waitFor({ timeout: 10_000 });
  assert((await feedbackRows.first().innerText()).includes('Please confirm nicknames are optional.'), 'a posted comment appears in the panel Feedback section');

  // Reject through the UI
  await openPersonPopover();
  await popover.locator('[data-action="reject"]').click();
  assert((await popover.locator('.review-composer-label').innerText()).includes('Why reject? (optional)')
    && (await popover.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').innerText()) === 'Reject', 'the reject composer is labelled and its button says Reject');
  await popover.locator('[data-ignatius="feedback-composer"] textarea').fill('Nickname is not needed yet.');
  await page.screenshot({ path: join(SHOTS, 'reject-composer.png') });
  await popover.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-ignatius="feedback-section"] [data-kind="reject"]').length === 1, null, { timeout: 10_000 });
  assert(await feedbackRows.count() === 2, 'the rejection joins the comment in the Feedback section');
  const chip = page.locator('#entity-Person .comment-button').first();
  assert(await chip.locator('.feedback-count--reject').innerText() === '1' && await chip.locator('.feedback-count:not(.feedback-count--reject)').innerText() === '1'
    && await chip.getAttribute('title') === '1 rejection · 1 comment', 'the header chip counts feedback by kind with an icon each, the words in its tooltip');
  assert(await panel.locator('[data-action="approve-item"]:has-text("Approve Person")').count() === 0, 'rejected rows have no per-row Approve');
  assert(await panel.locator('.changes-panel-chip--rejected').count() >= 1, 'rejected items carry a rejected chip in the panel');
  assert((await panel.locator('.changes-panel-approve').innerText()).includes('Approve all except rejected'), 'approve-all says it skips rejected targets');

  // The browse lens's card has no popover, but still shows the rejection
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Browse', exact: true }).click();
  const personCard = page.locator('.dict-grid-card:has(.dict-grid-card-name:text-is("Person"))');
  assert(await personCard.locator('[data-change-icon="rejected"]').count() === 1, 'a rejected entity\'s browse-lens card carries the rejected icon');
  await page.getByRole('button', { name: 'Read', exact: true }).click();
  await nicknameTag.waitFor({ timeout: 5_000 });

  // A rejection on the entity holds its columns, so the column tag shows the rejected icon too, and says so in its tooltip
  assert(await nicknameTag.locator('[data-change-icon="rejected"]').count() === 1 && (await nicknameTag.getAttribute('title'))?.includes('rejected') === true,
    'a column of a rejected entity carries the rejected icon');
  await nicknameName.hover();
  await nicknameTag.click();
  await popover.waitFor();
  const columnRejected = await popover.innerText();
  assert(columnRejected.includes('Person is rejected') && columnRejected.includes('Nickname is not needed yet.'), 'a column popover names the rejected entity and gives its reason');
  await page.keyboard.press('Escape');

  // Withdraw
  await openPersonPopover();
  assert((await popover.innerText()).includes('Rejected') && await popover.locator('[data-action="approve"]').count() === 0, 'a rejected entity shows Rejected and no Approve');
  await page.screenshot({ path: join(SHOTS, 'rejected-popover.png') });
  await popover.locator('[data-action="withdraw"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-ignatius="feedback-section"] [data-kind="reject"]').length === 0, null, { timeout: 10_000 });
  assert(await feedbackRows.count() === 1, 'withdrawing the rejection removes it from the panel');
  assert(await nicknameTag.locator('[data-change-icon="rejected"]').count() === 0, 'withdrawing the rejection clears the column tag\'s rejected icon');
  assert((await panel.locator('.changes-panel-approve').innerText()).trim() === 'Approve', 'approve-all reads Approve again');

  // Sort order
  const noteTitles = () => panel.locator('.changes-panel-note h4').allInnerTexts();
  assert((await noteTitles()).join('|') === 'Trading names|Greet people by name', `newest first by default (${(await noteTitles()).join('|')})`);
  await panel.locator('[data-sort="oldest"]').click();
  assert((await noteTitles()).join('|') === 'Greet people by name|Trading names', 'Oldest flips the order');
  assert(await page.evaluate(() => localStorage.getItem('ignatius.changes.sort')) === 'oldest', 'the choice persists in localStorage');
  await panel.locator('[data-sort="newest"]').click();
  assert((await noteTitles())[0] === 'Trading names', 'Newest restores it');
  assert((await panel.locator('.changes-panel-reason').first().innerText()).length > 0, 'panel rows show their reason');
  const rowApprove = panel.locator('[data-action="approve-item"]:has-text("Approve Business")');
  assert(await rowApprove.count() === 1 && await rowApprove.getAttribute('title') === 'Approves every change on Business', 'an entity row has Approve <Entity> with its title');
  assert(await panel.locator('[data-action="approve-item"]:has-text("Approve Person")').count() === 2, 'each column row has Approve <Entity>');

  // Approve one entity from its popover
  await openPersonPopover();
  await popover.locator('[data-action="approve"]').click();
  await page.waitForFunction(() => !document.querySelector('.changes-panel')?.textContent?.includes('Person.nickname'), null, { timeout: 10_000 });
  const left = await panel.innerText();
  assert(!left.includes('Person.') && left.includes('Business'), 'approving Person removes its items and leaves Business');

  // A comment from a flow process dialog lands on the diagram's raw path
  await page.goto(`${BASE}/#view=flow&dfd=order-to-cash`);
  await page.reload();
  const infoBadge = 'g[data-token="proc:Issue-Invoice"] g[data-ignatius="flow-info"]';
  await page.waitForSelector(infoBadge, { timeout: 20_000 });
  await page.evaluate((selector) => {
    document.querySelector(selector)?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  }, infoBadge);
  const dialog = page.locator('.modal').first();
  await dialog.waitFor({ timeout: 5_000 });
  await dialog.locator('[data-ignatius="comment-button"]').click();
  await page.locator('[data-ignatius="feedback-popover"] textarea').fill('Does invoicing wait for payment?');
  const [posted] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/feedback') && res.request().method() === 'POST'),
    page.locator('[data-ignatius="feedback-popover"] [data-action="submit"]').click(),
  ]);
  assert(posted.status() === 201, `posting a comment from a flow process dialog returns 201 (got ${posted.status()})`);
  const flowComment = page.locator('[data-ignatius="feedback-section"] [data-ignatius="feedback-row"]', { hasText: 'Does invoicing wait for payment?' });
  await flowComment.waitFor({ timeout: 10_000 });
  const feedbackTarget = await flowComment.locator('.feedback-target').innerText();
  assert(feedbackTarget.includes('Issue Invoice') && !feedbackTarget.includes('Issue-Invoice'), `the Feedback section labels a flow node by its display name (${feedbackTarget})`);

  assert(errors.length === 0, `no page errors (${errors.join('; ')})`);
  console.log(`\nAll review UX viewer checks passed. Screenshots in ${SHOTS}`);
} finally {
  await browser.close();
  handle.stop(true);
  rmSync(root, { recursive: true, force: true });
}
