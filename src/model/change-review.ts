import type { ColumnDef, Model, ModelEdge, ModelNode, SubtypeCluster } from './parse';
import type { FlowDiagram, FlowEdge, FlowEndpoint, FlowExternal, FlowProcess, FlowStoreRef } from '../flows/flow-parse';
import { SYNTHETIC_DIAGRAM_IDS } from '../flows/flow-derive-levels';
import { isRecord, md, parseFrontmatter } from '../flows/flow-markdown';
import { linkStateNeutral } from './wikilink';
import { dataflowName, normalizeDataflowName } from '../flows/dataflow-name';
import { processExampleBlocks } from '../flows/process-example-blocks';

export { dataflowName, normalizeDataflowName } from '../flows/dataflow-name';

/** The parsed model and flows at the last approval, stored as `.ignatius/baseline.json`. */
export type ModelSnapshot = { version: 1; model: Model; flows: FlowDiagram[] };

export type ChangeKind = 'added' | 'removed' | 'changed';

export type FlowNodeKind = 'process' | 'external' | 'store';

/** One semantic difference between two snapshots. `fields` is set on `changed` items only. */
export type ChangeItem =
  | { scope: 'entity'; kind: ChangeKind; entity: string; fields?: string[] }
  | {
      scope: 'column';
      kind: ChangeKind;
      entity: string;
      column: string;
      fields?: string[];
      /** Set on `removed` items: the column as the baseline defined it. */
      def?: ColumnDef;
    }
  | { scope: 'relationship'; kind: ChangeKind; source: string; target: string; on: Record<string, string>; fields?: string[] }
  | { scope: 'doc'; kind: 'changed'; entity: string }
  | {
      scope: 'flow';
      kind: ChangeKind;
      /** `FlowDiagram.id`, the name change notes use. */
      diagram: string;
      /** Ancestor ids joined by `/`; unique where sub-DFD ids repeat under different parents. */
      diagramPath: string;
      node?: string;
      nodeKind?: FlowNodeKind;
      /** Set on store items; `node` is the store name, which kinds can share. */
      storeKind?: FlowStoreRef['kind'];
      /** Set on a process's example rows: the table (`processExampleBlocks` key), the row, and its current position. */
      example?: { block: string; row: string; index?: number };
      fields?: string[];
    }
  | {
      /** One arrow in a diagram; arrows on the same pair share `dataflow`, so approval and feedback by name cover all of them. */
      scope: 'dataflow';
      kind: ChangeKind;
      diagram: string;
      diagramPath: string;
      /** `<from> -> <to>`, the name notes, feedback, and approval use. */
      dataflow: string;
      from: string;
      to: string;
      /** Set on changed and removed arrows: the baseline's data and label. */
      before?: { label?: string; data: FlowEdge['data'] };
      fields?: string[];
    }
  | {
      scope: 'example';
      kind: ChangeKind;
      entity: string;
      /** The row's primary-key values, or `row <n>` when the rows cannot be matched by key. */
      row: string;
      /** Position in the current `examples`; absent on removed rows. */
      index?: number;
      /** Columns whose value changed, on `changed` rows. */
      fields?: string[];
    };

/** Targeted reasons a note gives, looked up by what they explain. */
export type NoteReasons = {
  entities: Record<string, string>;
  /** Entity id → column name → reason. */
  columns: Record<string, Record<string, string>>;
  diagrams: Record<string, string>;
  /** `FlowDiagram.id` → node name → reason. */
  nodes: Record<string, Record<string, string>>;
  /** `FlowDiagram.id` → data flow name → reason. */
  dataflows: Record<string, Record<string, string>>;
  /** Entity id → reason for its example rows. */
  examples: Record<string, string>;
};

export type ChangeNote = {
  file: string;
  title: string;
  /** Entity id → column names the note touches. */
  entities: Record<string, string[]>;
  /** `FlowDiagram.id` → process/external ids and store names the note touches. */
  flows: Record<string, string[]>;
  /** `FlowDiagram.id` → data flow names (`<from> -> <to>`) the note touches; every key is also in `flows`. */
  dataflows: Record<string, string[]>;
  reasons: NoteReasons;
  /** Feedback ids this note's session acted on. */
  addresses: string[];
  /** The note file's mtime, ISO. */
  writtenAt: string;
  bodyHtml: string;
};

export type ChangeNoteError = { file: string; error: string };

