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

/** The toolbar's opacity once its reveal or hide transition has finished. */
function toolbarOpacity(button: Locator) {
  return button.evaluate(async el => {
    const toolbar = el.parentElement!;
    await Promise.all(toolbar.getAnimations().map(animation => animation.finished.catch(() => undefined)));
    return getComputedStyle(toolbar).opacity;
  });
}

async function hoverName(button: Locator) {
  const name = button.locator('../..');
  await name.hover();
  assert.equal(await toolbarOpacity(button), '1', 'hovering the name reveals its copy button');
}

async function assertCentered(button: Locator, label: Locator) {
  const icon = await button.boundingBox();
  const text = await label.boundingBox();
  assert.ok(icon && text, 'copy button and label both have layout boxes');
  assert.ok(Math.abs(icon.y + (icon.height - text.height) / 2 - text.y) <= 1, 'copy icon is vertically centered on its label');
}

async function assertNoIndent(button: Locator, nameSelector: string) {
  const offset = await button.evaluate((el, selector) => {
    const copy = el.parentElement!;
    const wrapper = copy.parentElement!;
    const name = wrapper.querySelector(selector)!;
    const before = name.getBoundingClientRect().x;
    const next = copy.nextSibling;
    copy.remove();
    const after = name.getBoundingClientRect().x;
    wrapper.insertBefore(copy, next);
    return before - after;
  }, nameSelector);
  assert.ok(Math.abs(offset) <= 1, `copy control must not indent ${nameSelector}: ${offset}px`);
}

async function assertClear(button: Locator) {
  const problems = await button.evaluate(el => {
    const icon = el.getBoundingClientRect();
    const found = [icon.left + 2, icon.right - 2].flatMap(x =>
      [icon.top + 2, icon.bottom - 2].map(y => {
        const hit = document.elementFromPoint(x, y);
        return el.contains(hit) ? null : `${Math.round(x)},${Math.round(y)} hit ${hit?.tagName}.${hit?.getAttribute('class')}`;
      })).filter(Boolean);
    const label = document.createRange();
    label.setStart(el.parentElement!.parentElement!, 0);
    label.setEndBefore(el.parentElement!);
    const text = label.getBoundingClientRect();
    if (text.width === 0) found.push('has no label before it');
    const covered = Math.min(icon.right, text.right) - Math.max(icon.left, text.left);
    if (covered > 0.5) found.push(`covers its label by ${covered.toFixed(1)}px`);
    return found;
  });
  assert.deepEqual(problems, [], `${await button.getAttribute('aria-label')} is fully clickable and leaves its label readable`);
}

