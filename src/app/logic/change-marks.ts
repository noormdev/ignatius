import type { ColumnDef } from '../../model/parse';
import type { ChangeKind, ChangeNote, ChangeReview, ReviewedItem } from '../../model/change-review';
import type { FlowDiagram } from '../../flows/flow-parse';

/** Gaussian standard deviation of a change glow, in diagram units; graph and flow glows share it so they match. */
export const GLOW_BLUR = 3.5;
/** How far a change glow's shape extends past the node's edge before blurring, in diagram units. */
export const GLOW_SPREAD = 3;

/** How one rendered element changed since the last approval. */
export type ChangeMark = { change: ChangeKind; unexplained: boolean };

/** The class that tints a table row by its change. */
export function changeRowClass(mark: ChangeMark | undefined): string | undefined {
  if (!mark) return undefined;
  return `change-row change-row--${mark.change}${mark.unexplained ? ' change-row--unexplained' : ''}`;
}

/** A mark with the review items behind it and the change notes that cover any of them. */
export type ExplainedChanges = {
  mark: ChangeMark;
  items: ReviewedItem[];
  notes: ChangeNote[];
};

export type EntityChanges = ExplainedChanges & {
  columns: Map<string, ChangeMark>;
  /** Columns gone from the current model, as the baseline defined them. */
  removedColumns: [string, ColumnDef][];
};

function coveringNotes(notes: ChangeNote[], items: ReviewedItem[]): ChangeNote[] {
  const files = new Set(items.flatMap(item => item.notes));
  return notes.filter(note => files.has(note.file));
}

