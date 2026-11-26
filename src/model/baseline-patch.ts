import { FLOW_STORE_KINDS, type FlowDiagram, type FlowStoreRef } from '../flows/flow-parse';
import { SYNTHETIC_DIAGRAM_IDS } from '../flows/flow-derive-levels';
import { isRecord } from '../flows/flow-markdown';
import type { ModelEdge, ModelNode } from './parse';
import { dataflowName, diffSnapshots, displayDiagramPath, itemKey, normalizeDataflowName, touchesEntity, type ChangeItem, type ModelSnapshot } from './change-review';

export type ApproveNode = { diagramPath: string; node: string; storeKind?: FlowStoreRef['kind'] };

/** Every arrow named `<from> -> <to>` in the diagram. */
export type ApproveDataflow = { diagramPath: string; dataflow: string };

export type ApproveTargets = { entities: string[]; nodes: ApproveNode[]; diagrams: string[]; dataflows: ApproveDataflow[] };

/** The request cannot be applied; nothing was written. */
export class ApproveError extends Error {}

function storeKindOf(value: unknown): FlowStoreRef['kind'] | undefined {
  return FLOW_STORE_KINDS.find(kind => kind === value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string');
}

function readNodes(value: unknown): ApproveNode[] | null {
  if (!Array.isArray(value)) return null;
  const nodes: ApproveNode[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry['diagramPath'] !== 'string' || typeof entry['node'] !== 'string') return null;
    const storeKind = storeKindOf(entry['storeKind']);
    if (entry['storeKind'] !== undefined && storeKind === undefined) return null;
    nodes.push({ diagramPath: entry['diagramPath'], node: entry['node'], ...(storeKind === undefined ? {} : { storeKind }) });
  }
  return nodes;
}

function readDataflows(value: unknown): ApproveDataflow[] | null {
  if (!Array.isArray(value)) return null;
  const dataflows: ApproveDataflow[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry['diagramPath'] !== 'string' || typeof entry['dataflow'] !== 'string') return null;
    const dataflow = normalizeDataflowName(entry['dataflow']);
    if (dataflow === null) return null;
    dataflows.push({ diagramPath: entry['diagramPath'], dataflow });
  }
  return dataflows;
}

/** A request body as targets; 'all' when it names none of entities, nodes, diagrams, dataflows; null when malformed. */
export function parseApproveTargets(body: unknown): ApproveTargets | 'all' | null {
  if (!isRecord(body)) return null;
  const { entities, nodes, diagrams, dataflows } = body;
  if (entities === undefined && nodes === undefined && diagrams === undefined && dataflows === undefined) return 'all';
  const readEntities = entities === undefined ? [] : isStringList(entities) ? entities : null;
  const readDiagrams = diagrams === undefined ? [] : isStringList(diagrams) ? diagrams : null;
  const readNodeList = nodes === undefined ? [] : readNodes(nodes);
  const readDataflowList = dataflows === undefined ? [] : readDataflows(dataflows);
  if (readEntities === null || readDiagrams === null || readNodeList === null || readDataflowList === null) return null;
  return { entities: readEntities, nodes: readNodeList, diagrams: readDiagrams, dataflows: readDataflowList };
}

function diagramAt(diagrams: FlowDiagram[], path: string): FlowDiagram | undefined {
  const [head, ...rest] = path.split('/');
  const found = diagrams.find(d => d.id === head);
  if (found === undefined || rest.length === 0) return found;
  return diagramAt(found.subDfds, rest.join('/'));
}

/** Replaces the entries matching with the current ones, keeping the position of the first match. */
function swap<T>(was: T[], now: T[], matches: (value: T) => boolean): T[] {
  const first = was.findIndex(matches);
  const rest = was.filter(value => !matches(value));
  rest.splice(first === -1 ? rest.length : first, 0, ...now.filter(matches));
  return rest;
}

