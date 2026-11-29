import { join } from 'path';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { parseModels, type Model } from './parse';
import { parseFlows } from '../flows/flow-parse';
import {
  canonical,
  crossCheck,
  displayDiagramPath,
  flattenDiagrams,
  diffSnapshots,
  itemKey,
  itemOnTarget,
  lastSegment,
  normalizeDataflowName,
  parseChangeNote,
  resolveDiagramPath,
  touchesEntity,
  type ApprovedTargets,
  type ChangeItem,
  type ChangeNote,
  type ChangeReview,
  type Feedback,
  type FeedbackTarget,
  type ModelSnapshot,
} from './change-review';
import { isRecord } from '../flows/flow-markdown';
import { ApproveError, patchBaseline, withRemovedDescendants, type ApproveTargets } from './baseline-patch';
import { feedbackProblem, FeedbackInputError, isMissing, loadFeedback, targetLabel, writeFeedback, type FeedbackInput } from './feedback-store';

export { ApproveError, parseApproveTargets, type ApproveTargets } from './baseline-patch';
export { FeedbackInputError, isFeedbackId, parseFeedbackInput, removeFeedback, targetLabel, type FeedbackInput } from './feedback-store';

const IGNATIUS_DIR = '.ignatius';

export function baselinePath(modelDir: string): string {
  return join(modelDir, IGNATIUS_DIR, 'baseline.json');
}

function changesDir(modelDir: string): string {
  return join(modelDir, IGNATIUS_DIR, 'changes');
}

/** Ensure `<model>/.gitignore` lists `.ignatius/`, creating the file or appending the line as needed. */
export async function ensureGitignore(modelDir: string): Promise<void> {
  const path = join(modelDir, '.gitignore');
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  if (text.split(/\r?\n/).some(line => /^\/?\.ignatius\/?$/.test(line.trim()))) return;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  await appendFile(path, `${separator}${IGNATIUS_DIR}/\n`);
}

function isSnapshot(value: unknown): value is ModelSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  return 'version' in value && value.version === 1
    && 'model' in value && typeof value.model === 'object' && value.model !== null
    && 'flows' in value && Array.isArray(value.flows);
}

/** The stored baseline, or null when it is missing, unparseable, or the wrong shape so callers rebuild it. */
async function readBaseline(modelDir: string): Promise<ModelSnapshot | null> {
  let text: string;
  try {
    text = await readFile(baselinePath(modelDir), 'utf8');
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isSnapshot(parsed) ? parsed : null;
}

async function writeBaseline(modelDir: string, snapshot: ModelSnapshot): Promise<void> {
  await mkdir(join(modelDir, IGNATIUS_DIR), { recursive: true });
  await ensureGitignore(modelDir);
  const path = baselinePath(modelDir);
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(snapshot));
  await rename(temp, path);
}

async function currentSnapshot(modelDir: string, model?: Model): Promise<ModelSnapshot> {
  const parsedModel = model ?? (await parseModels(modelDir)).model;
  const { flowModel } = await parseFlows(modelDir);
  return { version: 1, model: parsedModel, flows: flowModel.diagrams };
}

// Serve creates the baseline at startup while the first /api/model request may
// find it missing too; without sharing one read-and-write, both append to .gitignore.
const pendingBaselines = new Map<string, Promise<ModelSnapshot>>();

/** The stored baseline, written from the current parse when no valid one is stored. */
export async function ensureBaseline(modelDir: string, current?: ModelSnapshot): Promise<ModelSnapshot> {
  const pending = pendingBaselines.get(modelDir);
  if (pending) return pending;
  const loading = (async () => {
    const stored = await readBaseline(modelDir);
    if (stored) return stored;
    const snapshot = current ?? (await currentSnapshot(modelDir));
    await writeBaseline(modelDir, snapshot);
    return snapshot;
  })().finally(() => pendingBaselines.delete(modelDir));
  pendingBaselines.set(modelDir, loading);
  return loading;
}

// seen.json is read-modify-written by serve's reviews and by approvals; one chain per model folder keeps either from overwriting the other.
const seenLocks = new Map<string, Promise<unknown>>();

function exclusive<T>(modelDir: string, task: () => Promise<T>): Promise<T> {
  const run = (seenLocks.get(modelDir) ?? Promise.resolve()).then(task);
  seenLocks.set(modelDir, run.catch(() => undefined));
  return run;
}

/** What serve has seen of the pending items: when each first appeared, and the targets approved piecemeal. A full approve clears the targets; until then each is dropped once no surviving note names it (see `pruneApproved`). */
type SeenState = { items: Record<string, string>; approved: ApprovedTargets };

function seenPath(modelDir: string): string {
  return join(modelDir, IGNATIUS_DIR, 'seen.json');
}