export type ItemReason = { note: string; text: string };

export type ReviewedItem = ChangeItem & {
  status: 'explained' | 'unexplained';
  notes: string[];
  /** Each covering note's most specific reason for this item; empty when none gives one. */
  reasons: ItemReason[];
  /** ISO time the item first appeared in this form (see `.ignatius/seen.json`). */
  seenAt: string;
  /** An open reject feedback targets this item. */
  rejected: boolean;
};

/** `diagram` is a `diagramPath`, the form `ChangeItem` carries for approval. */
export type FeedbackTarget =
  | { entity: string; column?: string; examples?: true }
  | { diagram: string; node?: string; dataflow?: string };

export type Feedback = {
  id: string;
  kind: 'comment' | 'reject';
  target: FeedbackTarget;
  created: string;
  body: string;
  bodyHtml: string;
  /** Note files whose `addresses` lists this id. */
  addressedBy: string[];
};

/** Entities and flow nodes (or whole diagrams, `node` absent) already approved, so notes naming them raise no claims. */
export type ApprovedTargets = {
  entities: string[];
  nodes: { diagramPath: string; node?: string }[];
  dataflows: { diagramPath: string; dataflow: string }[];
};

export type ReviewContext = {
  approved?: ApprovedTargets;
  /** Stamp per `itemKey`; items without one read as now. */
  seenAt?: ReadonlyMap<string, string>;
  rejected?: FeedbackTarget[];
};

/** Something a note names that has no matching change item. */
export type ChangeClaim =
  | { note: string; entity: string; column?: string }
  | { note: string; diagram: string; node?: string; dataflow?: string };

export type ChangeReview = {
  items: ReviewedItem[];
  claims: ChangeClaim[];
  notes: ChangeNote[];
  noteErrors: ChangeNoteError[];
  feedback: Feedback[];
  feedbackErrors: ChangeNoteError[];
  removedNodes: ModelNode[];
  removedEdges: ModelEdge[];
};

type Fields = Record<string, unknown>;

/** JSON with object keys sorted, so YAML key order never reads as a change. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (!isRecord(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

function changedFields(before: Fields, after: Fields): string[] {
  return Object.keys(before).filter(key => canonical(before[key]) !== canonical(after[key]));
}

function diffKeyed<T>(
  before: Map<string, T>,
  after: Map<string, T>,
  onAdded: (key: string, value: T) => void,
  onRemoved: (key: string, value: T) => void,
  onBoth: (key: string, was: T, now: T) => void,
): void {
  for (const [key, was] of before) {
    const now = after.get(key);
    if (now === undefined) onRemoved(key, was);
    else onBoth(key, was, now);
  }
  for (const [key, now] of after) {
    if (!before.has(key)) onAdded(key, now);
  }
}

function byKey<T>(values: T[], key: (value: T) => string): Map<string, T> {
  return new Map(values.map(value => [key(value), value]));
}

function subtypesOf(basetype: string, clusters: SubtypeCluster[]): string[] {
  return clusters
    .filter(c => c.basetype === basetype)
    .map(c => canonical({ exclusive: c.exclusive, desc: c.desc, members: [...c.members].sort(), hasDiscriminator: c.hasDiscriminator }))
    .sort();
}

function entityFields(node: ModelNode, clusters: SubtypeCluster[]): Fields {
  return {
    pk: [...node.pk].sort(),
    ak: node.alternateKeys.map(ak => canonical({ rule: ak.rule, columns: [...ak.columns].sort() })).sort(),
    classification: node.classification,
    group: node.group,
    description: node.description,
    singleton: node.singleton ?? false,
    subtypes: subtypesOf(node.id, clusters),
  };
}

function columnFields(column: ColumnDef): Fields {
  return { type: column.type, nullable: column.nullable ?? false, default: column.default, desc: column.desc };
}

function relationshipFields(edge: ModelEdge): Fields {
  return { identifying: edge.identifying, on: edge.on, predicate: edge.predicate, cardinality: edge.cardinality };
}

function diffEntities(before: Model, after: Model, items: ChangeItem[]): void {
  diffKeyed(
    byKey(before.nodes, n => n.id),
    byKey(after.nodes, n => n.id),
    entity => items.push({ scope: 'entity', kind: 'added', entity }),
    entity => items.push({ scope: 'entity', kind: 'removed', entity }),
    (entity, was, now) => {
      const fields = changedFields(entityFields(was, before.subtypeClusters), entityFields(now, after.subtypeClusters));
      if (fields.length > 0) items.push({ scope: 'entity', kind: 'changed', entity, fields });
      diffKeyed(
        new Map(Object.entries(was.columns)),
        new Map(Object.entries(now.columns)),
        column => items.push({ scope: 'column', kind: 'added', entity, column }),
        (column, def) => items.push({ scope: 'column', kind: 'removed', entity, column, def }),
        (column, wasCol, nowCol) => {
          const colFields = changedFields(columnFields(wasCol), columnFields(nowCol));
          if (colFields.length > 0) items.push({ scope: 'column', kind: 'changed', entity, column, fields: colFields });
        },
      );
      diffExamples(entity, now.pk, was.examples ?? [], now.examples ?? [], items);
      if (linkStateNeutral(was.bodyHtml) !== linkStateNeutral(now.bodyHtml)) items.push({ scope: 'doc', kind: 'changed', entity });
    },
  );
}

type ExampleRow = Record<string, unknown>;

/** Each row's primary-key values, or null when a row lacks one or two rows share one. */
function exampleKeys(pk: string[], rows: ExampleRow[]): string[] | null {
  if (pk.length === 0) return null;
  const keys: string[] = [];
  for (const row of rows) {
    if (pk.some(column => row[column] === undefined || row[column] === null)) return null;
    keys.push(pk.map(column => column + '=' + String(row[column])).join(', '));
  }
  return new Set(keys).size === keys.length ? keys : null;
}

