// Arrows and example rows are reviewed one by one (docs/spec/model-change-review.md): each arrow and each example row
// is its own change item, notes explain them by name, and the reviewer can reject, comment on, and approve an arrow alone.
import { join } from 'path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { approveAll, buildReview, createFeedback, ensureBaseline, FeedbackInputError, parseFeedbackInput, targetLabel } from '../../src/model/change-store';
import { diffSnapshots, type ChangeItem, type ChangeReview, type ModelSnapshot, type ReviewedItem } from '../../src/model/change-review';
import { parseModels } from '../../src/model/parse';
import { parseFlows } from '../../src/flows/flow-parse';
import { check, copyFixture, edit, finish, ROOT, writeNote } from '../review-fixture';
import { dataflowChanges, drawnDataflowMarks, flowNodeMarks } from '../../src/app/logic/change-marks';

const OTC = '__context__/__system__/order-to-cash';
const CLI = join(ROOT, 'src/cli/cli.ts');
const TO_INVOICE = 'Issue-Invoice -> SalesInvoice';
const TO_CUSTOMER = 'Issue-Invoice -> Customer';

async function snapshotOf(dir: string): Promise<ModelSnapshot> {
  const { model } = await parseModels(dir);
  const { flowModel } = await parseFlows(dir);
  return { version: 1, model, flows: flowModel.diagrams };
}

async function refused(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    if (err instanceof FeedbackInputError) return err.message;
    throw err;
  }
}

const dir = copyFixture();
await ensureBaseline(dir);
edit(dir, 'flows/order-to-cash/Issue-Invoice.md', 'data: [party_id, sales_invoice_id, issued_at, total]', 'data: [party_id, sales_invoice_id, issued_at]');
edit(dir, 'flows/order-to-cash/Issue-Invoice.md', 'data: invoice\n', 'data: invoice pdf\n');
edit(dir, 'data/identity/Person.md', 'last_name: Okonkwo', 'last_name: Okonkwo-Reyes');
edit(dir, 'data/identity/Person.md', '  - party_id: 2\n    first_name: Elena\n    last_name: Vasquez\n    birthdate: "1988-03-14"\n', '');
edit(dir, 'data/identity/Person.md', 'relationships:', '  - party_id: 9\n    first_name: Ana\n    last_name: Silva\n    birthdate: "1990-01-01"\nrelationships:');

const items = (await buildReview(dir)).items;
const arrows = items.filter(i => i.scope === 'dataflow');
check('each edited arrow is one changed data flow item naming the data field',
  arrows.length === 2 && arrows.every(i => i.kind === 'changed' && JSON.stringify(i.fields) === '["data"]' && i.diagramPath === OTC)
  && arrows.some(i => i.dataflow === TO_INVOICE) && arrows.some(i => i.dataflow === TO_CUSTOMER),
  arrows);
const toInvoice = arrows.find(i => i.dataflow === TO_INVOICE);
check('a changed arrow carries the data the last approval had, so the viewer can show what left it',
  toInvoice?.scope === 'dataflow' && JSON.stringify(toInvoice.before?.data) === '["party_id","sales_invoice_id","issued_at","total"]', toInvoice);
{
  const review = await buildReview(dir);
  const otc = (await snapshotOf(dir)).flows.flatMap(function all(d): ModelSnapshot['flows'] { return [d, ...d.subDfds.flatMap(all)]; }).find(d => d.id === 'order-to-cash');
  const personStore = otc?.storeRefs.find(s => s.kind === 'db' && s.name === 'Person');
  const marks = otc ? flowNodeMarks(review, otc, OTC) : null;
  check('a table store whose entity changed glows in the diagrams that use it',
    personStore !== undefined && marks?.get('db:Person')?.change === 'changed', { personStore, marks: marks && [...marks] });
}
check('an arrow edit is not reported as a change to the process that declares it',
  !items.some(i => i.scope === 'flow' && i.node === 'Issue-Invoice'), items);