async function assertTableCopiesClear(scope: Locator) {
  await scope.evaluate(el => el.querySelectorAll('details').forEach(d => { d.open = true; }));
  const buttons = await scope.locator('table .schema-copy > button').all();
  assert.ok(buttons.length > 0, 'the scope renders table copy buttons');
  for (const button of buttons) {
    await button.evaluate(el => el.parentElement!.parentElement!.scrollIntoView({ block: 'center' }));
    await hoverName(button);
    await assertClear(button);
  }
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
    await page.mouse.move(0, 0);
    assert.equal(await toolbarOpacity(dictTable), '0', 'copy buttons are hidden at rest');
    await hoverName(dictTable);
    const heading = (await section.getByRole('heading', { name: table, exact: true, level: 2 }).boundingBox())!;
    const icon = (await dictTable.boundingBox())!;
    assert.ok(icon.x >= heading.x + heading.width, 'the toolbar sits to the right of the heading');

    await assertTableCopiesClear(section);
    await assertTableCopiesClear(page.locator('.dict-entity-section:has(.dict-examples-table-wrap .schema-copy)').first());
    await assertTableCopiesClear(page.locator('section[id^="process-"]:has(.flow-table-wrap .schema-copy)').first());

    if (shots) {
      mkdirSync(shots, { recursive: true });
      await section.evaluate(el => el.scrollIntoView({ block: 'start' }));
      await hoverName(dictColumn);
      await page.screenshot({ path: join(shots, 'dictionary-copy.png') });
    }
    await hoverName(dictTable);
    await copy(page, dictTable, table);
    await page.mouse.move(0, 0);
    assert.equal(await toolbarOpacity(dictTable), '0', 'leaving the name hides a mouse-activated copy button');
    await copy(page, dictColumn, column, true);
    assert.equal(await page.getByRole('dialog').count(), 0, 'copying a dictionary name does not open a dialog');

    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    const nav = page.getByRole('navigation', { name: 'Entity and process navigation' });
    const beforeSidebarCopy = await page.evaluate(() => location.hash);
    const navCopy = nav.getByRole('button', { name: 'Copy table name: SalesOrder', exact: true });
    await hoverName(navCopy);
    const coveredNavNames = await nav.evaluate(panel => [...panel.querySelectorAll('.dict-nav-table')].flatMap(row => {
      const text = document.createRange();
      text.selectNodeContents(row.querySelector('.dict-nav-link')!);
      const icon = row.querySelector('.schema-copy > button')!.getBoundingClientRect();
      return icon.left >= text.getBoundingClientRect().right ? [] : [row.textContent];
    }));
    assert.deepEqual(coveredNavNames, [], 'no sidebar copy button covers its table name');
    await copy(page, navCopy, 'SalesOrder');
    assert.equal(await page.evaluate(() => location.hash), beforeSidebarCopy, 'sidebar copy does not navigate to the table');
    await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();

    await page.getByRole('button', { name: 'Browse', exact: true }).click();
    const card = page.locator(`.dict-grid-card[data-entity-id="${table}"]`);
    for (const [kind, name] of [['table', table], ['column', column]] as const) {
      const button = card.getByRole('button', { name: `Copy ${kind} name: ${name}`, exact: true });
      await hoverName(button);
      await copy(page, button, name);
    }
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
    // waitForFunction resolves only once the callback returns the truthy position.
    const { x, y } = (await position.jsonValue()) as { x: number; y: number };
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

    await assertNoIndent(modalTable, 'h1');
    await assertNoIndent(modalColumn, 'code');
    await hoverName(modalTable);
    await assertCentered(modalTable, title);
    await assertClear(modalTable);
    if (shots) await page.screenshot({ path: join(shots, 'graph-detail-copy.png') });
    await copy(page, modalTable, table);
    await hoverName(modalColumn);
    await assertClear(modalColumn);
    if (shots) await page.screenshot({ path: join(shots, 'graph-detail-column-copy.png') });
    await assertCentered(modalColumn, modalColumn.locator('../..').locator('code'));
    await copy(page, modalColumn, column);
    await title.waitFor();

    const columnName = modalColumn.locator('../..').locator('code');
    const columnComment = modalColumn.locator('..').locator('[data-ignatius="comment-button"]');
    await hoverName(modalColumn);
    const nameBox = (await columnName.boundingBox())!;
    const commentBox = (await columnComment.boundingBox())!;
    assert.ok(commentBox.x > nameBox.x + nameBox.width && Math.abs(commentBox.y + commentBox.height / 2 - (nameBox.y + nameBox.height / 2)) <= 2,
      'the column comment button floats on the name line instead of wrapping below it');
    await columnComment.click();
    const feedbackPopover = page.locator('[data-ignatius="feedback-popover"]');
    await feedbackPopover.waitFor();
    await page.mouse.move(0, 0);
    assert.ok(await feedbackPopover.evaluate(pop => {
      const { x, y, width, height } = pop.getBoundingClientRect();
      return pop.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), 'the comment popover stays visible and usable after the pointer leaves the name');
    if (shots) await page.screenshot({ path: join(shots, 'graph-column-comment-popover.png') });
    await columnComment.click();
    await feedbackPopover.waitFor({ state: 'detached' });

    await assertTableCopiesClear(dialog);
    assert.ok(await dialog.locator('details.modal-examples th .schema-copy > button').count() > 0, 'the modal sweep covered the examples headers');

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
    await assertTableCopiesClear(storeDetail);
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
    await assertTableCopiesClear(page.getByRole('dialog'));
    const contractCopy = flowContract.getByRole('button', { name: 'Copy column name: sales_invoice_id', exact: true });
    await hoverName(contractCopy);
    if (shots) await page.screenshot({ path: join(shots, 'flow-contract-copy.png') });
    await copy(page, contractCopy, 'sales_invoice_id');
    const contractTitle = page.getByRole('dialog').locator('.schema-name-heading').getByRole('button', { name: 'Copy table name: SalesInvoice', exact: true });
    await hoverName(contractTitle);
    await copy(page, contractTitle, 'SalesInvoice');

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
    assert.equal(await page.locator('aside.changes-panel').getByRole('button', { name: /^Copy (table|column) name:/ }).count(), 0, 'the Changes panel has no copy buttons');
    if (shots) await page.locator('aside.changes-panel').screenshot({ path: join(shots, 'changes-panel.png') });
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
    await changedColumn.locator('.schema-name').hover();
    await changedColumn.locator('.change-tag--button').click();
    const popover = page.getByRole('dialog', { name: 'Why this changed', exact: true });
    await popover.waitFor();
    assert.equal(await popover.getByRole('button', { name: /^Copy (table|column) name:/ }).count(), 0, 'the review popover has no copy buttons');

    const touch = await browser.newPage({ hasTouch: true });
    await touch.goto(`${base}/#view=graph&entity=${table}`);
    const touchDialog = touch.getByRole('dialog', { name: 'SO Line' });
    const touchCopy = touchDialog.getByRole('button', { name: `Copy table name: ${table}`, exact: true });
    const opacity = () => toolbarOpacity(touchCopy);
    assert.equal(await opacity(), '0', 'touch does not show copy icons at rest');
    await touchDialog.getByRole('heading', { name: 'SO Line', exact: true }).tap();
    assert.equal(await opacity(), '1', 'tapping the name reveals its copy icon');
    await touch.close();
  } finally {
    await browser.close();
  }
} finally {
  handle.stop(true);
  rmSync(root, { recursive: true, force: true });
}
console.log('PASS: hover and focus reveal schema copy controls; approval UI has none');