function readApprovedDataflows(value: unknown): ApprovedTargets['dataflows'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry =>
    isRecord(entry) && typeof entry['diagramPath'] === 'string' && typeof entry['dataflow'] === 'string'
      ? [{ diagramPath: entry['diagramPath'], dataflow: entry['dataflow'] }]
      : []);
}

function readApprovedNodes(value: unknown): ApprovedTargets['nodes'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!isRecord(entry) || typeof entry['diagramPath'] !== 'string') return [];
    return [typeof entry['node'] === 'string' ? { diagramPath: entry['diagramPath'], node: entry['node'] } : { diagramPath: entry['diagramPath'] }];
  });
}

/** The stored state; a missing or unreadable file reads as empty, since stamps only ever date items. */
async function readSeen(modelDir: string): Promise<SeenState> {
  const empty: SeenState = { items: {}, approved: { entities: [], nodes: [], dataflows: [] } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(seenPath(modelDir), 'utf8'));
  } catch (err) {
    if (isMissing(err) || err instanceof SyntaxError) return empty;
    throw err;
  }
  if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['items'])) return empty;
  const items = Object.fromEntries(Object.entries(parsed['items']).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const approved = isRecord(parsed['approved']) ? parsed['approved'] : {};
  const entities = Array.isArray(approved['entities']) ? approved['entities'].filter((e): e is string => typeof e === 'string') : [];
  return { items, approved: { entities, nodes: readApprovedNodes(approved['nodes']), dataflows: readApprovedDataflows(approved['dataflows']) } };
}

/** Keeps an approved target only while a surviving note still names it. */
function pruneApproved(approved: ApprovedTargets, notes: ChangeNote[]): ApprovedTargets {
  const entities = new Set(notes.flatMap(note => Object.keys(note.entities)));
  const diagrams = new Set(notes.flatMap(note => Object.keys(note.flows)));
  return {
    entities: approved.entities.filter(entity => entities.has(entity)),
    nodes: approved.nodes.filter(target => diagrams.has(lastSegment(target.diagramPath))),
    dataflows: approved.dataflows.filter(target => diagrams.has(lastSegment(target.diagramPath))),
  };
}

async function writeSeen(modelDir: string, state: SeenState): Promise<void> {
  await mkdir(join(modelDir, IGNATIUS_DIR), { recursive: true });
  const path = seenPath(modelDir);
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify({ version: 1, items: state.items, approved: state.approved }));
  await rename(temp, path);
}