function patchNode(was: FlowDiagram, now: FlowDiagram, target: ApproveNode): void {
  was.processes = swap(was.processes, now.processes, p => p.id === target.node);
  was.externals = swap(was.externals, now.externals, e => e.id === target.node);
  was.storeRefs = swap(was.storeRefs, now.storeRefs, s => s.name === target.node && (target.storeKind === undefined || s.kind === target.storeKind));
}

/** The sibling list under the diagram's parent; missing derived (synthetic) parents are copied from the current tree, holding only the one child. */
function siblingsFor(flows: FlowDiagram[], currentFlows: FlowDiagram[], parentSegments: string[]): FlowDiagram[] {
  let siblings = flows;
  for (const [index, segment] of parentSegments.entries()) {
    let parent = siblings.find(d => d.id === segment);
    if (parent === undefined) {
      const path = parentSegments.slice(0, index + 1).join('/');
      const source = diagramAt(currentFlows, path);
      if (source === undefined || !SYNTHETIC_DIAGRAM_IDS.has(segment)) {
        throw new ApproveError('The parent of diagram "' + displayDiagramPath(parentSegments.join('/')) + '/..." is not in the baseline; approve it first');
      }
      parent = { ...source, subDfds: [] };
      siblings.push(parent);
    }
    siblings = parent.subDfds;
  }
  return siblings;
}

/** Adds only the diagram itself (its child diagrams are their own targets); removing one takes its baseline subtree with it. */
function patchDiagram(flows: FlowDiagram[], currentFlows: FlowDiagram[], path: string): void {
  const segments = path.split('/');
  const id = segments.pop();
  const now = diagramAt(currentFlows, path);
  if (now === undefined) {
    const siblings = segments.length === 0 ? flows : diagramAt(flows, segments.join('/'))?.subDfds;
    const index = siblings?.findIndex(d => d.id === id) ?? -1;
    if (index !== -1) siblings?.splice(index, 1);
    return;
  }
  const siblings = siblingsFor(flows, currentFlows, segments);
  if (!siblings.some(d => d.id === id)) siblings.push({ ...now, subDfds: [] });
}

function swapNode(nodes: ModelNode[], id: string, now: ModelNode | undefined): ModelNode[] {
  const first = nodes.findIndex(n => n.id === id);
  const rest = nodes.filter(n => n.id !== id);
  if (now !== undefined) rest.splice(first === -1 ? rest.length : first, 0, now);
  return rest;
}

function hasNode(diagram: FlowDiagram | undefined, node: string): boolean {
  return diagram !== undefined && (diagram.processes.some(p => p.id === node) || diagram.externals.some(e => e.id === node) || diagram.storeRefs.some(s => s.name === node));
}

function hasDataflow(diagram: FlowDiagram | undefined, dataflow: string): boolean {
  return diagram !== undefined && diagram.edges.some(edge => dataflowName(edge) === dataflow);
}

function assertKnown(baseline: ModelSnapshot, current: ModelSnapshot, targets: ApproveTargets): void {
  for (const entity of targets.entities) {
    if (![...baseline.model.nodes, ...current.model.nodes].some(n => n.id === entity)) throw new ApproveError('Unknown entity "' + entity + '"');
  }
  for (const { diagramPath, node } of targets.nodes) {
    if (!hasNode(diagramAt(baseline.flows, diagramPath), node) && !hasNode(diagramAt(current.flows, diagramPath), node)) {
      throw new ApproveError('Unknown flow node "' + displayDiagramPath(diagramPath) + '/' + node + '"');
    }
  }
  for (const path of targets.diagrams) {
    if (diagramAt(baseline.flows, path) === undefined && diagramAt(current.flows, path) === undefined) throw new ApproveError('Unknown diagram "' + displayDiagramPath(path) + '"');
  }
  for (const { diagramPath, dataflow } of targets.dataflows) {
    if (!hasDataflow(diagramAt(baseline.flows, diagramPath), dataflow) && !hasDataflow(diagramAt(current.flows, diagramPath), dataflow)) {
      throw new ApproveError('Unknown data flow "' + displayDiagramPath(diagramPath) + '/' + dataflow + '"');
    }
  }
}

