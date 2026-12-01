// Arrows, stack members, flow node dialogs and example rows carry the same change tag, reasons, approve, reject and
// comment controls as entities and columns; Cmd/Ctrl+Enter sends a comment. Shots: tmp/dataflow-review-viewer/.

import { chromium } from 'playwright';
import { resolve, join } from 'path';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { serveCommand } from '../../src/server/server';

const ROOT = resolve(import.meta.dir, '../..');
const BUNDLE = join(ROOT, 'dist/static/index.js');
const FIXTURE = join(ROOT, 'models/key-inherited');
const SHOTS = join(ROOT, 'tmp', 'dataflow-review-viewer');
const PORT = 3353;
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

const root = mkdtempSync(join(tmpdir(), 'ignatius-dataflow-review-'));
const dir = join(root, 'model');
const leftovers = new Set([join(FIXTURE, '.ignatius'), join(FIXTURE, '.gitignore')]);
cpSync(FIXTURE, dir, { recursive: true, filter: source => !leftovers.has(source) });
const edit = (file: string, from: string, to: string) => {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  if (!text.includes(from)) fail(`fixture edit: "${from}" not found in ${file}`);
  writeFileSync(path, text.replace(from, to));
};

const handle = serveCommand(dir, { port: PORT });
const browser = await chromium.launch();
const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';