type RowChange = { kind: ChangeKind; row: string; index?: number; fields?: string[] };

/** Rows match by primary key when both sides allow it, else by position. */
function diffExampleRows(pk: string[], before: ExampleRow[], after: ExampleRow[], push: (change: RowChange) => void): void {
  const wasKeys = exampleKeys(pk, before);
  const nowKeys = exampleKeys(pk, after);
  const keyed = wasKeys !== null && nowKeys !== null;
  const rowsByKey = (rows: ExampleRow[], keys: string[] | null) =>
    new Map(rows.map((row, index) => [keyed && keys ? keys[index] ?? '' : 'row ' + (index + 1), { row, index }]));
  diffKeyed(
    rowsByKey(before, wasKeys),
    rowsByKey(after, nowKeys),
    (row, now) => push({ kind: 'added', row, index: now.index }),
    row => push({ kind: 'removed', row }),
    (row, was, now) => {
      const columns = [...new Set([...Object.keys(was.row), ...Object.keys(now.row)])];
      const fields = columns.filter(column => canonical(was.row[column]) !== canonical(now.row[column]));
      if (fields.length > 0) push({ kind: 'changed', row, index: now.index, fields });
    },
  );
}

function diffExamples(entity: string, pk: string[], before: ExampleRow[], after: ExampleRow[], items: ChangeItem[]): void {
  diffExampleRows(pk, before, after, change => items.push({ scope: 'example', entity, ...change }));
}

/** A process's example rows, matched by position within the table of the same name. */
function diffProcessExamples(where: FlowWhere, was: FlowProcess, now: FlowProcess, items: ChangeItem[]): void {
  const before = new Map(processExampleBlocks(was.examples).map(block => [block.key, block.entry.rows]));
  const after = new Map(processExampleBlocks(now.examples).map(block => [block.key, block.entry.rows]));
  for (const block of new Set([...before.keys(), ...after.keys()])) {
    diffExampleRows([], before.get(block) ?? [], after.get(block) ?? [], ({ kind, row, index, fields }) => items.push({
      scope: 'flow',
      kind,
      ...where,
      node: now.id,
      example: { block, row, ...(index !== undefined ? { index } : {}) },
      ...(fields ? { fields } : {}),
    }));
  }
}

function relationshipPair(edge: ModelEdge): string {
  return `${edge.source}\u0000${edge.target}`;
}

