// Partial approval (docs/design/model-change-review.md): approving one entity, flow node, or diagram
// patches the stored baseline so exactly those items leave the diff.
import { join } from 'path';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApproveError, approve, approveAll, approveTargets, buildReview, createFeedback, ensureBaseline } from '../../src/model/change-store';
import { itemKey, type ChangeItem } from '../../src/model/change-review';
import { serveCommand } from '../../src/server/server';
import { addColumn, check, copyFixture, edit, finish, noteFiles, ROOT, writeNote } from '../review-fixture';

const PORT = 3351;
// Diagram paths run through the derived context diagrams, as the review items carry them.
const OTC = '__context__/__system__/order-to-cash';
const REFUND = '__context__/__system__/refund';
const AUDIT = '__context__/__system__/audit';
const CLI = join(ROOT, 'src/cli/cli.ts');

const onEntity = (entity: string) => (item: ChangeItem): boolean =>
  item.scope === 'relationship' ? item.source === entity || item.target === entity : item.scope !== 'flow' && item.scope !== 'dataflow' && item.entity === entity;
const onNode = (node: string) => (item: ChangeItem): boolean => item.scope === 'flow' && item.node === node;
const onDataflow = (name: string) => (item: ChangeItem): boolean => item.scope === 'dataflow' && item.dataflow === name;
const onDiagram = (path: string) => (item: ChangeItem): boolean => item.scope === 'flow' && item.diagramPath === path && item.node === undefined;

async function keys(dir: string): Promise<string[]> {
  return (await buildReview(dir)).items.map(itemKey).sort();
}

async function approveOnly(dir: string, label: string, targets: Parameters<typeof approveTargets>[1], on: (item: ChangeItem) => boolean): Promise<void> {
  const before = (await buildReview(dir)).items;
  check(label + ': the target has pending items first', before.some(on), before);
  const others = before.filter(item => !on(item)).map(itemKey).sort();
  await approveTargets(dir, targets);
  const after = await keys(dir);
  const left = (await buildReview(dir)).items.filter(on);
  check(label + ': no item stays on the target', left.length === 0, left);
  check(label + ': every other item is unchanged', JSON.stringify(after) === JSON.stringify(others), { after, others });
}

const none = { entities: [], nodes: [], diagrams: [], dataflows: [] };
const dir = copyFixture();
await ensureBaseline(dir);

addColumn(dir, 'data/identity/Person.md', 'nickname');
edit(dir, 'data/identity/Person.md', 'predicate: { fwd: is realized as, rev: is a }', 'predicate: { fwd: is the person of, rev: is a }');
addColumn(dir, 'data/catalog/Product.md', 'extra');
edit(dir, 'data/identity/Party.md', 'desc: Every Party is exactly one of Business or Person', 'desc: A Party is a Business or a Person');
unlinkSync(join(dir, 'data/identity/Passport.md'));
writeFileSync(join(dir, 'data/identity/Vendor.md'), readFileSync(join(dir, 'data/identity/Business.md'), 'utf8').replace('entity: Business', 'entity: Vendor'));
edit(dir, 'flows/order-to-cash/Issue-Invoice.md', 'Bills a placed order', 'Bills the placed order');
writeFileSync(join(dir, 'flows/order-to-cash/Archive-Order.md'), '---\nprocess: Archive Order\ninputs:\n  - from: db:SalesOrder\n    data: sales_order_id\noutputs:\n  - to: db:SalesInvoice\n    data: sales_invoice_id\n---\n\nArchives.\n');
unlinkSync(join(dir, 'flows/order-to-cash/Create-Sales-Order/Validate-Customer.md'));
mkdirSync(join(dir, 'flows/audit'), { recursive: true });
writeFileSync(join(dir, 'flows/audit/index.md'), '# Audit\n');
writeFileSync(join(dir, 'flows/audit/Log-Event.md'), '---\nprocess: Log Event\ninputs:\n  - from: ext:Customer\n    data: event\noutputs:\n  - to: db:SalesInvoice\n    data: sales_invoice_id\n---\n\nLogs.\n');
rmSync(join(dir, 'flows/refund'), { recursive: true });