const rows = items.filter((i): i is Extract<ReviewedItem, { scope: 'example' }> => i.scope === 'example');
const row = (key: string) => rows.find(i => i.row === key);
check('example rows match by primary key: one changed, one added, one removed',
  rows.length === 3
  && row('party_id=3')?.kind === 'changed' && JSON.stringify(row('party_id=3')?.fields) === '["last_name"]' && row('party_id=3')?.index === 0
  && row('party_id=9')?.kind === 'added' && row('party_id=9')?.index === 1
  && row('party_id=2')?.kind === 'removed' && row('party_id=2')?.index === undefined,
  rows);
check('example edits no longer mark the entity itself changed', !items.some(i => i.scope === 'entity' && i.entity === 'Person'), items);

{
  const before = await snapshotOf(dir);
  const after = structuredClone(before);
  const person = after.model.nodes.find(n => n.id === 'Person');
  const first = person?.examples?.[0];
  if (first) delete first['party_id'];
  if (first) first['first_name'] = 'Changed';
  const positional = diffSnapshots(before, after).filter(i => i.scope === 'example');
  check('rows without a usable primary key match by position', positional.length === 1 && positional[0]?.scope === 'example'
    && positional[0].row === 'row 1' && positional[0].kind === 'changed', positional);
}

{
  const before = await snapshotOf(dir);
  const after = structuredClone(before);
  const otc = after.flows.flatMap(function all(d): typeof after.flows { return [d, ...d.subDfds.flatMap(all)]; }).find(d => d.id === 'order-to-cash');
  const collect = otc?.processes.find(p => p.id === 'Collect-Payment');
  const payment = collect?.examples?.in[0];
  if (payment?.rows[1]) payment.rows[1]['amount'] = 249;
  payment?.rows.push({ card: '****9999', amount: 5, currency: 'EUR' });
  const changed = diffSnapshots(before, after)
    .filter((i): i is Extract<ChangeItem, { scope: 'flow' }> => i.scope === 'flow' && i.node === 'Collect-Payment');
  const exampleOf = (kind: string) => changed.find(i => i.kind === kind && i.example !== undefined);
  check('a process example row edit is its own row item in that example table, not a process field change',
    changed.length === 2 && changed.every(i => i.example?.block === 'in · ext:Customer · payment details')
    && exampleOf('changed')?.example?.row === 'row 2' && JSON.stringify(exampleOf('changed')?.fields) === '["amount"]'
    && exampleOf('added')?.example?.index === 2,
    changed);
  const items = changed.map((i): ReviewedItem => ({ ...i, status: 'unexplained', notes: [], reasons: [], seenAt: '', rejected: false }));
  const review: ChangeReview = { items, notes: [], claims: [], noteErrors: [], feedback: [], feedbackErrors: [], removedNodes: [], removedEdges: [] };
  const marks = otc ? flowNodeMarks(review, otc, OTC) : null;
  check('an added example row marks its process changed, not added', marks?.get('proc:Collect-Payment')?.change === 'changed', marks && [...marks]);
}

writeNote(dir, 'invoice-contract.md', [
  '---',
  'title: Invoice contract',
  'entities:',
  '  Person:',
  '    examples: Rows now match the support desk records.',
  'flows:',
  '  order-to-cash:',
  '    nodes:',
  '      Issue-Invoice: Invoices stop repeating the order total.',
  '    dataflows:',
  '      Issue-Invoice->SalesInvoice: The total moves to the statement.',
  '      ghost -> nowhere: Never changed.',
  '---',
  '',
  'Context.',
].join('\n'));
writeNote(dir, 'bad-arrow.md', '---\ntitle: Bad\nflows:\n  order-to-cash:\n    dataflows: [Issue-Invoice SalesInvoice]\n---\n');
writeNote(dir, 'bad-examples.md', '---\ntitle: Bad\nentities:\n  Person:\n    examples: [a]\n---\n');