/** A source+target pair with two edges (dual-FK, self-referential) also keys on the FK mapping, or one would overwrite the other. */
function diffRelationships(before: ModelEdge[], after: ModelEdge[], items: ChangeItem[]): void {
  const shared = new Set<string>();
  for (const edges of [before, after]) {
    const seen = new Set<string>();
    for (const edge of edges) {
      const pair = relationshipPair(edge);
      if (seen.has(pair)) shared.add(pair);
      seen.add(pair);
    }
  }
  const key = (edge: ModelEdge) => {
    const pair = relationshipPair(edge);
    return shared.has(pair) ? `${pair}\u0000${canonical(edge.on)}` : pair;
  };
  const item = (kind: ChangeKind, edge: ModelEdge, fields?: string[]): ChangeItem => ({
    scope: 'relationship',
    kind,
    source: edge.source,
    target: edge.target,
    on: edge.on,
    ...(fields ? { fields } : {}),
  });
  diffKeyed(
    byKey(before, key),
    byKey(after, key),
    (_k, edge) => items.push(item('added', edge)),
    (_k, edge) => items.push(item('removed', edge)),
    (_k, was, now) => {
      const fields = changedFields(relationshipFields(was), relationshipFields(now));
      if (fields.length > 0) items.push(item('changed', now, fields));
    },
  );
}

function endpointKey(endpoint: FlowEndpoint | FlowStoreRef): string {
  return `${endpoint.kind}:${endpoint.name}`;
}

const processId = (p: FlowProcess) => p.id;
const externalId = (e: FlowExternal) => e.id;

type FlowNodeName = { node: string; storeKind?: FlowStoreRef['kind'] };

const processName = (p: FlowProcess): FlowNodeName => ({ node: p.id });
const externalName = (e: FlowExternal): FlowNodeName => ({ node: e.id });
const storeName = (s: FlowStoreRef): FlowNodeName => ({ node: s.name, storeKind: s.kind });

function dataflowFields(edge: FlowEdge): Fields {
  return { data: Array.isArray(edge.data) ? [...edge.data].sort() : edge.data, label: edge.label, cluster: edge.cluster?.slug };
}

/** Arrows match by their two nodes; a pair carrying more than one arrow also keys on the data, as relationships do on the FK. */
function diffDataflows(where: { diagram: string; diagramPath: string }, before: FlowEdge[], after: FlowEdge[], items: ChangeItem[]): void {
  const shared = new Set<string>();
  for (const edges of [before, after]) {
    const seen = new Set<string>();
    for (const edge of edges) {
      const name = dataflowName(edge);
      if (seen.has(name)) shared.add(name);
      seen.add(name);
    }
  }
  const key = (edge: FlowEdge) => {
    const name = dataflowName(edge);
    return shared.has(name) ? name + '\u0000' + canonical(dataflowFields(edge)['data']) : name;
  };
  const item = (kind: ChangeKind, edge: FlowEdge, was?: FlowEdge, fields?: string[]): ChangeItem => ({
    scope: 'dataflow',
    kind,
    ...where,
    dataflow: dataflowName(edge),
    from: edge.from.name,
    to: edge.to.name,
    ...(was ? { before: { data: was.data, ...(was.label !== undefined ? { label: was.label } : {}) } } : {}),
    ...(fields ? { fields } : {}),
  });
  diffKeyed(
    byKey(before, key),
    byKey(after, key),
    (_k, edge) => items.push(item('added', edge)),
    (_k, edge) => items.push(item('removed', edge, edge)),
    (_k, was, now) => {
      const fields = changedFields(dataflowFields(was), dataflowFields(now));
      if (fields.length > 0) items.push(item('changed', now, was, fields));
    },
  );
}

function processFields(p: FlowProcess): Fields {
  return {
    label: p.label,
    number: p.number,
    description: p.description,
    body: p.bodyHtml,
  };
}

function externalFields(e: FlowExternal): Fields {
  return { label: e.label, kind: e.kind, description: e.description, body: e.bodyHtml };
}

function storeFields(s: FlowStoreRef): Fields {
  return { kind: s.kind, displayName: s.displayName, description: s.description, body: s.bodyHtml };
}

/** A diagram path as authors write it, without the derived context and system levels. */
export function displayDiagramPath(path: string): string {
  return path.split('/').filter(segment => !SYNTHETIC_DIAGRAM_IDS.has(segment)).join('/');
}

/** The `flattenDiagrams` key for a path typed with or without the derived levels; the input itself when none or several match. */
export function resolveDiagramPath(typed: string, keys: Iterable<string>): string {
  const all = [...keys];
  if (all.includes(typed)) return typed;
  const matches = all.filter(key => displayDiagramPath(key) === typed);
  const [only] = matches;
  return matches.length === 1 && only !== undefined ? only : typed;
}