function removedDescendants(was: FlowDiagram, path: string, current: ModelSnapshot): string[] {
  return was.subDfds.flatMap(child => {
    const childPath = path + '/' + child.id;
    return diagramAt(current.flows, childPath) === undefined ? [childPath, ...removedDescendants(child, childPath, current)] : [];
  });
}

/** The diagram paths with the removed sub-DFDs of each removed diagram added: they cannot stay in the baseline without their parent. */
export function withRemovedDescendants(baseline: ModelSnapshot, current: ModelSnapshot, paths: string[]): string[] {
  const all = new Set(paths);
  for (const path of paths) {
    const was = diagramAt(baseline.flows, path);
    if (was !== undefined && diagramAt(current.flows, path) === undefined) {
      for (const child of removedDescendants(was, path, current)) all.add(child);
    }
  }
  return [...all];
}

/** A copy of the baseline with the targets approved. Throws ApproveError unless exactly the items on the targets leave the diff; relationship items touching a held entity stay. */
export function patchBaseline(
  baseline: ModelSnapshot,
  current: ModelSnapshot,
  targets: ApproveTargets,
  held: ReadonlySet<string> = new Set(),
): ModelSnapshot {
  assertKnown(baseline, current, targets);
  let nodes = baseline.model.nodes;
  let edges = baseline.model.edges;
  let subtypeClusters = baseline.model.subtypeClusters;
  for (const entity of targets.entities) {
    nodes = swapNode(nodes, entity, current.model.nodes.find(n => n.id === entity));
    const approvable = (edge: ModelEdge) => (edge.source === entity || edge.target === entity) && !held.has(edge.source) && !held.has(edge.target);
    edges = [...edges.filter(edge => !approvable(edge)), ...current.model.edges.filter(approvable)];
    subtypeClusters = [
      ...subtypeClusters.filter(c => c.basetype !== entity),
      ...current.model.subtypeClusters.filter(c => c.basetype === entity),
    ];
  }

  const flows = structuredClone(baseline.flows);
  for (const target of targets.nodes) {
    const was = diagramAt(flows, target.diagramPath);
    const now = diagramAt(current.flows, target.diagramPath);
    if (was === undefined || now === undefined) {
      throw new ApproveError('Diagram "' + displayDiagramPath(target.diagramPath) + '" is not in both the baseline and the current model');
    }
    patchNode(was, now, target);
  }
  for (const target of targets.dataflows) {
    const was = diagramAt(flows, target.diagramPath);
    const now = diagramAt(current.flows, target.diagramPath);
    if (was === undefined || now === undefined) {
      throw new ApproveError('Diagram "' + displayDiagramPath(target.diagramPath) + '" is not in both the baseline and the current model');
    }
    was.edges = swap(was.edges, now.edges, edge => dataflowName(edge) === target.dataflow);
  }
  const byDepth = [...targets.diagrams].sort((a, b) => a.split('/').length - b.split('/').length);
  for (const path of byDepth) patchDiagram(flows, current.flows, path);

  const patched: ModelSnapshot = { version: 1, model: { ...baseline.model, nodes, edges, subtypeClusters }, flows };
  const onTarget = (item: ChangeItem): boolean => {
    if (item.scope === 'dataflow') {
      return targets.dataflows.some(t => t.diagramPath === item.diagramPath && t.dataflow === item.dataflow);
    }
    if (item.scope === 'flow') {
      if (item.node === undefined) return targets.diagrams.includes(item.diagramPath);
      return targets.nodes.some(t => t.diagramPath === item.diagramPath && t.node === item.node && (t.storeKind === undefined || t.storeKind === item.storeKind));
    }
    if (item.scope === 'relationship' && (held.has(item.source) || held.has(item.target))) return false;
    return targets.entities.some(entity => touchesEntity(item, entity));
  };
  const expected = diffSnapshots(baseline, current).filter(item => !onTarget(item)).map(itemKey).sort();
  const actual = diffSnapshots(patched, current).map(itemKey).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new ApproveError('Approving would change items outside the targets (child diagrams are approved with their own targets); nothing was written');
  }
  return patched;
}