{
  const review = await buildReview(dir);
  const reasonOf = (match: (i: ChangeItem) => boolean) => review.items.find(match)?.reasons.map(r => r.text).join('|');
  check('an arrow takes its own reason, typed without spaces around ->',
    reasonOf(i => i.scope === 'dataflow' && i.dataflow === TO_INVOICE) === 'The total moves to the statement.', review.items);
  check('an arrow without its own reason falls back to the reason of the node it leaves',
    reasonOf(i => i.scope === 'dataflow' && i.dataflow === TO_CUSTOMER) === 'Invoices stop repeating the order total.', review.items);
  check('example rows take the entity examples reason',
    review.items.filter(i => i.scope === 'example').every(i => i.reasons.map(r => r.text).join() === 'Rows now match the support desk records.'), review.items);
  check('every arrow and row is explained', review.items.every(i => i.status === 'explained'), review.items.filter(i => i.status !== 'explained'));
  check('a named arrow with no change is a claim; a node whose only change is its arrows is not',
    review.claims.length === 1 && 'dataflow' in review.claims[0]! && review.claims[0].dataflow === 'ghost -> nowhere', review.claims);
  check('a malformed data flow name and a non-string examples reason are note errors',
    review.noteErrors.map(e => e.file).sort().join() === 'bad-arrow.md,bad-examples.md', review.noteErrors);
}

{
  // The rest of the arrow reason order: the node it reaches, then the diagram's why.
  const fallback = copyFixture();
  await ensureBaseline(fallback);
  edit(fallback, 'flows/order-to-cash/Issue-Invoice.md', 'data: invoice\n', 'data: invoice pdf\n');
  edit(fallback, 'flows/order-to-cash/Issue-Invoice.md', 'data: [party_id, sales_invoice_id, issued_at, total]', 'data: [party_id, sales_invoice_id, issued_at]');
  writeNote(fallback, 'arrows.md', '---\ntitle: Arrows\nflows:\n  order-to-cash:\n    why: Invoices change shape.\n    nodes:\n      Customer: Customers read PDFs.\n      SalesInvoice: ""\n---\n');
  const review = await buildReview(fallback);
  const reasonOf = (name: string) => review.items.find(i => i.scope === 'dataflow' && i.dataflow === name)?.reasons.map(r => r.text).join('|');
  check('an arrow without its own or its from node\'s reason takes the reason of the node it reaches',
    reasonOf(TO_CUSTOMER) === 'Customers read PDFs.', review.items);
  check('an arrow with no arrow or node reason takes the diagram why', reasonOf(TO_INVOICE) === 'Invoices change shape.', review.items);
}

{
  const parsed = parseFeedbackInput({ kind: 'reject', target: { diagram: OTC, dataflow: 'Issue-Invoice->SalesInvoice' } });
  check('a feedback data flow target is normalized', parsed !== null && 'diagram' in parsed.target && parsed.target.dataflow === TO_INVOICE, parsed);
  check('feedback labels read diagram/from -> to and Entity examples',
    targetLabel({ diagram: OTC, dataflow: TO_INVOICE }) === 'order-to-cash/' + TO_INVOICE && targetLabel({ entity: 'Person', examples: true }) === 'Person examples');
  check('examples and a dataflow together with a node are malformed targets',
    parseFeedbackInput({ kind: 'comment', target: { entity: 'Person', examples: 'yes' }, body: 'x' }) === null
    && parseFeedbackInput({ kind: 'comment', target: { diagram: OTC, node: 'Issue-Invoice', dataflow: TO_INVOICE }, body: 'x' }) === null);

  const reject = await createFeedback(dir, { kind: 'reject', target: { diagram: OTC, dataflow: TO_INVOICE }, body: 'Keep the total on the invoice.' });
  await createFeedback(dir, { kind: 'comment', target: { entity: 'Person', examples: true }, body: 'Is Ana real?' });
  await createFeedback(dir, { kind: 'comment', target: { diagram: OTC, dataflow: 'Collect-Payment -> gateway-log' }, body: 'Unchanged arrows take comments too.' });
  check('an arrow can be rejected and a comment can land on an entity\'s examples or on any arrow', /^[a-f][0-9a-f]{7}$/.test(reject));
  check('examples cannot be rejected', (await refused(() => createFeedback(dir, { kind: 'reject', target: { entity: 'Person', examples: true }, body: '' })))?.includes('can be rejected') === true);
  check('a comment on an arrow that does not exist is refused',
    (await refused(() => createFeedback(dir, { kind: 'comment', target: { diagram: OTC, dataflow: 'Customer -> SalesInvoice' }, body: 'x' })))?.includes('not in the current model') === true);

  const review = await buildReview(dir);
  const flag = (name: string) => review.items.find(i => i.scope === 'dataflow' && i.dataflow === name)?.rejected;
  check('only the rejected arrow is flagged', flag(TO_INVOICE) === true && flag(TO_CUSTOMER) === false, review.items);
}