/** Skips the derived context and L1 diagrams: no note can name them, and their nodes repeat the leaves'. */
export function flattenDiagrams(
  diagrams: FlowDiagram[],
  parentPath = '',
  into = new Map<string, FlowDiagram>(),
): Map<string, FlowDiagram> {
  for (const d of diagrams) {
    const path = parentPath ? `${parentPath}/${d.id}` : d.id;
    if (!SYNTHETIC_DIAGRAM_IDS.has(d.id)) into.set(path, d);
    flattenDiagrams(d.subDfds, path, into);
  }
  return into;
}

type FlowWhere = { diagram: string; diagramPath: string; nodeKind: FlowNodeKind };

function diffFlowNodes<T>(
  where: FlowWhere,
  before: Map<string, T>,
  after: Map<string, T>,
  nameOf: (node: T) => FlowNodeName,
  fieldsOf: (node: T) => Fields,
  items: ChangeItem[],
): void {
  diffKeyed(
    before,
    after,
    (_key, value) => items.push({ scope: 'flow', kind: 'added', ...where, ...nameOf(value) }),
    (_key, value) => items.push({ scope: 'flow', kind: 'removed', ...where, ...nameOf(value) }),
    (_key, was, now) => {
      const fields = changedFields(fieldsOf(was), fieldsOf(now));
      if (fields.length > 0) items.push({ scope: 'flow', kind: 'changed', ...where, ...nameOf(now), fields });
    },
  );
}

function diffFlows(before: FlowDiagram[], after: FlowDiagram[], items: ChangeItem[]): void {
  diffKeyed(
    flattenDiagrams(before),
    flattenDiagrams(after),
    (diagramPath, d) => items.push({ scope: 'flow', kind: 'added', diagram: d.id, diagramPath }),
    (diagramPath, d) => items.push({ scope: 'flow', kind: 'removed', diagram: d.id, diagramPath }),
    (diagramPath, was, now) => {
      const at = (nodeKind: FlowNodeKind): FlowWhere => ({ diagram: now.id, diagramPath, nodeKind });
      diffFlowNodes(at('process'), byKey(was.processes, processId), byKey(now.processes, processId), processName, processFields, items);
      const wasProcesses = byKey(was.processes, processId);
      for (const process of now.processes) {
        const before = wasProcesses.get(processId(process));
        if (before) diffProcessExamples(at('process'), before, process, items);
      }
      diffFlowNodes(at('external'), byKey(was.externals, externalId), byKey(now.externals, externalId), externalName, externalFields, items);
      diffFlowNodes(at('store'), byKey(was.storeRefs, endpointKey), byKey(now.storeRefs, endpointKey), storeName, storeFields, items);
      diffDataflows({ diagram: now.id, diagramPath }, was.edges, now.edges, items);
    },
  );
}

/** Every semantic difference from `baseline` to `current`. Ordering of keys, columns, nodes, and edges is ignored. */
export function diffSnapshots(baseline: ModelSnapshot, current: ModelSnapshot): ChangeItem[] {
  const items: ChangeItem[] = [];
  diffEntities(baseline.model, current.model, items);
  diffRelationships(baseline.model.edges, current.model.edges, items);
  diffFlows(baseline.flows, current.flows, items);
  return items;
}

type TargetForms = {
  names: Record<string, string[]>;
  /** Entity or diagram → its `why`. */
  why: Record<string, string>;
  /** Entity → column, or diagram → node, → reason. */
  children: Record<string, Record<string, string>>;
  /** Entity → reason for its example rows. */
  examples: Record<string, string>;
  /** Diagram → data flow names, and → name → reason. */
  dataflows: Record<string, string[]>;
  dataflowReasons: Record<string, Record<string, string>>;
};

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** A list of names, or a mapping name → reason; the reasons come back only for the mapping. */
function readChildren(value: unknown, label: string): { names: string[]; reasons: Record<string, string> } | string {
  if (Array.isArray(value)) {
    if (!value.every((entry): entry is string => typeof entry === 'string')) return `\`${label}\` must be a list of names or a mapping of name to reason`;
    return { names: value, reasons: {} };
  }
  if (!isRecord(value)) return `\`${label}\` must be a list of names or a mapping of name to reason`;
  const reasons: Record<string, string> = {};
  for (const [name, reason] of Object.entries(value)) {
    if (typeof reason !== 'string') return `\`${label}.${name}\` must be a reason string`;
    if (reason.trim() !== '') reasons[name] = reason;
  }
  return { names: Object.keys(value), reasons };
}

