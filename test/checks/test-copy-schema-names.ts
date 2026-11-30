import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { serveCommand } from '../../src/server/server';

const root = mkdtempSync(join(tmpdir(), 'ignatius-copy-schema-'));
const fixture = resolve('models/key-inherited');
const model = join(root, 'model');
const port = 3358;
const base = `http://localhost:${port}`;
const shots = process.env.COPY_SCHEMA_SHOTS;
const table = 'SO_Line';
const column = 'sales_order_id';

async function copy(page: Page, button: Locator, expected: string, keyboard = false) {
  await page.evaluate(() => navigator.clipboard.writeText('not copied yet'));
  if (keyboard) {
    for (let i = 0; i < 40 && !await button.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Tab');
    }
    assert.ok(await button.evaluate(el => el === document.activeElement), `Tab reaches the copy button for ${expected}`);
    await page.keyboard.press('Enter');
  } else {
    await button.click();
  }
  await page.waitForFunction(value => navigator.clipboard.readText().then(text => text === value), expected);
}

async function followsName(button: Locator, name: string, wrapped = false) {
  const adjacent = await button.evaluate((el, { name, wrapped }) => {
    const group = el.closest('.review-schema-name');
    const copy = el.closest('.schema-copy');
    if (!group || !copy) return false;
    const range = document.createRange();
    range.selectNodeContents(group);
    range.setEndBefore(copy);
    const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
    const text = rects.at(-1);
    const first = rects[0];
    if (!text || !first || range.toString() !== name) return false;
    const icon = el.getBoundingClientRect();
    return (!wrapped || text.top > first.bottom)
      && icon.left >= text.right - 1 && icon.left - text.right < 8
      && icon.top < text.bottom && icon.bottom > text.top;
  }, { name, wrapped });
  assert.ok(adjacent, `copy button appears immediately after ${name}, on the same line`);
}