const all = (await buildReview(dir)).items;
const validate = all.find(i => i.scope === 'flow' && i.node === 'Validate-Customer');
check('setup: edits produce entity, relationship, subtype, node, and diagram items',
  all.some(i => i.scope === 'entity' && i.entity === 'Party' && i.fields?.includes('subtypes'))
  && all.some(i => i.scope === 'relationship' && i.kind === 'added')
  && all.some(i => i.scope === 'relationship' && i.kind === 'removed')
  && all.some(i => i.scope === 'flow' && i.kind === 'added' && i.node === 'Archive-Order')
  && validate?.kind === 'removed'
  && all.some(i => i.scope === 'flow' && i.kind === 'added' && i.diagramPath === AUDIT && i.node === undefined)
  && all.some(i => i.scope === 'flow' && i.kind === 'removed' && i.diagramPath === REFUND && i.node === undefined),
  all.map(i => itemKey(i)));

await approveOnly(dir, 'added entity with its relationships', { ...none, entities: ['Vendor'] }, onEntity('Vendor'));
await approveOnly(dir, 'removed entity with its relationships', { ...none, entities: ['Passport'] }, onEntity('Passport'));
await approveOnly(dir, 'entity with a column and a relationship edit', { ...none, entities: ['Person'] }, onEntity('Person'));
await approveOnly(dir, 'entity with a column edit', { ...none, entities: ['Product'] }, onEntity('Product'));
await approveOnly(dir, 'subtype cluster basetype', { ...none, entities: ['Party'] }, onEntity('Party'));
await approveOnly(dir, 'changed flow node', { ...none, nodes: [{ diagramPath: OTC, node: 'Issue-Invoice' }] }, onNode('Issue-Invoice'));
await approveOnly(dir, 'added flow node', { ...none, nodes: [{ diagramPath: OTC, node: 'Archive-Order' }] }, onNode('Archive-Order'));
await approveOnly(dir, 'removed flow node', { ...none, nodes: [{ diagramPath: validate?.scope === 'flow' ? validate.diagramPath : '', node: 'Validate-Customer' }] }, onNode('Validate-Customer'));
await approveOnly(dir, 'added diagram', { ...none, diagrams: [AUDIT] }, onDiagram(AUDIT));
await approveOnly(dir, 'removed diagram', { ...none, diagrams: [REFUND] }, onDiagram(REFUND));
await approveOnly(dir, 'one arrow into an added node, typed without the derived levels', { ...none, dataflows: [{ diagramPath: 'order-to-cash', dataflow: 'SalesOrder->Archive-Order' }] }, onDataflow('SalesOrder -> Archive-Order'));
const leftover = (await buildReview(dir)).items;
check('approving nodes leaves their arrows: the removed process\'s store and external nodes and the arrows of both processes remain',
  leftover.filter(i => i.scope === 'flow' && i.kind === 'removed').length === 4
  && leftover.filter(i => i.scope === 'dataflow').length === 6
  && leftover.every(i => i.scope === 'flow' || i.scope === 'dataflow'),
  leftover.map(itemKey));
