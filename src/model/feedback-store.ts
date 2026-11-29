import { join } from 'path';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { stringify } from 'yaml';
import { isRecord, md, parseFrontmatter } from '../flows/flow-markdown';
import { dataflowName, displayDiagramPath, flattenDiagrams, itemOnTarget, normalizeDataflowName, type ChangeItem, type ChangeNote, type ChangeNoteError, type Feedback, type FeedbackTarget, type ModelSnapshot } from './change-review';

export type FeedbackInput = { kind: Feedback['kind']; target: FeedbackTarget; body: string };

/** The feedback request is not valid; the message says why. */
export class FeedbackInputError extends Error {}

const FEEDBACK_ID = /^[0-9a-f]{8}$/;

export function isMissing(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export const isFeedbackId = (value: string): boolean => FEEDBACK_ID.test(value);

function feedbackDir(modelDir: string): string {
  return join(modelDir, '.ignatius', 'feedback');
}

/** `Entity`, `Entity.column`, `Entity examples`, `diagram`, `diagram/node`, `diagram/from -> to`, with diagrams as authored. */
export function targetLabel(target: FeedbackTarget): string {
  if ('entity' in target) {
    if (target.examples) return target.entity + ' examples';
    return target.column === undefined ? target.entity : target.entity + '.' + target.column;
  }
  const diagram = displayDiagramPath(target.diagram);
  const leaf = target.node ?? target.dataflow;
  return leaf === undefined ? diagram : diagram + '/' + leaf;
}

function readTarget(value: unknown): FeedbackTarget | null {
  if (!isRecord(value)) return null;
  const { entity, column, examples, diagram, node, dataflow } = value;
  if (typeof entity === 'string' && entity !== '' && diagram === undefined && node === undefined && dataflow === undefined) {
    if (examples !== undefined) return examples === true && column === undefined ? { entity, examples: true } : null;
    if (column === undefined) return { entity };
    return typeof column === 'string' && column !== '' ? { entity, column } : null;
  }
  if (typeof diagram === 'string' && diagram !== '' && entity === undefined && column === undefined && examples === undefined) {
    if (dataflow !== undefined) {
      const name = typeof dataflow === 'string' && node === undefined ? normalizeDataflowName(dataflow) : null;
      return name === null ? null : { diagram, dataflow: name };
    }
    if (node === undefined) return { diagram };
    return typeof node === 'string' && node !== '' ? { diagram, node } : null;
  }
  return null;
}

function isKind(value: unknown): value is Feedback['kind'] {
  return value === 'comment' || value === 'reject';
}

/** A request body as feedback input; null when its shape is wrong. The text rules are checked against the model later. */
export function parseFeedbackInput(body: unknown): FeedbackInput | null {
  if (!isRecord(body) || !isKind(body['kind'])) return null;
  const target = readTarget(body['target']);
  const text = body['body'];
  if (target === null || (text !== undefined && typeof text !== 'string')) return null;
  return { kind: body['kind'], target, body: text ?? '' };
}

function parseFeedback(file: string, text: string): Feedback | ChangeNoteError {
  const id = file.replace(/\.md$/, '');
  if (!isFeedbackId(id)) return { file, error: 'file name must be 8 lowercase hex characters' };
  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(text);
  } catch (err) {
    return { file, error: err instanceof Error ? err.message : String(err) };
  }
  const { frontmatter, body } = parsed;
  const kind = frontmatter['kind'];
  if (!isKind(kind)) return { file, error: '`kind` must be comment or reject' };
  const target = readTarget(frontmatter['target']);
  if (target === null) return { file, error: '`target` must name an entity (with an optional column or examples) or a diagram (with an optional node or dataflow)' };
  const created = frontmatter['created'];
  if (typeof created !== 'string') return { file, error: '`created` must be an ISO time string' };
  return { id, kind, target, created, body, bodyHtml: md.render(body), addressedBy: [] };
}

/** Every feedback file in the model's .ignatius/feedback, oldest first; unreadable ones come back as errors. */
export async function loadFeedback(modelDir: string, notes: ChangeNote[]): Promise<{ feedback: Feedback[]; feedbackErrors: ChangeNoteError[] }> {
  let files: string[];
  try {
    files = (await readdir(feedbackDir(modelDir))).filter(file => file.endsWith('.md')).sort();
  } catch (err) {
    if (isMissing(err)) return { feedback: [], feedbackErrors: [] };
    throw err;
  }
  const feedback: Feedback[] = [];
  const feedbackErrors: ChangeNoteError[] = [];
  for (const file of files) {
    const parsed = parseFeedback(file, await readFile(join(feedbackDir(modelDir), file), 'utf8'));
    if ('error' in parsed) feedbackErrors.push(parsed);
    else feedback.push({ ...parsed, addressedBy: notes.filter(note => note.addresses.includes(parsed.id)).map(note => note.file) });
  }
  feedback.sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1));
  return { feedback, feedbackErrors };
}

function exists(target: FeedbackTarget, current: ModelSnapshot): boolean {
  if ('entity' in target) {
    const node = current.model.nodes.find(n => n.id === target.entity);
    if (node === undefined) return false;
    return target.column === undefined || Object.hasOwn(node.columns, target.column);
  }
  const diagram = flattenDiagrams(current.flows).get(target.diagram);
  if (diagram === undefined) return false;
  const { node, dataflow } = target;
  if (dataflow !== undefined) return diagram.edges.some(edge => dataflowName(edge) === dataflow);
  if (node === undefined) return true;
  return diagram.processes.some(p => p.id === node) || diagram.externals.some(e => e.id === node) || diagram.storeRefs.some(s => s.name === node);
}

/** Why the feedback cannot be recorded, or null. */
export function feedbackProblem(input: FeedbackInput, current: ModelSnapshot, items: ChangeItem[]): string | null {
  const { kind, target, body } = input;
  if (kind === 'comment') {
    if (body.trim() === '') return 'A comment needs text';
    return exists(target, current) ? null : 'Comment target is not in the current model: ' + targetLabel(target);
  }
  if ('entity' in target && (target.column !== undefined || target.examples)) return 'Only an entity, a flow node, a data flow, or a diagram can be rejected';
  return items.some(item => itemOnTarget(item, target)) ? null : 'Nothing is pending on ' + targetLabel(target) + ' to reject';
}

export async function writeFeedback(modelDir: string, input: FeedbackInput): Promise<string> {
  const dir = feedbackDir(modelDir);
  await mkdir(dir, { recursive: true });
  // A leading letter keeps YAML from reading an unquoted id (12e45678) as a number when a note lists it under addresses.
  const id = randomInt(10, 16).toString(16) + randomBytes(4).toString('hex').slice(1);
  const frontmatter = stringify({ kind: input.kind, target: input.target, created: new Date().toISOString() }).trimEnd();
  const text = '---\n' + frontmatter + '\n---\n' + input.body.trim() + '\n';
  // 'wx' fails instead of overwriting when 8 random hex chars collide with an existing id
  try {
    await writeFile(join(dir, id + '.md'), text, { flag: 'wx' });
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'EEXIST') return writeFeedback(modelDir, input);
    throw err;
  }
  return id;
}

/** False when no such feedback exists; a malformed id is a FeedbackInputError. */
export async function removeFeedback(modelDir: string, id: string): Promise<boolean> {
  if (!isFeedbackId(id)) throw new FeedbackInputError('Feedback ids are 8 lowercase hex characters');
  try {
    await rm(join(feedbackDir(modelDir), id + '.md'));
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
  return true;
}