/** The mtime of the file an item's change was made in, when the item has one. */
async function sourceTime(modelDir: string, item: ChangeItem, current: ModelSnapshot, baseline: ModelSnapshot): Promise<string | null> {
  if (item.scope === 'flow' || item.scope === 'dataflow') return null;
  const entity = item.scope === 'relationship' ? item.source : item.entity;
  const node = current.model.nodes.find(n => n.id === entity) ?? baseline.model.nodes.find(n => n.id === entity);
  if (node?.sourcePath === undefined) return null;
  try {
    return (await stat(join(modelDir, node.sourcePath))).mtime.toISOString();
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** New items take their source file's mtime when `fromSource`, else now. */
async function stampItems(modelDir: string, items: ChangeItem[], current: ModelSnapshot, baseline: ModelSnapshot, fromSource: boolean, notes: ChangeNote[]): Promise<{ stored: SeenState; stamped: SeenState }> {
  const stored = await readSeen(modelDir);
  const now = new Date().toISOString();
  const stamps: Record<string, string> = {};
  for (const item of items) {
    const key = itemKey(item);
    stamps[key] = stored.items[key] ?? (fromSource ? await sourceTime(modelDir, item, current, baseline) : null) ?? now;
  }
  return { stored, stamped: { items: stamps, approved: pruneApproved(stored.approved, notes) } };
}

async function noteFiles(modelDir: string): Promise<string[]> {
  try {
    const entries = await readdir(changesDir(modelDir), { withFileTypes: true });
    return entries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

async function loadNotes(modelDir: string): Promise<ReturnType<typeof parseChangeNote>[]> {
  const files = (await noteFiles(modelDir)).filter(file => file.endsWith('.md'));
  return Promise.all(
    files.map(async file => {
      const path = join(changesDir(modelDir), file);
      return parseChangeNote(file, await readFile(path, 'utf8'), (await stat(path)).mtime.toISOString());
    }),
  );
}

/** The change review of the current parse against the baseline, writing the baseline and seen.json first when they are absent or stale. */
export async function buildReview(modelDir: string, model?: Model): Promise<ChangeReview> {
  const current = await currentSnapshot(modelDir, model);
  const baseline = await ensureBaseline(modelDir, current);
  return reviewAgainst(modelDir, baseline, current, true);
}

async function reviewAgainst(modelDir: string, baseline: ModelSnapshot, current: ModelSnapshot, persist: boolean): Promise<ChangeReview> {
  const items = diffSnapshots(baseline, current);
  const parsedNotes = await loadNotes(modelDir);
  const notes = parsedNotes.filter((note): note is ChangeNote => !('error' in note));
  const { stamped } = persist
    ? await exclusive(modelDir, async () => {
        const result = await stampItems(modelDir, items, current, baseline, true, notes);
        if (canonical(result.stored) !== canonical(result.stamped)) await writeSeen(modelDir, result.stamped);
        return result;
      })
    : await stampItems(modelDir, items, current, baseline, false, notes);

  const { feedback, feedbackErrors } = await loadFeedback(modelDir, notes);
  const review = crossCheck(items, parsedNotes, baseline.model, {
    approved: stamped.approved,
    seenAt: new Map(Object.entries(stamped.items)),
    rejected: feedback.filter(f => f.kind === 'reject').map(f => f.target),
  });
  return { ...review, feedback, feedbackErrors };
}

/** The review against the stored baseline, never writing one; null when none is stored or it is unreadable, which serve would replace. */
export async function readReview(modelDir: string, model?: Model): Promise<ChangeReview | null> {
  const baseline = await readBaseline(modelDir);
  if (!baseline) return null;
  return reviewAgainst(modelDir, baseline, await currentSnapshot(modelDir, model), false);
}

/** Feedback and the notes that address it, without touching the baseline. */
export async function openFeedback(modelDir: string): Promise<{ feedback: Feedback[]; feedbackErrors: { file: string; error: string }[] }> {
  const notes = (await loadNotes(modelDir)).filter((note): note is ChangeNote => !('error' in note));
  return loadFeedback(modelDir, notes);
}

/** Record viewer feedback; a FeedbackInputError says why it was refused. Returns the new id. */
export async function createFeedback(modelDir: string, input: FeedbackInput): Promise<string> {
  const current = await currentSnapshot(modelDir);
  const baseline = await ensureBaseline(modelDir, current);
  const problem = feedbackProblem(input, current, diffSnapshots(baseline, current));
  if (problem !== null) throw new FeedbackInputError(problem);
  return writeFeedback(modelDir, input);
}

/** Accept the current parse as the baseline and delete every change note. */
export async function approve(modelDir: string): Promise<{ items: number; notes: number }> {
  const current = await currentSnapshot(modelDir);
  const baseline = await readBaseline(modelDir);
  const items = baseline ? diffSnapshots(baseline, current).length : 0;
  const files = await noteFiles(modelDir);
  await Promise.all(files.map(file => rm(join(changesDir(modelDir), file))));
  await writeBaseline(modelDir, current);
  await exclusive(modelDir, () => rm(seenPath(modelDir), { force: true }));
  return { items, notes: files.filter(file => file.endsWith('.md')).length };
}

/** True when the note names something and nothing it names still has a pending item. */
function namesAllResolved(note: ChangeNote, items: ChangeItem[]): boolean {
  const entities = Object.keys(note.entities);
  const flows = Object.entries(note.flows);
  if (entities.length + flows.length === 0) return false;
  const entityPending = entities.some(entity => items.some(item => touchesEntity(item, entity)));
  const flowPending = flows.some(([diagram, nodes]) =>
    items.some(item => {
      if (item.scope === 'flow') return item.diagram === diagram && (item.node === undefined || nodes.length === 0 || nodes.includes(item.node));
      if (item.scope !== 'dataflow' || item.diagram !== diagram) return false;
      return nodes.length === 0 || nodes.includes(item.from) || nodes.includes(item.to) || (note.dataflows[diagram] ?? []).includes(item.dataflow);
    }),
  );
  return !entityPending && !flowPending;
}

/**
 * Approve only the named entities, flow nodes, and diagrams (diagram paths may be typed without the derived
 * levels); notes whose names are all resolved are deleted. Throws ApproveError, writing nothing, for an unknown
 * target or a patch that would approve anything else.
 */
export async function approveTargets(modelDir: string, targets: ApproveTargets, held: ReadonlySet<string> = new Set()): Promise<{ items: number; notes: number }> {
  const current = await currentSnapshot(modelDir);
  const baseline = await ensureBaseline(modelDir, current);
  const keys = new Set([...flattenDiagrams(baseline.flows).keys(), ...flattenDiagrams(current.flows).keys()]);
  const requested = targets.diagrams.map(path => resolveDiagramPath(path, keys));
  const resolved: ApproveTargets = {
    entities: targets.entities,
    nodes: targets.nodes.map(target => ({ ...target, diagramPath: resolveDiagramPath(target.diagramPath, keys) })),
    diagrams: withRemovedDescendants(baseline, current, requested),
    dataflows: targets.dataflows.map(target => ({
      diagramPath: resolveDiagramPath(target.diagramPath, keys),
      dataflow: normalizeDataflowName(target.dataflow) ?? target.dataflow,
    })),
  };
  const { feedback } = await loadFeedback(modelDir, []);
  const rejectedChild = resolved.diagrams.find(path => !requested.includes(path) && feedback.some(f => f.kind === 'reject' && !('entity' in f.target) && f.target.node === undefined && f.target.dataflow === undefined && f.target.diagram === path));
  if (rejectedChild !== undefined) throw new ApproveError('Sub-diagram "' + displayDiagramPath(rejectedChild) + '" is rejected; resolve that first');
  const patched = patchBaseline(baseline, current, resolved, held);
  const before = diffSnapshots(baseline, current).length;
  const remaining = diffSnapshots(patched, current);
  await writeBaseline(modelDir, patched);

  await exclusive(modelDir, async () => {
    const stored = await readSeen(modelDir);
    const pendingKeys = new Set(remaining.map(itemKey));
    await writeSeen(modelDir, {
      items: Object.fromEntries(Object.entries(stored.items).filter(([key]) => pendingKeys.has(key))),
      approved: {
        entities: [...new Set([...stored.approved.entities, ...resolved.entities])],
        nodes: [...stored.approved.nodes, ...resolved.nodes.map(({ diagramPath, node }) => ({ diagramPath, node })), ...resolved.diagrams.map(diagramPath => ({ diagramPath }))],
        dataflows: [...stored.approved.dataflows, ...resolved.dataflows],
      },
    });
  });

  const notes = (await loadNotes(modelDir)).filter((note): note is ChangeNote => !('error' in note));
  const resolvedNotes = notes.filter(note => namesAllResolved(note, remaining));
  await Promise.all(resolvedNotes.map(note => rm(join(changesDir(modelDir), note.file))));
  await exclusive(modelDir, async () => {
    const stored = await readSeen(modelDir);
    await writeSeen(modelDir, { ...stored, approved: pruneApproved(stored.approved, notes.filter(note => !resolvedNotes.includes(note))) });
  });
  return { items: before - remaining.length, notes: resolvedNotes.length };
}

/**
 * Approve everything pending except what an open reject targets, which is also what a full approve does when
 * nothing is rejected. 'skipped' names every target left pending: rejected ones, and removed diagrams held back
 * because a child diagram is rejected.
 */
export async function approveAll(modelDir: string): Promise<{ items: number; notes: number; skipped: string[] }> {
  const review = await buildReview(modelDir);
  const rejects: FeedbackTarget[] = review.feedback
    .filter(f => f.kind === 'reject')
    .map(f => f.target)
    .filter(target => review.items.some(item => itemOnTarget(item, target)));
  if (rejects.length === 0) return { ...(await approve(modelDir)), skipped: [] };

  const rejectedDiagrams = review.items.flatMap(item => (item.rejected && item.scope === 'flow' && item.node === undefined ? [item.diagramPath] : []));
  const entities = new Set<string>();
  const nodes = new Map<string, ApproveTargets['nodes'][number]>();
  const diagrams = new Set<string>();
  const dataflows = new Map<string, ApproveTargets['dataflows'][number]>();
  const heldBack: FeedbackTarget[] = [];
  for (const item of review.items) {
    if (item.rejected) continue;
    if (item.scope === 'dataflow') {
      dataflows.set(canonical([item.diagramPath, item.dataflow]), { diagramPath: item.diagramPath, dataflow: item.dataflow });
    } else if (item.scope === 'relationship') {
      entities.add(item.source);
      entities.add(item.target);
    } else if (item.scope === 'flow') {
      if (item.node !== undefined) {
        nodes.set(canonical([item.diagramPath, item.node, item.storeKind]), { diagramPath: item.diagramPath, node: item.node, ...(item.storeKind === undefined ? {} : { storeKind: item.storeKind }) });
      } else if (item.kind === 'removed' && rejectedDiagrams.some(path => path.startsWith(item.diagramPath + '/'))) {
        heldBack.push({ diagram: item.diagramPath });
      } else {
        diagrams.add(item.diagramPath);
      }
    } else {
      entities.add(item.entity);
    }
  }
  const held = new Set(rejects.flatMap(target => ('entity' in target ? [target.entity] : [])));
  const counts = await approveTargets(modelDir, { entities: [...entities], nodes: [...nodes.values()], diagrams: [...diagrams], dataflows: [...dataflows.values()] }, held);
  return { ...counts, skipped: [...rejects, ...heldBack].map(targetLabel) };
}