{
  const nodeDir = copyFixture();
  await ensureBaseline(nodeDir);
  edit(nodeDir, 'flows/order-to-cash/Issue-Invoice.md', 'data: invoice\n', 'data: invoice pdf\n');
  await createFeedback(nodeDir, { kind: 'reject', target: { diagram: OTC, node: 'Issue-Invoice' }, body: '' });
  const review = await buildReview(nodeDir);
  check('rejecting a node whose only change is an arrow holds that arrow back',
    review.items.length === 1 && review.items[0]?.scope === 'dataflow' && review.items[0].rejected, review.items);
}

{
  const cli = (...args: string[]) => spawnSync('bun', [CLI, 'approve', dir, ...args], { encoding: 'utf8' });
  const malformed = cli('--dataflow', 'order-to-cash/Issue-Invoice');
  check('approve --dataflow without an arrow is refused', malformed.status === 1 && malformed.stderr.includes('--dataflow needs'), malformed.stderr);
  const unknown = cli('--dataflow', 'order-to-cash/Customer -> SalesInvoice');
  check('approve --dataflow names an unknown arrow by its authored diagram path',
    unknown.status === 1 && unknown.stderr.includes('Unknown data flow "order-to-cash/Customer -> SalesInvoice"'), unknown.stderr);
  const one = cli('--dataflow', 'order-to-cash/' + TO_CUSTOMER);
  const left = (await buildReview(dir)).items;
  check('approve --dataflow approves that arrow alone', one.status === 0
    && !left.some(i => i.scope === 'dataflow' && i.dataflow === TO_CUSTOMER) && left.some(i => i.scope === 'dataflow' && i.dataflow === TO_INVOICE), { out: one.stdout + one.stderr, left });
  const seen = JSON.parse(readFileSync(join(dir, '.ignatius/seen.json'), 'utf8'));
  check('seen.json records the approved arrow', JSON.stringify(seen.approved.dataflows) === JSON.stringify([{ diagramPath: OTC, dataflow: TO_CUSTOMER }]), seen.approved);

  const all = await approveAll(dir);
  const rest = (await buildReview(dir)).items;
  check('approve all skips the rejected arrow and approves the example rows',
    all.skipped.join() === 'order-to-cash/' + TO_INVOICE && rest.length === 1 && rest[0]?.scope === 'dataflow' && rest[0].dataflow === TO_INVOICE,
    { all, rest });
}

{
  // A pair that loses one of its two arrows still draws the other, which did not change and must not glow as removed.
  const pair = copyFixture();
  edit(pair, 'flows/order-to-cash/Issue-Invoice.md', '    data: invoice\n', '    data: invoice\n  - to: ext:Customer\n    data: receipt email\n');
  await ensureBaseline(pair);
  edit(pair, 'flows/order-to-cash/Issue-Invoice.md', '  - to: ext:Customer\n    data: receipt email\n', '');
  const review = await buildReview(pair);
  check('a removed sibling arrow is reviewable but does not mark the arrow still drawn',
    dataflowChanges(review, OTC).get(TO_CUSTOMER)?.mark.change === 'removed' && !drawnDataflowMarks(review, OTC).has(TO_CUSTOMER),
    review.items);
}

finish('data flow and example review');