/** The mapping form's third key: `examples` (a reason) under an entity, `dataflows` (names or name → reason) under a diagram. */
function readExtra(forms: TargetForms, name: string, label: string, extraKey: 'examples' | 'dataflows', value: unknown): string | null {
  if (value === undefined) return null;
  if (extraKey === 'examples') {
    if (typeof value !== 'string') return `\`${label}.examples\` must be a reason string`;
    if (value.trim() !== '') forms.examples[name] = value;
    return null;
  }
  const children = readChildren(value, `${label}.dataflows`);
  if (typeof children === 'string') return children;
  const names: string[] = [];
  const reasons: Record<string, string> = {};
  for (const typed of children.names) {
    const normalized = normalizeDataflowName(typed);
    if (normalized === null) return `\`${label}.dataflows\` names a data flow as \`<from> -> <to>\`, not \`${typed}\``;
    names.push(normalized);
    const reason = own(children.reasons, typed);
    if (reason !== undefined) reasons[normalized] = reason;
  }
  forms.dataflows[name] = names;
  if (Object.keys(reasons).length > 0) forms.dataflowReasons[name] = reasons;
  return null;
}

function readTargets(value: unknown, key: string, childKey: 'columns' | 'nodes', extraKey: 'examples' | 'dataflows'): TargetForms | string {
  const forms: TargetForms = { names: {}, why: {}, children: {}, examples: {}, dataflows: {}, dataflowReasons: {} };
  if (value === undefined || value === null) return forms;
  if (!isRecord(value)) return `\`${key}\` must be a mapping`;
  for (const [name, form] of Object.entries(value)) {
    const label = `${key}.${name}`;
    if (form === null) {
      forms.names[name] = [];
    } else if (typeof form === 'string') {
      forms.names[name] = [];
      if (form.trim() !== '') forms.why[name] = form;
    } else if (Array.isArray(form)) {
      const children = readChildren(form, label);
      if (typeof children === 'string') return children;
      forms.names[name] = children.names;
    } else if (isRecord(form)) {
      const unknownKey = Object.keys(form).find(k => k !== 'why' && k !== childKey && k !== extraKey);
      if (unknownKey !== undefined) return `\`${label}\` has unknown key \`${unknownKey}\` (expected \`why\`, \`${childKey}\`, or \`${extraKey}\`)`;
      const why = form['why'];
      if (why !== undefined && typeof why !== 'string') return `\`${label}.why\` must be a string`;
      if (why !== undefined && why.trim() !== '') forms.why[name] = why;
      const children = form[childKey] === undefined ? { names: [], reasons: {} } : readChildren(form[childKey], `${label}.${childKey}`);
      if (typeof children === 'string') return children;
      forms.names[name] = children.names;
      if (Object.keys(children.reasons).length > 0) forms.children[name] = children.reasons;
      const extraError = readExtra(forms, name, label, extraKey, form[extraKey]);
      if (extraError !== null) return extraError;
    } else {
      return `\`${label}\` must be a list of names, a reason, or a mapping with \`why\`, \`${childKey}\`, and \`${extraKey}\``;
    }
  }
  return forms;
}

function readAddresses(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) return '`addresses` must be a list of feedback ids';
  return value;
}

/** Parse one `.ignatius/changes/<slug>.md` note. Bad frontmatter yields an error value, never a throw. */
export function parseChangeNote(file: string, text: string, writtenAt: string = new Date().toISOString()): ChangeNote | ChangeNoteError {
  let parsed: { frontmatter: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter(text);
  } catch (err) {
    return { file, error: err instanceof Error ? err.message : String(err) };
  }
  const { frontmatter, body } = parsed;

  const title = frontmatter['title'];
  if (typeof title !== 'string') return { file, error: '`title` must be a string' };
  const entities = readTargets(frontmatter['entities'], 'entities', 'columns', 'examples');
  if (typeof entities === 'string') return { file, error: entities };
  const flows = readTargets(frontmatter['flows'], 'flows', 'nodes', 'dataflows');
  if (typeof flows === 'string') return { file, error: flows };
  const addresses = readAddresses(frontmatter['addresses']);
  if (typeof addresses === 'string') return { file, error: addresses };

  return {
    file,
    title,
    entities: entities.names,
    flows: flows.names,
    dataflows: flows.dataflows,
    reasons: {
      entities: entities.why,
      columns: entities.children,
      diagrams: flows.why,
      nodes: flows.children,
      dataflows: flows.dataflowReasons,
      examples: entities.examples,
    },
    addresses,
    writtenAt,
    bodyHtml: md.render(body),
  };
}