await approveAll(dir);
check('approve all then empties the diff', (await buildReview(dir)).items.length === 0);

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  addColumn(d, 'data/catalog/Product.md', 'extra');
  writeNote(d, 'a.md', '---\ntitle: A\nentities:\n  Person: [nickname]\n---\n');
  writeNote(d, 'b.md', '---\ntitle: B\nentities:\n  Person: [nickname]\n  Product: [extra]\n---\n');
  writeNote(d, 'c.md', '---\ntitle: C\nentities:\n  Product: [extra]\n---\n');
  writeNote(d, 'general.md', '---\ntitle: General\n---\n');
  writeNote(d, 'broken.md', '---\ntitle: [unclosed\n---\n');
  const counts = await approveTargets(d, { ...none, entities: ['Person'] });
  check('a note whose only names are approved is deleted', !noteFiles(d).includes('a.md'), noteFiles(d));
  check('notes that still name a pending entity stay', ['b.md', 'c.md'].every(f => noteFiles(d).includes(f)), noteFiles(d));
  check('notes naming nothing and unparseable notes stay', noteFiles(d).includes('general.md') && noteFiles(d).includes('broken.md'), noteFiles(d));
  check('partial approve counts the approved items and deleted notes', counts.items === 1 && counts.notes === 1, counts);
  const review = await buildReview(d);
  check('names whose target was approved are not claims', review.claims.length === 0, review.claims);
  const seen: { approved?: { entities: string[] } } = JSON.parse(readFileSync(join(d, '.ignatius/seen.json'), 'utf8'));
  check('approved targets are recorded in seen.json', seen.approved?.entities.includes('Person') === true, seen);
  await approveTargets(d, { ...none, entities: ['Product'] });
  check('the last pending name approved deletes the remaining notes', JSON.stringify(noteFiles(d).sort()) === JSON.stringify(['broken.md', 'general.md']), noteFiles(d));
  await approve(d);
  check('a full approve clears the approved record', !existsSync(join(d, '.ignatius/seen.json')));
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  edit(d, 'data/identity/Person.md', 'predicate: { fwd: is realized as, rev: is a }', 'predicate: { fwd: is the person of, rev: is a }');
  addColumn(d, 'data/catalog/Product.md', 'extra');
  writeNote(d, 'n.md', '---\ntitle: N\nentities:\n  Person: [nickname]\n---\n');
  await createFeedback(d, { kind: 'reject', target: { entity: 'Product' }, body: 'no' });
  await createFeedback(d, { kind: 'reject', target: { entity: 'Party' }, body: '' });
  const result = await approveAll(d);
  const left = (await buildReview(d)).items;
  check('approve all skips rejected targets and names them', result.skipped.includes('Product') && result.skipped.includes('Party'), result);
  check('approve all approves every non-rejected target', !left.some(i => i.scope === 'column' && i.entity === 'Person'), left);
  check('approve all keeps a relationship that touches a rejected entity',
    left.some(i => i.scope === 'relationship' && i.source === 'Person' && i.target === 'Party') && left.some(i => i.scope === 'column' && i.entity === 'Product'), left);
  check('rejected items are flagged', left.every(i => i.rejected), left);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  writeNote(d, 'n.md', '---\ntitle: N\n---\n');
  const result = await approveAll(d);
  check('approve all with nothing rejected is a full approve', result.skipped.length === 0 && result.items === 1 && result.notes === 1 && noteFiles(d).length === 0, result);
  check('approve all with nothing rejected empties the diff', (await buildReview(d)).items.length === 0);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  addColumn(d, 'data/catalog/Product.md', 'extra');
  const handle = serveCommand(d, { port: PORT });
  const post = (body?: unknown) => fetch('http://localhost:' + PORT + '/api/approve', {
    method: 'POST',
    headers: { Origin: 'http://localhost:' + PORT, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const bad = await post({ entities: 'Person' });
    check('POST /api/approve with a malformed body is 400', bad.status === 400, bad.status);
    const badNode = await post({ nodes: [{ node: 'x' }] });
    check('POST /api/approve with a node missing its diagramPath is 400', badNode.status === 400, badNode.status);
    const partial = await post({ entities: ['Person'] });
    const counts: { items: number; notes: number } = await partial.json();
    check('POST /api/approve with entities is a partial approve returning counts', partial.status === 200 && counts.items === 1 && counts.notes === 0, counts);
    check('only the named entity left the diff', (await keys(d)).length === 1);
    const everything = await post();
    check('POST /api/approve with no body approves all', everything.status === 200 && (await keys(d)).length === 0);
    const empty = await post({});
    check('POST /api/approve with {} approves all', empty.status === 200);
  } finally {
    handle.stop(true);
  }
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  addColumn(d, 'data/catalog/Product.md', 'extra');
  addColumn(d, 'data/catalog/Subscription.md', 'plan');
  edit(d, 'flows/order-to-cash/Issue-Invoice.md', 'Bills a placed order', 'Bills the placed order');
  edit(d, 'flows/order-to-cash/Collect-Payment.md', 'Settles an invoice', 'Settles each invoice');
  const run = (...args: string[]) => spawnSync('bun', [CLI, 'approve', d, ...args], { timeout: 30_000, encoding: 'utf8' });
  const first = run('--entity', 'Person', '--entity', 'Product', '--node', 'order-to-cash/Issue-Invoice');
  check('CLI approve --entity/--node exits 0 and counts the approved items', first.status === 0 && first.stdout.includes('Approved 3 change(s), cleared 0 note(s).'), first.stdout + first.stderr);
  const left = (await buildReview(d)).items;
  check('CLI partial approve leaves only the unnamed items',
    left.length === 2 && left.some(i => i.scope === 'column' && i.entity === 'Subscription') && left.some(i => i.scope === 'flow' && i.node === 'Collect-Payment'), left);
  const bad = run('--node', 'no-slash');
  check('CLI approve rejects a --node without a diagram path', bad.status !== 0, bad.stdout + bad.stderr);
  await createFeedback(d, { kind: 'reject', target: { entity: 'Subscription' }, body: '' });
  await createFeedback(d, { kind: 'reject', target: { diagram: OTC, node: 'Collect-Payment' }, body: '' });
  const rest = run();
  check('CLI approve with no targets approves all but names the skipped', rest.status === 0 && rest.stdout.includes('Skipped: ') && !rest.stdout.includes('Skipped rejected') && rest.stdout.includes('Subscription'), rest.stdout + rest.stderr);
  check('the skipped list names a node by its authored diagram path', rest.stdout.includes('order-to-cash/Collect-Payment') && !rest.stdout.includes('__context__'), rest.stdout);
  check('CLI approve all left only the rejected items', (await buildReview(d)).items.every(i => i.rejected));
  const entityFlag = run('--entity', '--node', 'order-to-cash/Collect-Payment');
  const seenAfter: { approved?: { entities: string[] } } = JSON.parse(readFileSync(join(d, '.ignatius/seen.json'), 'utf8'));
  check('a flag value never swallows the next flag', !(seenAfter.approved?.entities ?? []).some(e => e.startsWith('--')), { out: entityFlag.stdout + entityFlag.stderr, seenAfter });
  const typo = run('--entity', 'Subscripton');
  check('CLI approve of an unknown entity exits 1 and approves nothing', typo.status === 1 && typo.stderr.includes('Subscripton'), typo.stdout + typo.stderr);
  const badNode = run('--node', 'order-to-cash/Nope');
  check('CLI approve of an unknown node names it the way it was typed', badNode.status === 1 && badNode.stderr.includes('"order-to-cash/Nope"') && !badNode.stderr.includes('__context__'), badNode.stderr);
}

const AUDIT_CHILD = AUDIT + '/Log-Event';

function writeAudit(dir: string): void {
  mkdirSync(join(dir, 'flows/audit/Log-Event'), { recursive: true });
  writeFileSync(join(dir, 'flows/audit/index.md'), '# Audit\n');
  const process = (name: string) => '---\nprocess: ' + name + '\ninputs:\n  - from: ext:Customer\n    data: event\noutputs:\n  - to: db:SalesInvoice\n    data: sales_invoice_id\n---\n\n' + name + '.\n';
  writeFileSync(join(dir, 'flows/audit/Log-Event.md'), process('Log Event'));
  writeFileSync(join(dir, 'flows/audit/Log-Event/index.md'), '# Log Event\n');
  writeFileSync(join(dir, 'flows/audit/Log-Event/Inner.md'), process('Inner'));
}

class NoThrow extends Error {}

async function refusal(run: () => Promise<unknown>): Promise<Error | null> {
  try {
    await run();
    return new NoThrow('did not throw');
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

{
  const d = copyFixture();
  rmSync(join(d, 'flows'), { recursive: true });
  await ensureBaseline(d);
  writeAudit(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  const items = (await buildReview(d)).items;
  check('setup: a baseline with no flows sees the audit tree as added diagrams', items.some(i => i.scope === 'flow' && i.diagramPath === AUDIT && i.node === undefined), items.map(itemKey));
  await createFeedback(d, { kind: 'reject', target: { entity: 'Person' }, body: '' });
  const result = await approveAll(d);
  const left = (await buildReview(d)).items;
  check('approve all inserts the missing synthetic parents of an added diagram', left.every(i => i.scope !== 'flow'), left.map(itemKey));
  check('approve all with a rejection names only the rejected target as skipped', JSON.stringify(result.skipped) === '["Person"]', result);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  writeAudit(d);
  await approveTargets(d, { ...none, diagrams: [AUDIT] });
  const left = (await buildReview(d)).items.filter(i => i.scope === 'flow');
  check('approving a diagram approves only that diagram, not its child diagrams',
    left.some(i => i.diagramPath === AUDIT_CHILD && i.node === undefined) && !left.some(i => i.diagramPath === AUDIT && i.node === undefined), left.map(itemKey));
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  writeAudit(d);
  await createFeedback(d, { kind: 'reject', target: { diagram: AUDIT_CHILD }, body: 'not yet' });
  const result = await approveAll(d);
  const left = (await buildReview(d)).items.filter(i => i.scope === 'flow');
  check('approve all approves a diagram whose child diagram is rejected', !left.some(i => i.diagramPath === AUDIT && i.node === undefined), left.map(itemKey));
  check('the rejected child diagram keeps its items', left.some(i => i.diagramPath === AUDIT_CHILD && i.node === undefined && i.rejected), left.map(itemKey));
  check('only the rejected child diagram is reported skipped', JSON.stringify(result.skipped) === '["audit/Log-Event"]', result);
}

{
  const d = copyFixture();
  writeAudit(d);
  await ensureBaseline(d);
  rmSync(join(d, 'flows/audit'), { recursive: true });
  await approveTargets(d, { ...none, diagrams: [AUDIT] });
  check('approving a removed diagram also approves its removed children', (await buildReview(d)).items.length === 0);
}

{
  const d = copyFixture();
  writeAudit(d);
  await ensureBaseline(d);
  rmSync(join(d, 'flows/audit'), { recursive: true });
  await createFeedback(d, { kind: 'reject', target: { diagram: AUDIT_CHILD }, body: '' });
  const result = await approveAll(d);
  const left = (await buildReview(d)).items;
  check('approve all holds back a removed diagram while a child diagram is rejected', left.length === 2 && result.skipped.includes('audit/Log-Event') && result.skipped.includes('audit'), { left: left.map(itemKey), result });
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  const pending = (await buildReview(d)).items.length;
  const unknown: [string, Parameters<typeof approveTargets>[1]][] = [
    ['entity', { ...none, entities: ['Persn'] }],
    ['flow node', { ...none, nodes: [{ diagramPath: OTC, node: 'Issue-Invoce' }] }],
    ['diagram', { ...none, diagrams: ['__context__/__system__/nope'] }],
  ];
  for (const [what, targets] of unknown) {
    const refused = await refusal(() => approveTargets(d, targets));
    check('an unknown ' + what + ' is refused', refused instanceof ApproveError, refused?.message);
  }
  const seenPath = join(d, '.ignatius/seen.json');
  const seen: { approved?: { entities: string[]; nodes: unknown[] } } = existsSync(seenPath) ? JSON.parse(readFileSync(seenPath, 'utf8')) : {};
  check('an unknown target is not recorded as approved', (seen.approved?.entities.length ?? 0) === 0 && (seen.approved?.nodes.length ?? 0) === 0, seen);
  check('refused targets leave every item pending', (await buildReview(d)).items.length === pending);

  const handle = serveCommand(d, { port: PORT });
  try {
    const res = await fetch('http://localhost:' + PORT + '/api/approve', {
      method: 'POST',
      headers: { Origin: 'http://localhost:' + PORT, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ entities: ['Persn'] }),
    });
    check('POST /api/approve of an unknown entity is 400', res.status === 400, res.status);
  } finally {
    handle.stop(true);
  }
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  for (const file of ['identity/Person', 'identity/Party', 'identity/Business', 'identity/Identity', 'identity/SSN', 'catalog/Product', 'catalog/Subscription', 'transactional/Payment', 'transactional/SalesOrder', 'transactional/SalesInvoice']) {
    addColumn(d, 'data/' + file + '.md', 'extra');
  }
  writeNote(d, 'keep.md', '---\ntitle: Keep\nentities:\n  Person: [extra]\n  Product: [extra]\n---\n');
  const racers: Promise<unknown>[] = [];
  const approving = approveTargets(d, { ...none, entities: ['Person'] });
  for (let i = 0; i < 150; i++) {
    racers.push(buildReview(d));
    await sleep(1);
  }
  await Promise.all([approving, ...racers]);
  const seen: { approved?: { entities: string[] } } = JSON.parse(readFileSync(join(d, '.ignatius/seen.json'), 'utf8'));
  check('a review building while an approve runs cannot erase the approved record', seen.approved?.entities.includes('Person') === true, seen);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  rmSync(join(d, 'flows/order-to-cash'), { recursive: true });
  const before = (await buildReview(d)).items.filter(i => i.scope === 'flow' && i.diagramPath.startsWith(OTC) && i.node === undefined);
  check('setup: a removed diagram and its removed sub-DFD are pending', before.length === 2, before.map(itemKey));
  await approveTargets(d, { ...none, diagrams: [OTC] });
  const left = (await buildReview(d)).items.filter(i => i.scope === 'flow' && i.diagramPath.startsWith(OTC));
  check('approving only a removed diagram also approves its removed sub-DFDs', left.length === 0, left.map(itemKey));
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  rmSync(join(d, 'flows/order-to-cash'), { recursive: true });
  await createFeedback(d, { kind: 'reject', target: { diagram: OTC + '/Create-Sales-Order' }, body: '' });
  const refused = await refusal(() => approveTargets(d, { ...none, diagrams: [OTC] }));
  check('approving a removed diagram whose sub-DFD is rejected names that sub-DFD', refused instanceof ApproveError && refused.message.includes('order-to-cash/Create-Sales-Order') && !refused.message.includes('__context__'), refused?.message);
  check('a refused approve leaves both diagrams pending', (await buildReview(d)).items.filter(i => i.scope === 'flow' && i.node === undefined).length === 2);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Business.md', 'extra');
  addColumn(d, 'data/identity/Person.md', 'extra');
  writeNote(d, 'both.md', '---\ntitle: Both\nentities:\n  Business: [extra]\n  Person: [extra]\n---\n');
  await approveTargets(d, { ...none, entities: ['Business'] });
  check('setup: a note naming the still-pending Person survives', noteFiles(d).includes('both.md'), noteFiles(d));
  rmSync(join(d, '.ignatius/changes/both.md'));
  await buildReview(d);
  writeNote(d, 'again.md', '---\ntitle: Again\nentities:\n  Business: [extra]\n---\n');
  const claims = (await buildReview(d)).claims;
  check('an approved target no surviving note names no longer exempts a later note', claims.some(c => c.entity === 'Business'), claims);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  edit(d, 'flows/order-to-cash/Issue-Invoice.md', 'Bills a placed order', 'Bills the placed order');
  writeFileSync(join(d, 'flows/order-to-cash/Archive-Order.md'), '---\nprocess: Archive Order\ninputs:\n  - from: db:SalesOrder\n    data: sales_order_id\noutputs:\n  - to: db:SalesInvoice\n    data: sales_invoice_id\n---\n\nArchives.\n');
  writeNote(d, 'flow.md', '---\ntitle: Flow\nflows:\n  order-to-cash: [Issue-Invoice, Archive-Order]\n---\n');
  await approveTargets(d, { ...none, nodes: [{ diagramPath: OTC, node: 'Issue-Invoice' }] });
  check('setup: a note naming the still-pending Archive-Order survives', noteFiles(d).includes('flow.md'), noteFiles(d));
  const kept = (await buildReview(d)).claims;
  check('an approved node is no claim while a surviving note names its diagram', !kept.some(c => c.node === 'Issue-Invoice'), kept);
  rmSync(join(d, '.ignatius/changes/flow.md'));
  await buildReview(d);
  writeNote(d, 'again.md', '---\ntitle: Again\nflows:\n  order-to-cash: [Issue-Invoice]\n---\n');
  const later = (await buildReview(d)).claims;
  check('an approved node no surviving note names no longer exempts a later note', later.some(c => c.node === 'Issue-Invoice'), later);
}

finish('partial approve');
