// Viewer feedback (comments and rejections): .ignatius/feedback/<id>.md, served in the review payload.
import { join } from 'path';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildReview, createFeedback, removeFeedback, ensureBaseline, openFeedback, readReview } from '../../src/model/change-store';
import { parseChangeNote } from '../../src/model/change-review';
import { serveCommand } from '../../src/server/server';
import type { ChangeReview, Feedback } from '../../src/model/change-review';
import { addColumn, check, copyFixture, edit, finish, ROOT, writeNote } from '../review-fixture';

const PORT = 3352;
const OTC = '__context__/__system__/order-to-cash';
const CLI = join(ROOT, 'src/cli/cli.ts');

async function failure(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const dir = copyFixture();
await ensureBaseline(dir);
addColumn(dir, 'data/identity/Person.md', 'nickname');
edit(dir, 'flows/order-to-cash/Issue-Invoice.md', 'Bills a placed order', 'Bills the placed order');

const comment = await createFeedback(dir, { kind: 'comment', target: { entity: 'Person', column: 'birthdate' }, body: 'Is this **UTC**?' });
check('feedback ids are 8 lowercase hex chars', /^[0-9a-f]{8}$/.test(comment), comment);
const file = join(dir, '.ignatius/feedback', comment + '.md');
check('feedback is written to .ignatius/feedback/<id>.md', existsSync(file));
const text = readFileSync(file, 'utf8');
check('the file carries kind, target, created, and the body', /kind: comment/.test(text) && /entity: Person/.test(text) && /column: birthdate/.test(text) && /created:/.test(text) && text.includes('Is this **UTC**?'), text);

const reject = await createFeedback(dir, { kind: 'reject', target: { entity: 'Person' }, body: '' });
const rejectNode = await createFeedback(dir, { kind: 'reject', target: { diagram: OTC, node: 'Issue-Invoice' }, body: 'Wrong wording' });
const nodeComment = await createFeedback(dir, { kind: 'comment', target: { diagram: OTC, node: 'Collect-Payment' }, body: 'Check this' });
const diagramComment = await createFeedback(dir, { kind: 'comment', target: { diagram: '__context__/__system__/refund' }, body: 'Whole diagram' });
const entityComment = await createFeedback(dir, { kind: 'comment', target: { entity: 'Product' }, body: 'Entity comment' });
check('reject takes an empty body; comments accept entity, column, diagram, and node targets', [reject, rejectNode, nodeComment, diagramComment, entityComment].every(id => /^[0-9a-f]{8}$/.test(id)));

check('a comment needs a body', (await failure(() => createFeedback(dir, { kind: 'comment', target: { entity: 'Person' }, body: '  ' }))) !== null);
check('a comment on an unknown entity is refused', (await failure(() => createFeedback(dir, { kind: 'comment', target: { entity: 'Nope' }, body: 'x' }))) !== null);
check('a comment on an unknown column is refused', (await failure(() => createFeedback(dir, { kind: 'comment', target: { entity: 'Person', column: 'nope' }, body: 'x' }))) !== null);
check('a comment on an unknown diagram or node is refused',
  (await failure(() => createFeedback(dir, { kind: 'comment', target: { diagram: 'nope' }, body: 'x' }))) !== null
  && (await failure(() => createFeedback(dir, { kind: 'comment', target: { diagram: OTC, node: 'nope' }, body: 'x' }))) !== null);
check('a reject on an entity with no pending changes is refused', (await failure(() => createFeedback(dir, { kind: 'reject', target: { entity: 'Product' }, body: '' }))) !== null);
check('a reject on a column is refused', (await failure(() => createFeedback(dir, { kind: 'reject', target: { entity: 'Person', column: 'nickname' }, body: '' }))) !== null);
check('a reject on a node with no pending changes is refused', (await failure(() => createFeedback(dir, { kind: 'reject', target: { diagram: OTC, node: 'Collect-Payment' }, body: '' }))) !== null);
check('refused feedback writes no file', readdirSync(join(dir, '.ignatius/feedback')).length === 6, readdirSync(join(dir, '.ignatius/feedback')));

writeNote(dir, 'fix.md', '---\ntitle: Fixed\naddresses: [' + rejectNode + ']\n---\n');
writeFileSync(join(dir, '.ignatius/feedback/deadbeef.md'), '---\nkind: shout\n---\n');
const review = await buildReview(dir);
const byId = (id: string): Feedback | undefined => review.feedback.find(f => f.id === id);
check('the review lists every valid feedback file', review.feedback.length === 6, review.feedback.map(f => f.id));
check('feedback carries kind, target, created, body, and rendered body', byId(comment)?.kind === 'comment' && byId(comment)?.body === 'Is this **UTC**?' && byId(comment)?.bodyHtml.includes('<strong>UTC</strong>') === true && !Number.isNaN(Date.parse(byId(comment)?.created ?? '')), byId(comment));
check('feedback is sorted by created time', review.feedback.every((f, i, all) => i === 0 || (all[i - 1]?.created ?? '') <= f.created), review.feedback.map(f => f.created));
check('addressedBy lists the notes whose addresses name the id', JSON.stringify(byId(rejectNode)?.addressedBy) === '["fix.md"]' && byId(reject)?.addressedBy.length === 0, byId(rejectNode));
check('an unparseable feedback file lands in feedbackErrors', review.feedbackErrors.some(e => e.file === 'deadbeef.md') && review.feedback.every(f => f.id !== 'deadbeef'), review.feedbackErrors);
const rejectedKeys = review.items.filter(i => i.rejected).map(i => (i.scope === 'flow' ? i.node : i.scope === 'relationship' ? i.source + '>' + i.target : i.scope === 'dataflow' ? i.dataflow : i.entity));
check('items on a rejected target are marked rejected', rejectedKeys.includes('Person') && rejectedKeys.includes('Issue-Invoice'), review.items);
check('items off the rejected targets are not marked', review.items.every(i => i.rejected === (i.scope === 'flow' ? i.node === 'Issue-Invoice' : i.scope === 'dataflow' ? i.dataflow.split(' -> ').includes('Issue-Invoice') : i.scope !== 'relationship' && i.entity === 'Person')), review.items);

const exported = await readReview(dir);
check('the export read carries feedback', exported?.feedback.length === 6 && exported.items.some(i => i.rejected), exported?.feedback.length);

check('deleting an unknown id reports it missing', (await removeFeedback(dir, 'ffffffff')) === false);
check('deleting a malformed id is refused', (await failure(() => removeFeedback(dir, '../baseline'))) !== null);
check('deleting a feedback id removes the file', (await removeFeedback(dir, entityComment)) === true && !existsSync(join(dir, '.ignatius/feedback', entityComment + '.md')));
check('resolving a comment leaves rejections in place', (await buildReview(dir)).items.some(i => i.rejected));
await removeFeedback(dir, reject);
check('resolving the reject clears the flag on its items', !(await buildReview(dir)).items.some(i => i.scope === 'column' && i.rejected));

const opened = await openFeedback(dir);
check('openFeedback returns feedback without a baseline write', opened.feedback.length === 4, opened.feedback.map(f => f.id));

const text1 = spawnSync('bun', [CLI, 'feedback', dir], { encoding: 'utf8', timeout: 30_000 });
const lines = text1.stdout.split('\n');
check('ignatius feedback prints rejections first, then comments, oldest first', text1.status === 0 && lines[0]?.startsWith(rejectNode + '  reject  order-to-cash/Issue-Invoice  ') === true, text1.stdout + text1.stderr);
check('ignatius feedback indents the body under its line', lines[1] === '    Wrong wording', lines);
check('ignatius feedback names a diagram target by its authored path', text1.stdout.includes('  comment  refund  ') && !text1.stdout.includes('__context__'), text1.stdout);
check('ignatius feedback lists comments with entity.column targets', text1.stdout.includes(comment + '  comment  Person.birthdate  '), text1.stdout);
const json = spawnSync('bun', [CLI, 'feedback', dir, '--json'], { encoding: 'utf8', timeout: 30_000 });
const parsedJson: Feedback[] = JSON.parse(json.stdout);
check('ignatius feedback --json prints the Feedback array in the same order', parsedJson.length === 4 && parsedJson[0]?.id === rejectNode && parsedJson[0].kind === 'reject' && parsedJson[0].addressedBy[0] === 'fix.md', parsedJson);

{
  const empty = copyFixture();
  const proc = spawnSync('bun', [CLI, 'feedback', empty], { encoding: 'utf8', timeout: 30_000 });
  check('ignatius feedback with none exits 0 and says so', proc.status === 0 && proc.stdout.includes('No open feedback.'), proc.stdout + proc.stderr);
  const emptyJson = spawnSync('bun', [CLI, 'feedback', empty, '--json'], { encoding: 'utf8', timeout: 30_000 });
  check('ignatius feedback --json with none prints []', emptyJson.status === 0 && emptyJson.stdout.trim() === '[]', emptyJson.stdout);
}

{
  const d = copyFixture();
  await ensureBaseline(d);
  addColumn(d, 'data/identity/Person.md', 'nickname');
  const handle = serveCommand(d, { port: PORT });
  const url = (path: string) => 'http://localhost:' + PORT + path;
  const same = { Origin: 'http://localhost:' + PORT, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
  const post = (body: unknown, headers: Record<string, string> = same) => fetch(url('/api/feedback'), { method: 'POST', headers, body: JSON.stringify(body) });
  const sawChange = async (act: () => Promise<unknown>): Promise<boolean> => {
    const controller = new AbortController();
    const res = await fetch(url('/events'), { signal: controller.signal });
    const reader = res.body?.getReader();
    let seen = '';
    const arrived = (async () => {
      const decoder = new TextDecoder();
      try {
        while (reader && !seen.includes('model-changed')) {
          const { value, done } = await reader.read();
          if (done) return;
          seen += decoder.decode(value);
        }
      } catch {
        // aborted
      }
    })();
    await act();
    await Promise.race([arrived, sleep(3000)]);
    controller.abort();
    return seen.includes('model-changed');
  };
  try {
    let id = '';
    const broadcast = await sawChange(async () => {
      const created = await post({ kind: 'reject', target: { entity: 'Person' }, body: 'Not yet' });
      check('POST /api/feedback → 201 with the new id', created.status === 201, created.status);
      const body: { id: string } = await created.json();
      id = body.id;
    });
    check('POST /api/feedback broadcasts model-changed', broadcast);
    const model: { diff: ChangeReview } = await (await fetch(url('/api/model'))).json();
    check('/api/model carries feedback, feedbackErrors, and rejected flags', model.diff.feedback.some(f => f.id === id) && Array.isArray(model.diff.feedbackErrors) && model.diff.items.some(i => i.rejected), model.diff.feedback);

    check('POST /api/feedback with a bad kind is 400', (await post({ kind: 'shout', target: { entity: 'Person' }, body: 'x' })).status === 400);
    check('POST /api/feedback with a malformed target is 400', (await post({ kind: 'comment', target: { column: 'x' }, body: 'x' })).status === 400);
    check('POST /api/feedback comment with no body is 400', (await post({ kind: 'comment', target: { entity: 'Person' } })).status === 400);
    check('POST /api/feedback reject with no pending changes is 400', (await post({ kind: 'reject', target: { entity: 'Product' }, body: '' })).status === 400);
    check('POST /api/feedback comment on an unknown target is 400', (await post({ kind: 'comment', target: { entity: 'Nope' }, body: 'x' })).status === 400);
    check('cross-site POST /api/feedback is 403', (await post({ kind: 'comment', target: { entity: 'Person' }, body: 'x' }, { ...same, 'Sec-Fetch-Site': 'cross-site' })).status === 403);
    check('GET /api/feedback is 405', (await fetch(url('/api/feedback'))).status === 405);

    check('DELETE with a malformed id is 400', (await fetch(url('/api/feedback/not-an-id'), { method: 'DELETE', headers: same })).status === 400);
    check('DELETE of an unknown id is 404', (await fetch(url('/api/feedback/ffffffff'), { method: 'DELETE', headers: same })).status === 404);
    check('cross-site DELETE is 403', (await fetch(url('/api/feedback/' + id), { method: 'DELETE', headers: { ...same, 'Sec-Fetch-Site': 'cross-site' } })).status === 403);
    const removedBroadcast = await sawChange(async () => {
      const removed = await fetch(url('/api/feedback/' + id), { method: 'DELETE', headers: same });
      check('DELETE /api/feedback/<id> → 204', removed.status === 204, removed.status);
    });
    check('DELETE /api/feedback/<id> broadcasts model-changed', removedBroadcast);
    check('the resolved feedback is gone', !existsSync(join(d, '.ignatius/feedback', id + '.md')));

    const external = await sawChange(async () => {
      writeFileSync(join(d, '.ignatius/feedback/0badf00d.md'), '---\nkind: comment\ntarget:\n  entity: Person\ncreated: "2026-01-01T00:00:00.000Z"\n---\nHand-written.\n');
    });
    check('the fs watcher reports feedback files written outside the server', external);
  } finally {
    handle.stop(true);
  }
}

{
  const ids = new Set<string>();
  for (let i = 0; i < 120; i++) ids.add(await createFeedback(dir, { kind: 'comment', target: { entity: 'Person' }, body: 'n' + i }));
  check('generated feedback ids start with a letter a-f, so YAML never reads one as a number', [...ids].every(id => /^[a-f][0-9a-f]{7}$/.test(id)) && ids.size === 120, [...ids].filter(id => !/^[a-f][0-9a-f]{7}$/.test(id)));
  const note = parseChangeNote('n.md', '---\ntitle: T\naddresses: [e1234567, a0000001]\n---\n');
  check('an unquoted generated id under addresses parses as a string', !('error' in note) && JSON.stringify(note.addresses) === '["e1234567","a0000001"]', note);
}

finish('feedback');