function listed(lists: Record<string, string[]>, name: string, member?: string): boolean {
  if (!Object.hasOwn(lists, name)) return false;
  return member === undefined || (lists[name]?.includes(member) ?? false);
}

function covers(note: ChangeNote, item: ChangeItem): boolean {
  switch (item.scope) {
    case 'entity':
    case 'doc':
    case 'example':
      return listed(note.entities, item.entity);
    case 'column':
      return listed(note.entities, item.entity, item.column);
    case 'relationship':
      return listed(note.entities, item.source) || listed(note.entities, item.target);
    case 'flow':
      return listed(note.flows, item.diagram, item.node);
    case 'dataflow':
      return listed(note.dataflows, item.diagram, item.dataflow)
        || listed(note.flows, item.diagram, item.from)
        || listed(note.flows, item.diagram, item.to);
  }
}

/** The note's most specific targeted reason for an item it covers. */
function reasonFor(note: ChangeNote, item: ChangeItem): string | undefined {
  const { reasons } = note;
  switch (item.scope) {
    case 'entity':
    case 'doc':
      return own(reasons.entities, item.entity);
    case 'column':
      return own(own(reasons.columns, item.entity) ?? {}, item.column) ?? own(reasons.entities, item.entity);
    case 'relationship':
      return own(reasons.entities, item.source) ?? own(reasons.entities, item.target);
    case 'example':
      return own(reasons.examples, item.entity) ?? own(reasons.entities, item.entity);
    case 'flow':
      if (item.node === undefined) return own(reasons.diagrams, item.diagram);
      return own(own(reasons.nodes, item.diagram) ?? {}, item.node) ?? own(reasons.diagrams, item.diagram);
    case 'dataflow': {
      const nodes = own(reasons.nodes, item.diagram) ?? {};
      return own(own(reasons.dataflows, item.diagram) ?? {}, item.dataflow)
        ?? own(nodes, item.from)
        ?? own(nodes, item.to)
        ?? own(reasons.diagrams, item.diagram);
    }
  }
}

export function touchesEntity(item: ChangeItem, entity: string): boolean {
  if (item.scope === 'relationship') return item.source === entity || item.target === entity;
  if (item.scope === 'flow' || item.scope === 'dataflow') return false;
  return item.entity === entity;
}

/** Whether an item is on a feedback target: an entity takes its columns, rows, and relationships, a node (any
 *  `storeKind`) its arrows, a diagram only its own added/removed item. */
export function itemOnTarget(item: ChangeItem, target: FeedbackTarget): boolean {
  if ('entity' in target) {
    if (target.examples) return item.scope === 'example' && item.entity === target.entity;
    if (target.column === undefined) return touchesEntity(item, target.entity);
    return item.scope === 'column' && item.entity === target.entity && item.column === target.column;
  }
  if (target.dataflow !== undefined) {
    return item.scope === 'dataflow' && item.diagramPath === target.diagram && item.dataflow === target.dataflow;
  }
  if (item.scope === 'dataflow') {
    return target.node !== undefined && item.diagramPath === target.diagram && (item.from === target.node || item.to === target.node);
  }
  return item.scope === 'flow' && item.diagramPath === target.diagram && item.node === target.node;
}

/** Identity of an item plus its sorted fields, so an edit that touches more fields reads as a new item. */
export function itemKey(item: ChangeItem): string {
  return canonical({
    scope: item.scope,
    kind: item.kind,
    entity: 'entity' in item ? item.entity : undefined,
    column: 'column' in item ? item.column : undefined,
    source: 'source' in item ? item.source : undefined,
    target: 'target' in item ? item.target : undefined,
    on: 'on' in item ? item.on : undefined,
    diagramPath: 'diagramPath' in item ? item.diagramPath : undefined,
    node: 'node' in item ? item.node : undefined,
    storeKind: 'storeKind' in item ? item.storeKind : undefined,
    dataflow: 'dataflow' in item ? item.dataflow : undefined,
    row: 'row' in item ? item.row : undefined,
    example: 'example' in item && item.example ? { block: item.example.block, row: item.example.row } : undefined,
    fields: 'fields' in item && item.fields ? [...item.fields].sort() : undefined,
  });
}