/** Items grouped by `keyOf`, each group with its combined mark and covering notes. */
function groupChanges(
  notes: ChangeNote[],
  items: ReviewedItem[],
  keyOf: (item: ReviewedItem) => string,
  kindOf: (item: ReviewedItem) => ChangeKind = item => item.kind,
): Map<string, ExplainedChanges> {
  const marks = new Map<string, ChangeMark>();
  const byKey = new Map<string, ReviewedItem[]>();
  for (const item of items) {
    const key = keyOf(item);
    addMark(marks, key, kindOf(item), item.status === 'unexplained');
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  const result = new Map<string, ExplainedChanges>();
  for (const [key, grouped] of byKey) {
    const mark = marks.get(key);
    if (mark) result.set(key, { mark, items: grouped, notes: coveringNotes(notes, grouped) });
  }
  return result;
}

/** A process's example row changes the process; it does not add or remove it. */
function nodeKindOf(item: ReviewedItem): ChangeKind {
  return item.scope === 'flow' && item.example ? 'changed' : item.kind;
}

/** Per flow node, keyed `proc:<id>`, `ext:<id>`, or `<store kind>:<name>`: items naming the node in any diagram
 *  (or only in `diagramPath`), and, for a process, the item adding or removing the diagram it opens. */
export function flowNodeChanges(review: ChangeReview, diagramPath?: string): Map<string, ExplainedChanges> {
  const items = review.items.filter(item =>
    item.scope === 'flow' && (diagramPath === undefined || (item.node !== undefined && item.diagramPath === diagramPath)));
  return groupChanges(
    review.notes,
    items,
    item => {
      if (item.scope !== 'flow' || item.node === undefined) return item.scope === 'flow' ? `proc:${item.diagram}` : '';
      return item.nodeKind === 'process' ? `proc:${item.node}`
        : item.nodeKind === 'external' ? `ext:${item.node}`
        : `${item.storeKind}:${item.node}`;
    },
    item => (item.scope === 'flow' && item.node === undefined ? 'changed' : nodeKindOf(item)),
  );
}

/** One diagram's arrow items by data flow name (`<from> -> <to>`). */
export function dataflowChanges(review: ChangeReview, diagramPath: string): Map<string, ExplainedChanges> {
  const items = review.items.filter(item => item.scope === 'dataflow' && item.diagramPath === diagramPath);
  return groupChanges(review.notes, items, item => (item.scope === 'dataflow' ? item.dataflow : ''));
}

/** The glow for each arrow drawn on the diagram; a removed sibling on the same pair is not drawn, so it does not mark them. */
export function drawnDataflowMarks(review: ChangeReview, diagramPath: string): Map<string, ChangeMark> {
  const items = review.items.filter(item => item.scope === 'dataflow' && item.diagramPath === diagramPath && item.kind !== 'removed');
  const grouped = groupChanges(review.notes, items, item => (item.scope === 'dataflow' ? item.dataflow : ''));
  return new Map([...grouped].map(([name, changes]) => [name, changes.mark]));
}

/** Several slices as one, for a stack edge that draws several arrows. */
export function mergeChanges(parts: (ExplainedChanges | undefined)[]): ExplainedChanges | undefined {
  const present = parts.filter(part => part !== undefined);
  const notes = [...new Map(present.flatMap(part => part.notes).map(note => [note.file, note])).values()];
  return groupChanges(notes, present.flatMap(part => part.items), () => '').get('');
}

/** The slice of an entity's changes that concern its example rows, or undefined when none do. */
export function exampleChanges(changes: EntityChanges | undefined): ExplainedChanges | undefined {
  const items = changes?.items.filter(item => item.scope === 'example') ?? [];
  if (!changes || items.length === 0) return undefined;
  const files = new Set(items.flatMap(item => item.notes));
  return {
    mark: { change: 'changed', unexplained: items.some(item => item.status === 'unexplained') },
    items,
    notes: changes.notes.filter(note => files.has(note.file)),
  };
}

/** The slice of an entity's changes that concern one column, or undefined when none do. */
export function columnChanges(changes: EntityChanges | undefined, column: string): ExplainedChanges | undefined {
  const mark = changes?.columns.get(column);
  if (!changes || !mark) return undefined;
  const items = changes.items.filter(item => item.scope === 'column' && item.column === column);
  const files = new Set(items.flatMap(item => item.notes));
  return { mark, items, notes: changes.notes.filter(note => files.has(note.file)) };
}

/** An added or removed mark outranks `changed`; unexplained is sticky. */
export function addMark(marks: Map<string, ChangeMark>, id: string, change: ChangeKind, unexplained: boolean): ChangeMark {
  const prev = marks.get(id);
  const mark = {
    change: prev && change === 'changed' ? prev.change : change,
    unexplained: unexplained || (prev?.unexplained ?? false),
  };
  marks.set(id, mark);
  return mark;
}

/** Per-entity marks from entity, column, doc, and example items. A column-only or doc-only change marks its entity changed. */
export function entityChanges(review: ChangeReview): Map<string, EntityChanges> {
  const byEntity = new Map<string, EntityChanges>();
  const entityMarks = new Map<string, ChangeMark>();
  for (const item of review.items) {
    if (item.scope === 'relationship' || item.scope === 'flow' || item.scope === 'dataflow') continue;
    const unexplained = item.status === 'unexplained';
    const mark = addMark(entityMarks, item.entity, item.scope === 'entity' ? item.kind : 'changed', unexplained);
    const entry: EntityChanges = byEntity.get(item.entity) ?? { mark, columns: new Map(), removedColumns: [], items: [], notes: [] };
    entry.mark = mark;
    entry.items.push(item);
    if (item.scope === 'column') {
      addMark(entry.columns, item.column, item.kind, unexplained);
      if (item.def) entry.removedColumns.push([item.column, item.def]);
    }
    byEntity.set(item.entity, entry);
  }
  for (const entry of byEntity.values()) entry.notes = coveringNotes(review.notes, entry.items);
  return byEntity;
}

/** Marks for the nodes of one diagram, keyed by the flow renderer's base token (`proc:id`, `ext:id`, `kind:name`).
 *  A newly added diagram gives its own mark to every node it draws. */
export function flowNodeMarks(review: ChangeReview, diagram: FlowDiagram, diagramPath: string): Map<string, ChangeMark> {
  const marks = new Map<string, ChangeMark>();
  for (const item of review.items) {
    if (item.scope !== 'flow' || item.diagramPath !== diagramPath) continue;
    const unexplained = item.status === 'unexplained';
    if (item.node === undefined) {
      const tokens = [
        ...diagram.processes.map(p => `proc:${p.id}`),
        ...diagram.externals.map(e => `ext:${e.id}`),
        ...diagram.storeRefs.map(s => `${s.kind}:${s.name}`),
      ];
      for (const token of tokens) addMark(marks, token, item.kind, unexplained);
      continue;
    }
    const token = item.nodeKind === 'process' ? `proc:${item.node}`
      : item.nodeKind === 'external' ? `ext:${item.node}`
      : `${item.storeKind}:${item.node}`;
    addMark(marks, token, nodeKindOf(item), unexplained);
  }
  // A table store shows its entity's changes too, so a changed table is seen from the diagram that uses it.
  const entities = entityChanges(review);
  for (const store of diagram.storeRefs) {
    const entity = store.kind === 'db' ? entities.get(store.name) : undefined;
    if (entity) addMark(marks, `db:${store.name}`, 'changed', entity.mark.unexplained);
  }
  return marks;
}

/** The worst change inside a flow index or level menu row's diagram. */
export type ChangeSeverity = 'added' | 'changed' | 'unexplained';

const SEVERITY_RANK: Record<ChangeSeverity, number> = { added: 0, changed: 1, unexplained: 2 };

/** A flow index or level menu row's own mark, the fields its change touched, and the worst change inside its diagram. */
export type FlowRowChanges = { mark: ChangeMark | null; fields: string[]; inside: ChangeSeverity | null };

/** `rowKey` is the row's id path joined by `/`. Its process's item, its own diagram's item, or the item adding the
 *  diagram it sits in marks it; with `opensOwnDiagram`, every other item at or below its own diagram grades `inside`. */
export function flowRowChanges(review: ChangeReview, rowKey: string, opensOwnDiagram: boolean): FlowRowChanges {
  const slash = rowKey.lastIndexOf('/');
  const parentPath = slash < 0 ? null : rowKey.slice(0, slash);
  const processId = rowKey.slice(slash + 1);
  const marks = new Map<string, ChangeMark>();
  const fields = new Set<string>();
  let inside: ChangeSeverity | null = null;
  for (const item of review.items) {
    if (item.scope !== 'flow') continue;
    const unexplained = item.status === 'unexplained';
    const namesProcess = item.nodeKind === 'process' && item.diagramPath === parentPath && item.node === processId;
    const namesDiagram = opensOwnDiagram && item.node === undefined && item.diagramPath === rowKey;
    const addsContainingDiagram = item.node === undefined && item.diagramPath === parentPath;
    if (namesProcess || namesDiagram || addsContainingDiagram) {
      addMark(marks, rowKey, nodeKindOf(item), unexplained);
      item.fields?.forEach(field => fields.add(field));
    } else if (opensOwnDiagram && (item.diagramPath === rowKey || item.diagramPath.startsWith(`${rowKey}/`))) {
      const severity: ChangeSeverity = unexplained ? 'unexplained' : item.kind === 'added' ? 'added' : 'changed';
      if (inside === null || SEVERITY_RANK[severity] > SEVERITY_RANK[inside]) inside = severity;
    }
  }
  return { mark: marks.get(rowKey) ?? null, fields: [...fields], inside };
}