try {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !existsSync(join(dir, '.ignatius/baseline.json'))) await Bun.sleep(200);
  assert(existsSync(join(dir, '.ignatius/baseline.json')), 'serve writes the baseline');

  edit('flows/order-to-cash/Issue-Invoice.md', 'data: [party_id, sales_invoice_id, issued_at, total]', 'data: [party_id, sales_invoice_id, issued_at]');
  edit('flows/order-to-cash/Issue-Invoice.md', 'data: invoice\n', 'data: invoice pdf\n');
  edit('flows/order-to-cash/Issue-Invoice.md', 'number: 2\n', 'number: 2\ndescription: "Bills the customer for a confirmed order."\n');
  edit('stores/gateway-log.md', 'title: Payment Gateway Log', 'title: Payment Gateway Log\ndescription: Raw gateway responses.');
  edit('data/identity/Person.md', 'last_name: Okonkwo', 'last_name: Okonkwo-Reyes');
  edit('flows/order-to-cash/Collect-Payment.md', 'data: gateway transaction reference, HTTP status, raw response', 'data: gateway transaction reference, HTTP status, raw response, latency');
  edit('flows/order-to-cash/Collect-Payment.md', '{ card: "****1234", amount: 199.00, currency: USD }', '{ card: "****1234", amount: 249.00, currency: USD }');
  // Stack members sort by token, and `cache:` sorts before `db:`: the contract dialog's first edge is not a table.
  writeFileSync(join(dir, 'stores/session-cache.md'), '---\nkind: cache\ntitle: Session Cache\n---\n\nPayment sessions in flight.\n');
  edit('flows/order-to-cash/Collect-Payment.md', 'outputs:\n', 'outputs:\n  - to: cache:session-cache\n    label: payment session\n    data: session id, expiry\n');
  // Two new arrows on one pair share a name; the Changes panel lists both without a key clash.
  edit('flows/order-to-cash/Create-Sales-Order.md', 'outputs:\n', 'outputs:\n  - to: ext:Customer\n    data: order acknowledgement\n  - to: ext:Customer\n    data: delivery estimate\n');
  mkdirSync(join(dir, '.ignatius/changes'), { recursive: true });
  writeFileSync(join(dir, '.ignatius/changes/invoice-contract.md'), [
    '---',
    'title: Invoice contract',
    'entities:',
    '  Person:',
    '    examples: Marcus goes by both family names.',
    'flows:',
    '  order-to-cash:',
    '    nodes:',
    '      Issue-Invoice: Invoices describe what they bill.',
    '      gateway-log: Says what the log holds.',
    '    dataflows:',
    '      Issue-Invoice -> SalesInvoice: The total moves to the statement.',
    '      Issue-Invoice -> Customer: Customers get a PDF.',
    '---',
    '',
    'Invoice changes.',
    '',
  ].join('\n'));
  await Bun.sleep(1_000);

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  // A navigation cancels the SSE refetch in flight, which the app logs as "Failed to fetch"; anything else is a defect.
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('Failed to fetch')) errors.push(message.text()); });
  const modal = page.locator('.modal').first();
  const popover = page.locator('[data-ignatius="change-popover"]');
  const feedbackRows = page.locator('[data-ignatius="feedback-section"] [data-ignatius="feedback-row"]');

  await page.goto(`${BASE}/#view=flow&dfd=order-to-cash`);
  await page.waitForSelector('g[data-token="proc:Issue-Invoice"]', { timeout: 20_000 });
  const marked = await page.locator('[data-ignatius="flow-svg"] g[data-contract][data-change="changed"]').count();
  assert(marked >= 2, `changed arrows are marked on the diagram (${marked})`);
  // The line, its head, and its label border pulse in the change color, so a thin or straight arrow reads as changed; no glow.
  const edgeMarks = () => page.evaluate(() => [...document.querySelectorAll('[data-ignatius="flow-svg"] g[data-contract][data-change]')].map(g => {
    const line = g.querySelector('path.flow-edge-line');
    const markerId = line?.getAttribute('marker-end')?.match(/#([^)]+)/)?.[1] ?? '';
    const head = document.querySelector(`marker#${markerId} path`);
    return {
      change: g.getAttribute('data-change'),
      unexplained: g.getAttribute('data-unexplained') === 'true',
      markerId,
      line: line ? { animation: getComputedStyle(line).animationName, stroke: getComputedStyle(line).stroke } : null,
      // Safari draws fill="context-stroke" black, so the head must carry its own class and fill.
      head: head ? { animation: getComputedStyle(head).animationName, fill: getComputedStyle(head).fill, attr: head.getAttribute('fill') } : null,
      halo: g.querySelectorAll('.flow-glow').length,
    };
  }));
  const moving = await edgeMarks();
  assert(moving.length >= 2 && moving.every(m => m.halo === 0
    && m.markerId === `arrow-${m.change}${m.unexplained ? '-unexplained' : ''}`
    && m.line?.animation === (m.unexplained ? 'flow-line-swap' : 'flow-line-pulse')
    && m.head?.animation === (m.unexplained ? 'flow-head-swap' : 'flow-head-pulse') && m.head.attr === null),
    `a changed arrow's line and head pulse in the change color, swapping with red when no note covers it (${JSON.stringify(moving)})`);
  const chipAnimations = await page.locator('[data-ignatius="flow-chip"] rect.flow-chip-box').evaluateAll(rects => rects.map(r => getComputedStyle(r).animationName));
  assert(chipAnimations.length >= 2 && chipAnimations.every(a => a === 'flow-line-pulse' || a === 'flow-line-swap'),
    `a changed arrow's label border pulses with its line (${JSON.stringify(chipAnimations)})`);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const steady = await edgeMarks();
  const changedYellow = 'rgb(255, 196, 0)';
  const unexplainedRed = 'rgb(255, 59, 59)';
  assert(steady.every(m => m.line?.animation === 'none' && m.head?.animation === 'none'
    && (m.change !== 'changed' || (m.line.stroke === changedYellow && m.head.fill === changedYellow))),
    `under reduced motion a changed arrow's line and head hold the change color (${JSON.stringify(steady)})`);
  const steadyChips = await page.locator('[data-ignatius="flow-chip"] rect.flow-chip-box--unexplained').evaluateAll(rects => rects.map(r => [getComputedStyle(r).animationName, getComputedStyle(r).stroke]));
  assert(steadyChips.length >= 1 && steadyChips.every(([a, s]) => a === 'none' && s === unexplainedRed),
    `under reduced motion an unexplained arrow's label border holds red (${JSON.stringify(steadyChips)})`);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert(await page.locator('g[data-token="db:Person"][data-change="changed"], g[data-token*="db:Person"][data-change="changed"]').count() > 0,
    'a table store whose entity changed glows');
  await page.screenshot({ path: join(SHOTS, 'arrows.png') });

  // The arrow into SalesInvoice: its contract dialog reviews it.
  const openContract = async (chipText: string, route: string) => {
    await page.locator('[data-ignatius="flow-chip"]', { hasText: chipText }).first().click();
    await page.locator('.modal', { hasText: route }).waitFor({ timeout: 5_000 });
  };
  await openContract('sales_invoi', 'Issue Invoice → Sales Invoice');
  const removedColumn = modal.locator('tr[data-change="removed"]');
  assert(await removedColumn.count() === 1 && (await removedColumn.innerText()).includes('total'), 'the contract lists the column the arrow dropped, struck out');
  const arrowReview = modal.locator('[data-ignatius="arrow-review"]');
  assert(await arrowReview.locator('.change-badge--button [data-change-icon="changed"]').count() === 1
    && await arrowReview.locator('.change-badge--button .sr-only').evaluate(el => el.textContent === 'Changed' && el.getBoundingClientRect().width <= 1),
    'the change tag is a yellow square-dot icon, its word kept for screen readers only');
  assert(await arrowReview.count() === 1, 'a single arrow takes its review controls in the dialog header');
  await arrowReview.locator('.change-badge--button').click();
  await popover.waitFor({ timeout: 5_000 });
  assert((await popover.innerText()).includes('The total moves to the statement.'), 'the arrow popover shows the arrow reason');
  await page.screenshot({ path: join(SHOTS, 'arrow-popover.png') });
  await popover.locator('[data-action="reject"]').click();
  await popover.locator('textarea').fill('Keep the total on the invoice.');
  const [rejected] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/feedback') && res.request().method() === 'POST'),
    popover.locator('textarea').press(`${modifier}+Enter`),
  ]);
  assert(rejected.status() === 201, `${modifier}+Enter sends the rejection (${rejected.status()})`);
  await page.waitForFunction(() => document.querySelector('[data-ignatius="change-popover-rejected"]') !== null, null, { timeout: 10_000 });
  assert(await popover.locator('[data-action="approve"]').count() === 0, 'a rejected arrow offers no Approve');
  await page.keyboard.press('Escape');
  assert(await modal.locator('[data-ignatius="arrow-review"] .feedback-count--reject').innerText() === '1', 'the rejection shows as a red icon and a count');
  await page.keyboard.press('Escape');

  // The arrow to the Customer: comment, then approve it alone.
  await openContract('invoice pdf', 'Issue Invoice → Customer');
  assert(await modal.locator('tr[data-change="added"]', { hasText: 'invoice pdf' }).count() === 1
    && await modal.locator('tr[data-change="removed"]', { hasText: /^invoice$/ }).count() === 1,
    'a non-table arrow shows its new data added and its old data removed');
  await page.screenshot({ path: join(SHOTS, 'arrow-data-change.png') });
  await modal.locator('[data-ignatius="arrow-review"] [data-ignatius="comment-button"]').click();
  await page.locator('[data-ignatius="feedback-popover"] textarea').fill('Should the PDF be signed?');
  const [commented] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/feedback') && res.request().method() === 'POST'),
    page.locator('[data-ignatius="feedback-popover"] textarea').press(`${modifier}+Enter`),
  ]);
  assert(commented.status() === 201, 'a comment lands on the arrow');
  await page.locator('[data-ignatius="feedback-popover"] textarea').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(1_500);
  const commentColor = await modal.locator('[data-ignatius="arrow-review"] [data-ignatius="comment-button"]').evaluate(el => getComputedStyle(el).color);
  const changedColor = await modal.locator('[data-ignatius="arrow-review"] .change-icon--changed').evaluate(el => getComputedStyle(el).color);
  assert(commentColor !== changedColor && commentColor === 'rgb(34, 211, 238)', `comments are teal, not the change yellow (${commentColor} vs ${changedColor})`);
  const countText = (await modal.locator('[data-ignatius="arrow-review"] [data-ignatius="comment-button"]').innerText()).trim();
  assert(countText === '1', `the comment button shows the icon and the count, not the word (${JSON.stringify(countText)})`);
  assert(await modal.locator('[data-ignatius="arrow-review"]').count() === 1, 'the dialog stays open after the comment refreshes the review');
  await modal.locator('[data-ignatius="arrow-review"] .change-badge--button').click();
  await popover.waitFor({ timeout: 5_000 });
  const [approved] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/approve')),
    popover.locator('[data-action="approve"]').click(),
  ]);
  assert(approved.status() === 200, `Approve in the arrow popover succeeds (${approved.status()})`);
  await page.keyboard.press('Escape');
  const arrowRows = page.locator('[data-ignatius="changes-item"]', { hasText: 'data flow' }).filter({ hasText: 'Issue Invoice' });
  await page.waitForFunction(() => !document.querySelector('.changes-panel')?.textContent?.includes('Issue Invoice → Customer — data flow'), null, { timeout: 10_000 });
  assert(await arrowRows.count() === 1 && (await arrowRows.first().innerText()).includes('Sales Invoice') && (await arrowRows.first().innerText()).toLowerCase().includes('rejected'),
    'of Issue Invoice\'s arrows, only the rejected one is left in the Changes panel');
  const arrowFeedback = feedbackRows.filter({ hasText: 'Should the PDF be signed?' });
  assert((await arrowFeedback.locator('.feedback-target').innerText()).includes('Issue Invoice → Customer'), 'the Feedback section names the arrow by its nodes');

  // A mixed stack edge led by the cache store still shows the contract table and reviews each arrow beside its store.
  if (await modal.count() > 0) await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'detached', timeout: 5_000 });
  await openContract('gateway response', 'Collect Payment →');
  assert(await modal.locator('h2', { hasText: 'Contract' }).count() === 1, 'a mixed stack edge led by a cache store shows the contract table');
  const cacheRow = modal.locator('tr', { hasText: 'session-cache' }).first();
  assert(await cacheRow.getByRole('button', { name: /^Copy (table|column) name:/ }).count() === 0
    && await modal.getByRole('button', { name: /^Copy column name:/ }).count() > 0,
    'the mixed contract offers schema copy buttons for database columns, not cache data');
  const cacheArrow = modal.locator('tr', { hasText: 'session-cache' }).first().locator('[data-ignatius="arrow-review"]');
  assert(await cacheArrow.locator('.change-badge--button').count() === 1 && await cacheArrow.locator('[data-ignatius="comment-button"]').count() === 1,
    'a mixed stack edge led by a cache store gives that arrow a change tag and a comment button');
  await page.screenshot({ path: join(SHOTS, 'stack-contract.png') });
  await page.keyboard.press('Escape');

  // The process dialog carries its node change.
  const infoBadge = 'g[data-token="proc:Issue-Invoice"] g[data-ignatius="flow-info"]';
  await page.evaluate(selector => {
    document.querySelector(selector)?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  }, infoBadge);
  await modal.waitFor({ timeout: 5_000 });
  await modal.locator('.change-badge--button').click();
  await popover.waitFor({ timeout: 5_000 });
  assert((await popover.innerText()).includes('Invoices describe what they bill.'), 'the process dialog tag opens the node reason');
  await page.screenshot({ path: join(SHOTS, 'node-dialog.png') });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // A process's example rows carry their own tag in its dialog.
  await page.evaluate(selector => {
    document.querySelector(selector)?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  }, 'g[data-token="proc:Collect-Payment"] g[data-ignatius="flow-info"]');
  await modal.waitFor({ timeout: 5_000 });
  const exampleBlocks = modal.locator('.flow-process-examples details');
  const databaseExample = exampleBlocks.filter({ hasText: 'db:PaymentMethod' });
  const externalExample = exampleBlocks.filter({ hasText: 'ext:Customer' }).first();
  assert(await databaseExample.getByRole('button', { name: 'Copy table name: PaymentMethod', exact: true }).count() === 1
    && await databaseExample.getByRole('button', { name: 'Copy column name: payment_method_id', exact: true }).count() === 1
    && await externalExample.getByRole('button', { name: /^Copy (table|column) name:/ }).count() === 0,
    'process examples offer schema copy for database examples, not external payloads');
  const processRow = modal.locator('.flow-process-examples tr.change-row--changed');
  assert(await processRow.count() === 1 && (await processRow.innerText()).includes('249') && await processRow.locator('.change-tag--button').count() === 1,
    'the changed process example row is tinted and tagged');
  await processRow.locator('.change-tag--button').click();
  await popover.waitFor({ timeout: 5_000 });
  assert(await popover.locator('[data-action="comment"]').count() === 1 && await popover.locator('[data-action="approve"], [data-action="reject"]').count() === 0,
    'a process example row popover offers Comment on the process, not Approve or Reject');
  await page.keyboard.press('Escape');

  // Rejecting the process holds its example rows: their tag shows the rejected icon and the popover names the process.
  const rejections = () => page.locator('[data-ignatius="feedback-section"] [data-kind="reject"]').count();
  const rejectionsBefore = await rejections();
  await modal.locator('.change-badge--button').first().click();
  await popover.locator('[data-action="reject"]').click();
  await popover.locator('[data-ignatius="feedback-composer"] textarea').fill('Amounts stay in cents.');
  await popover.locator('[data-ignatius="feedback-composer"] [data-action="submit"]').click();
  await page.waitForFunction(n => document.querySelectorAll('[data-ignatius="feedback-section"] [data-kind="reject"]').length === n + 1, rejectionsBefore, { timeout: 10_000 });
  await page.keyboard.press('Escape');
  assert(await processRow.locator('.change-tag--button [data-change-icon="rejected"]').count() === 1, 'a rejected process\'s example row tag carries the rejected icon');
  await processRow.locator('.change-tag--button').click();
  await popover.waitFor({ timeout: 5_000 });
  const processRejected = await popover.innerText();
  assert(processRejected.includes('Collect Payment is rejected') && processRejected.includes('Amounts stay in cents.')
    && processRejected.includes('Order To Cash / Collect Payment example'),
    `a process example row popover names its row and the rejected process by their labels, with the reason (${JSON.stringify(processRejected)})`);
  await popover.locator('[data-action="withdraw"]').click();
  await page.waitForFunction(n => document.querySelectorAll('[data-ignatius="feedback-section"] [data-kind="reject"]').length === n, rejectionsBefore, { timeout: 10_000 });
  assert(await processRow.locator('[data-change-icon="rejected"]').count() === 0, 'withdrawing the process rejection clears the row tag\'s rejected icon');
  await page.keyboard.press('Escape');
  await processRow.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, 'process-example-row.png') });
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'detached', timeout: 5_000 });

  // A non-db store in a stack: change tag and comment.
  const stack = await page.evaluate(() =>
    [...document.querySelectorAll('g[data-token^="stack:"]')].find(g => g.getAttribute('data-token')?.includes('file:gateway-log'))?.getAttribute('data-token') ?? null);
  assert(stack !== null, 'the gateway log sits in a stack');
  await page.locator(`g[data-token="${stack}"]`).first().click();
  await modal.waitFor({ timeout: 5_000 });
  const logRow = modal.locator('tr', { hasText: 'Payment Gateway Log' });
  assert(await logRow.locator('.change-badge--button').count() === 1 && await logRow.locator('[data-ignatius="comment-button"]').count() === 1,
    'a non-db stack member has a change tag and a comment button');
  await logRow.locator('[data-ignatius="comment-button"]').click();
  await page.locator('[data-ignatius="feedback-popover"] textarea').fill('Who reads this log?');
  const [storeComment] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/feedback') && res.request().method() === 'POST'),
    page.locator('[data-ignatius="feedback-popover"] [data-action="submit"]').click(),
  ]);
  assert(storeComment.status() === 201, 'a comment lands on the non-db store');
  await page.screenshot({ path: join(SHOTS, 'stack-dialog.png') });
  await page.keyboard.press('Escape');

  // Example rows in the dictionary.
  await page.goto(`${BASE}/#view=dict`);
  await page.reload();
  const examples = page.locator('#entity-Person .dict-examples');
  await examples.waitFor({ timeout: 15_000 });
  await examples.scrollIntoViewIfNeeded();
  const changedRow = examples.locator('tr.change-row--changed');
  assert(await changedRow.count() === 1 && (await changedRow.innerText()).includes('Okonkwo-Reyes'), 'the changed example row is tinted');
  await changedRow.locator('.change-tag--button').click();
  await popover.waitFor({ timeout: 5_000 });
  const rowPopover = await popover.innerText();
  assert(rowPopover.includes('party_id=3') && rowPopover.includes('Marcus goes by both family names.'), 'the row tag opens the row change and the examples reason');
  await examples.locator('summary [data-ignatius="examples-review"] .change-tag--button, summary [data-ignatius="examples-review"] .change-badge--button').first().click();
  await page.locator('[data-ignatius="change-popover-item"]').first().click();
  assert(await examples.evaluate(el => el instanceof HTMLDetailsElement && el.open), 'clicking inside the heading-line popover leaves the examples table open');
  await page.keyboard.press('Escape');
  await examples.locator('summary [data-ignatius="examples-review"] [data-ignatius="comment-button"]').click();
  const headingComposer = page.locator('[data-ignatius="feedback-popover"] textarea');
  // One space: each space toggled the table, so an even count would hide the defect.
  await headingComposer.pressSequentially('keep both');
  assert(await headingComposer.inputValue() === 'keep both' && await examples.evaluate(el => el instanceof HTMLDetailsElement && el.open),
    'typing spaces in the heading-line comment box keeps the text and leaves the examples table open');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await changedRow.locator('.change-tag--button').click();
  await popover.waitFor({ timeout: 5_000 });
  assert(await popover.locator('[data-action="approve"], [data-action="reject"]').count() === 0, 'an example row popover offers Comment, not Approve or Reject');
  await page.screenshot({ path: join(SHOTS, 'example-row.png') });
  await page.keyboard.press('Escape');
  assert(await examples.locator('summary [data-ignatius="examples-review"] [data-ignatius="comment-button"]').count() === 1,
    'the examples change tag and comment button sit on the examples heading line');
  const processRowLabel = await page.locator('[data-ignatius="changes-item"]', { hasText: 'payment details' }).first().innerText();
  assert(processRowLabel.includes('in · Customer · payment details') && !processRowLabel.includes('ext:'), `a process example row's panel label names the table by display labels (${processRowLabel})`);
  const panelChip = page.locator('.changes-panel-chip--rejected').first();
  assert(await panelChip.evaluate(el => getComputedStyle(el).borderTopStyle) === 'none', 'the Changes panel shows Rejected as red text, without a border');

  // With "Highlight changes" off, the flow dialogs hide their tags as the canvas does.
  await page.goto(`${BASE}/#view=flow&dfd=order-to-cash`);
  await page.reload();
  await page.waitForSelector('g[data-token="proc:Issue-Invoice"]', { timeout: 20_000 });
  await page.getByLabel('Highlight changes').uncheck();
  await page.evaluate(selector => {
    document.querySelector(selector)?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  }, infoBadge);
  await modal.waitFor({ timeout: 5_000 });
  assert(await modal.locator('.change-badge--button').count() === 0, 'with Highlight changes off, the process dialog shows no change tag');
  await page.keyboard.press('Escape');

  assert(errors.length === 0, `no page errors (${errors.join('; ')})`);
  console.log(`\nAll data flow review viewer checks passed. Screenshots in ${SHOTS}`);
} finally {
  await browser.close();
  handle.stop(true);
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