export const lastSegment = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function unchangedClaims(note: ChangeNote, items: ChangeItem[], approved: ApprovedTargets): ChangeClaim[] {
  const claims: ChangeClaim[] = [];
  for (const [entity, columns] of Object.entries(note.entities)) {
    if (approved.entities.includes(entity)) continue;
    const entityItems = items.filter(item => touchesEntity(item, entity));
    if (entityItems.length === 0) {
      claims.push({ note: note.file, entity });
      continue;
    }
    if (entityItems.some(item => item.scope === 'entity' && item.kind !== 'changed')) continue;
    for (const column of columns) {
      if (!entityItems.some(item => item.scope === 'column' && item.column === column)) {
        claims.push({ note: note.file, entity, column });
      }
    }
  }
  for (const [diagram, nodes] of Object.entries(note.flows)) {
    const approvedHere = approved.nodes.filter(n => lastSegment(n.diagramPath) === diagram);
    const approvedFlowsHere = approved.dataflows.filter(d => lastSegment(d.diagramPath) === diagram);
    const diagramItems = items.filter(item => (item.scope === 'flow' || item.scope === 'dataflow') && item.diagram === diagram);
    if (diagramItems.length === 0) {
      if (approvedHere.length === 0 && approvedFlowsHere.length === 0) claims.push({ note: note.file, diagram });
      continue;
    }
    if (diagramItems.some(item => item.scope === 'flow' && item.node === undefined)) continue;
    for (const node of nodes) {
      const wasApproved = approvedHere.some(n => n.node === node || n.node === undefined)
        || approvedFlowsHere.some(d => d.dataflow.startsWith(node + ' -> ') || d.dataflow.endsWith(' -> ' + node));
      const changed = diagramItems.some(item =>
        item.scope === 'flow' ? item.node === node : item.scope === 'dataflow' && (item.from === node || item.to === node));
      if (!wasApproved && !changed) claims.push({ note: note.file, diagram, node });
    }
    for (const dataflow of own(note.dataflows, diagram) ?? []) {
      const wasApproved = approvedFlowsHere.some(d => d.dataflow === dataflow);
      if (!wasApproved && !diagramItems.some(item => item.scope === 'dataflow' && item.dataflow === dataflow)) {
        claims.push({ note: note.file, diagram, dataflow });
      }
    }
  }
  return claims;
}

/** Coverage per docs/spec/model-change-review.md. `baseline` supplies the nodes and edges of removed items. */
export function crossCheck(
  items: ChangeItem[],
  parsedNotes: (ChangeNote | ChangeNoteError)[],
  baseline: Model,
  context: ReviewContext = {},
): ChangeReview {
  const notes: ChangeNote[] = [];
  const noteErrors: ChangeNoteError[] = [];
  for (const parsed of parsedNotes) {
    if ('error' in parsed) noteErrors.push(parsed);
    else notes.push(parsed);
  }

  const now = new Date().toISOString();
  const rejected = context.rejected ?? [];
  const approved = context.approved ?? { entities: [], nodes: [], dataflows: [] };
  const reviewed = items.map((item): ReviewedItem => {
    const covering = notes.filter(note => covers(note, item));
    return {
      ...item,
      status: covering.length > 0 ? 'explained' : 'unexplained',
      notes: covering.map(note => note.file),
      reasons: covering.flatMap(note => {
        const text = reasonFor(note, item);
        return text === undefined ? [] : [{ note: note.file, text }];
      }),
      seenAt: context.seenAt?.get(itemKey(item)) ?? now,
      rejected: rejected.some(target => itemOnTarget(item, target)),
    };
  });

  const removedIds = new Set(items.flatMap(i => (i.scope === 'entity' && i.kind === 'removed' ? [i.entity] : [])));
  const removedEdgeKeys = new Set(
    items.flatMap(i => (i.scope === 'relationship' && i.kind === 'removed' ? [canonical([i.source, i.target, i.on])] : [])),
  );

  return {
    items: reviewed,
    claims: notes.flatMap(note => unchangedClaims(note, items, approved)),
    notes,
    noteErrors,
    feedback: [],
    feedbackErrors: [],
    removedNodes: baseline.nodes.filter(n => removedIds.has(n.id)),
    removedEdges: baseline.edges.filter(e => removedEdgeKeys.has(canonical([e.source, e.target, e.on]))),
  };
}
