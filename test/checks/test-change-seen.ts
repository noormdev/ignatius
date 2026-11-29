// Item timestamps (.ignatius/seen.json) and note write times: docs/design/model-change-review.md.
import { join } from 'path';
import { existsSync, readFileSync, statSync, utimesSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { approve, buildReview, ensureBaseline, readReview } from '../../src/model/change-store';
import { addColumn, check, copyFixture, edit, finish, writeNote } from '../review-fixture';

const PERSON = 'data/identity/Person.md';

function stamp(dir: string, file: string, iso: string): void {
  const when = new Date(iso);
  utimesSync(join(dir, file), when, when);
}

function seenFile(dir: string): { version: number; items: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, '.ignatius/seen.json'), 'utf8'));
}

const dir = copyFixture();
await ensureBaseline(dir);
const seenPath = join(dir, '.ignatius/seen.json');

const clean = await buildReview(dir);
check('a clean model writes no seen.json', clean.items.length === 0 && !existsSync(seenPath));

addColumn(dir, PERSON, 'nickname');
stamp(dir, PERSON, '2020-01-02T03:04:05.000Z');
const first = await buildReview(dir);
const added = first.items.find(i => i.scope === 'column' && i.column === 'nickname');
check('a new item is stamped with its source file mtime', added?.seenAt === '2020-01-02T03:04:05.000Z', added);
check('seen.json is { version: 1, items } keyed by item', seenFile(dir).version === 1 && Object.values(seenFile(dir).items).includes('2020-01-02T03:04:05.000Z'), seenFile(dir));

stamp(dir, PERSON, '2021-06-07T08:09:10.000Z');
const writtenAt = statSync(seenPath).mtimeMs;
await sleep(20);
const second = await buildReview(dir);
check('a stamp survives later edits of the same item', second.items.find(i => i.scope === 'column' && i.column === 'nickname')?.seenAt === '2020-01-02T03:04:05.000Z');
check('seen.json is not rewritten when nothing changed', statSync(seenPath).mtimeMs === writtenAt);

edit(dir, PERSON, 'desc: "Date of birth."', 'desc: "Born on."');
stamp(dir, PERSON, '2022-02-02T02:02:02.000Z');
const changed = (await buildReview(dir)).items.find(i => i.scope === 'column' && i.column === 'birthdate');
check('a changed item is stamped', changed?.seenAt === '2022-02-02T02:02:02.000Z', changed);
edit(dir, PERSON, 'type: date', 'type: timestamp');
stamp(dir, PERSON, '2023-03-03T03:03:03.000Z');
const grown = (await buildReview(dir)).items.find(i => i.scope === 'column' && i.column === 'birthdate');
check('an item whose changed fields grow is re-stamped', grown?.seenAt === '2023-03-03T03:03:03.000Z' && 'fields' in grown && grown.fields?.length === 2, grown);

unlinkSync(seenPath);
stamp(dir, PERSON, '2024-04-04T04:04:04.000Z');
const before = Date.now();
const exported = await readReview(dir);
check('the export read never writes seen.json', !existsSync(seenPath));
const exportedItem = exported?.items.find(i => i.scope === 'column' && i.column === 'nickname');
check('the export read stamps missing items with now', exportedItem !== undefined && Date.parse(exportedItem.seenAt) >= before - 1000, exportedItem);

await buildReview(dir);
check('serve recreates seen.json', existsSync(seenPath));
edit(dir, PERSON, 'type: timestamp', 'type: date');
edit(dir, PERSON, 'desc: "Born on."', 'desc: "Date of birth."');
edit(dir, PERSON, '  nickname:\n    type: text\n    desc: "Added."\n', '');
const gone = await buildReview(dir);
check('items that go away drop their seen.json keys', gone.items.length === 0 && Object.keys(seenFile(dir).items).length === 0, seenFile(dir));

addColumn(dir, PERSON, 'alias');
await buildReview(dir);
await approve(dir);
check('a full approve deletes seen.json', !existsSync(seenPath));

writeNote(dir, 'a.md', '---\ntitle: A\n---\n');
const noteTime = '2019-05-05T05:05:05.000Z';
utimesSync(join(dir, '.ignatius/changes/a.md'), new Date(noteTime), new Date(noteTime));
writeFileSync(join(dir, '.ignatius/changes/b.md'), '---\ntitle: B\n---\n');
const review = await buildReview(dir);
check('a note carries its file mtime as writtenAt', review.notes.find(n => n.file === 'a.md')?.writtenAt === noteTime, review.notes.map(n => n.writtenAt));

finish('change seen');