cpSync(fixture, model, { recursive: true, filter: source => source !== join(fixture, '.ignatius') });
const handle = serveCommand(model, { port });
try {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/#view=dict&section=entity:${table}`);
    const section = page.locator(`#entity-${table}`);
    await section.getByRole('heading', { name: table, exact: true, level: 2 }).waitFor();
    const dictTable = section.locator('.dict-entity-header').getByRole('button', { name: `Copy table name: ${table}`, exact: true });
    const dictColumn = section.locator('.dict-attr-table').getByRole('button', { name: `Copy column name: ${column}`, exact: true });

    if (shots) {
      mkdirSync(shots, { recursive: true });
      await section.evaluate(el => el.scrollIntoView({ block: 'start' }));
      await dictColumn.hover();
      await page.screenshot({ path: join(shots, 'dictionary-copy.png') });
    }
    await copy(page, dictTable, table);
    await copy(page, dictColumn, column, true);
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a dictionary name does not open a dialog');

    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    const nav = page.getByRole('navigation', { name: 'Entity and process navigation' });
    const beforeSidebarCopy = await page.evaluate(() => location.hash);
    await copy(page, nav.getByRole('button', { name: 'Copy table name: SalesOrder', exact: true }), 'SalesOrder');
    assert.equal(await page.evaluate(() => location.hash), beforeSidebarCopy, 'sidebar copy does not navigate to the table');
    await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();

    await page.getByRole('button', { name: 'Browse', exact: true }).click();
    const card = page.locator(`.dict-grid-card[data-entity-id="${table}"]`);
    await copy(page, card.getByRole('button', { name: `Copy table name: ${table}`, exact: true }), table);
    await copy(page, card.getByRole('button', { name: `Copy column name: ${column}`, exact: true }), column);
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a browse card does not open its dialog');

    await page.goto(`${base}/#view=graph`);
    const position = await page.waitForFunction(id => {
      const node = window.__IGNATIUS_CY__?.$id(id);
      const panel = document.querySelector('.graph-panel')?.getBoundingClientRect();
      if (!node?.nonempty() || !panel) return false;
      const box = node.renderedBoundingBox({ includeLabels: false });
      if (box.x1 < 1 || box.y1 < 100 || box.x2 > panel.width - 21 || box.y2 > panel.height - 40) return false;
      return { x: panel.left + (box.x1 + box.x2) / 2, y: panel.top + (box.y1 + box.y2) / 2 };
    }, table);
    const { x, y } = await position.jsonValue();
    await page.mouse.move(x, y);
    const graphCopy = page.locator('.graph-schema-copy').getByRole('button', { name: `Copy table name: ${table}`, exact: true });
    await graphCopy.waitFor();
    const target = (await graphCopy.boundingBox())!;
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
    assert.ok(await graphCopy.isVisible(), 'the graph copy target stays visible as the pointer moves to it');
    if (shots) await page.screenshot({ path: join(shots, 'graph-node-copy.png') });
    await copy(page, graphCopy, table);
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a node does not open its dialog');

    const graphSearch = page.getByRole('searchbox', { name: 'Search graph' });
    await graphSearch.fill(table);
    await graphSearch.press('Enter');
    await copy(page, page.locator('.graph-search-table').getByRole('button', { name: `Copy table name: ${table}`, exact: true }), table, true);
    await graphSearch.press('Escape');

    await page.goto(`${base}/#view=graph&entity=${table}`);
    const dialog = page.getByRole('dialog');
    const title = dialog.getByRole('heading', { name: 'SO Line', exact: true });
    await title.waitFor();
    const modalTable = dialog.locator('.modal-header').getByRole('button', { name: `Copy table name: ${table}`, exact: true });
    const modalColumn = dialog.locator('.doc-section table').getByRole('button', { name: `Copy column name: ${column}`, exact: true }).first();

    if (shots) {
      await modalTable.hover();
      await page.screenshot({ path: join(shots, 'graph-detail-copy.png') });
    }
    await copy(page, modalTable, table);
    await copy(page, modalColumn, column);
    await title.waitFor();

    await page.goto(`${base}/#view=flow&dfd=order-to-cash&flowview=connected&collapse=stores`);
    const store = page.locator('g[data-token="db:SalesInvoice"] g[data-node-type="store"]').first();
    const zoom = page.getByRole('button', { name: /Current zoom/ });
    await zoom.click();
    const zoomInput = page.getByRole('textbox', { name: 'Zoom percent' });
    await zoomInput.fill('20');
    await zoomInput.press('Enter');
    const storeCopy = store.getByRole('button', { name: 'Copy table name: SalesInvoice', exact: true });
    await store.locator(':scope > text').nth(1).hover();
    const storeTarget = (await storeCopy.boundingBox())!;
    assert.ok(storeTarget.width >= 19, 'the SVG copy target stays usable at 20% zoom');
    await page.mouse.move(storeTarget.x + storeTarget.width / 2, storeTarget.y + storeTarget.height / 2, { steps: 12 });
    assert.equal(await storeCopy.evaluate(el => getComputedStyle(el.closest('.flow-schema-copy')!).opacity), '1');
    await copy(page, storeCopy, 'SalesInvoice');
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a store does not open its dialog');
    await store.locator('[data-ignatius="flow-info"]').click();
    const storeDetail = page.getByRole('dialog', { name: 'SalesInvoice', exact: true });
    await storeDetail.waitFor();
    await page.keyboard.press('Escape');
    await storeDetail.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Fit to screen' }).click();

    await page.goto(`${base}/#view=flow&dfd=order-to-cash&flowview=per-process&collapse=stores`);
    const stack = page.locator('g[data-flow-store-row="db:Payment"]').first();
    await stack.locator(':scope > rect[fill="transparent"]').hover({ position: { x: 8, y: 8 } });
    await copy(page, stack.getByRole('button', { name: 'Copy table name: Payment', exact: true }), 'Payment');
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a stack row does not open its dialog');

    await page.locator('[data-ignatius="flow-chip"]', { hasText: 'sales_invoi' }).first().click();
    const flowContract = page.getByRole('dialog').getByRole('table');
    await flowContract.waitFor();
    if (shots) await page.screenshot({ path: join(shots, 'flow-contract-copy.png') });
    await copy(page, flowContract.getByRole('button', { name: 'Copy column name: sales_invoice_id', exact: true }), 'sales_invoice_id');
    await copy(page, page.getByRole('dialog').locator('.schema-name-heading').getByRole('button', { name: 'Copy table name: SalesInvoice', exact: true }), 'SalesInvoice');

    await page.keyboard.press('Escape');
    const personFile = join(model, 'data/identity/Person.md');
    const person = readFileSync(personFile, 'utf8');
    writeFileSync(personFile, person
      .replace("Person's given name.", 'Given name shown in the directory.')
      .replace('is realized as, rev: is a', 'identifies, rev: is a'));
    await page.reload();
    await page.goto(`${base}/#view=graph`);
    const changeRow = page.locator('[data-ignatius="changes-item"]', { hasText: 'Person.first_name — column changed' });
    const relationship = page.locator('[data-ignatius="changes-item"]', { hasText: 'Person → Party (party_id) — relationship changed' });
    await changeRow.waitFor();
    await relationship.waitFor();
    for (const [row, kind, name] of [
      [changeRow, 'table', 'Person'],
      [changeRow, 'column', 'first_name'],
      [relationship, 'table', 'Person'],
      [relationship, 'table', 'Party'],
      [relationship, 'column', 'party_id'],
    ] as const) {
      await followsName(row.getByRole('button', { name: `Copy ${kind} name: ${name}`, exact: true }), name);
    }
    if (shots) await page.locator('aside.changes-panel').screenshot({ path: join(shots, 'changes-panel-copy.png') });
    const beforeReviewCopy = page.url();
    await copy(page, changeRow.getByRole('button', { name: 'Copy table name: Person', exact: true }), 'Person');
    await copy(page, changeRow.getByRole('button', { name: 'Copy column name: first_name', exact: true }), 'first_name');
    await copy(page, relationship.getByRole('button', { name: 'Copy table name: Party', exact: true }), 'Party');
    await copy(page, relationship.getByRole('button', { name: 'Copy column name: party_id', exact: true }), 'party_id');
    assert.equal(page.url(), beforeReviewCopy, 'copying a review identifier does not navigate');
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a review identifier does not open a dialog');
    assert.ok(await changeRow.locator('time[title]').evaluate(time => {
      const rect = time.getBoundingClientRect();
      return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === time;
    }), 'the row timestamp still exposes its tooltip on hover');
    const openChangedEntity = changeRow.getByRole('button', { name: /^Person\.first_name — column changed/ });
    await changeRow.locator('time[title]').click();
    const changedEntity = page.getByRole('dialog', { name: 'Person', exact: true });
    await changedEntity.waitFor();
    await page.keyboard.press('Escape');
    await changedEntity.waitFor({ state: 'detached' });
    assert.ok(await openChangedEntity.evaluate(el => el === document.activeElement), 'closing the dialog restores focus to the row opener');
    await page.keyboard.press('Enter');
    await changedEntity.waitFor();
    const changedColumn = changedEntity.locator('tr', { hasText: 'first_name' }).first();
    await changedColumn.locator('.change-tag--button').click();
    const popover = page.getByRole('dialog', { name: 'Why this changed', exact: true });
    await followsName(popover.getByRole('button', { name: 'Copy column name: first_name', exact: true }), 'first_name');
    await copy(page, popover.getByRole('button', { name: 'Copy column name: first_name', exact: true }), 'first_name');
    assert.ok(await popover.isVisible(), 'copying from a change popover keeps it open');
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await changedEntity.waitFor({ state: 'detached' });

    const longColumn = 'preferred_name_as_shown_to_staff_in_the_customer_directory_and_in_customer_service_messages';
    writeFileSync(personFile, person.replace('examples:', `  ${longColumn}:\n    type: text\nexamples:`));
    await page.reload();
    const longRow = page.locator('[data-ignatius="changes-item"]', { hasText: `Person.${longColumn} — column added` });
    const longCopy = longRow.getByRole('button', { name: `Copy column name: ${longColumn}`, exact: true });
    await longCopy.waitFor();
    await followsName(longCopy, longColumn, true);
    await copy(page, longCopy, longColumn);
  } finally {
    await browser.close();
  }
} finally {
  handle.stop(true);
  rmSync(root, { recursive: true, force: true });
}
console.log('PASS: dictionary, graph, flows and review copy exact schema names without navigating');
