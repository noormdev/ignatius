import type { Feedback, FeedbackTarget, ReviewedItem } from '../../model/change-review';

/** The body `POST /api/approve` takes for a partial approval. */
export type ApproveRequest = {
  entities: string[];
  nodes: { diagramPath: string; node: string; storeKind?: string }[];
  diagrams: string[];
  dataflows: { diagramPath: string; dataflow: string }[];
};

/** What a change popover can do for the items it lists. */
export type PopoverScope = {
  /** Where a comment lands. */
  feedback: FeedbackTarget;
  /** Where a rejection lands and is looked up: the entity for a column or its examples, else `feedback` (a process for its example rows). */
  rejectTarget: FeedbackTarget;
  /** Null where approval is not offered (a single column, an entity's examples). */
  approve: ApproveRequest | null;
  canReject: boolean;
};

/** The part of an entity a popover is scoped to; absent for the whole entity, node, or arrow. */
export type PopoverPart = { column: string } | { examples: true };

export function sameTarget(a: FeedbackTarget, b: FeedbackTarget): boolean {
  if ('entity' in a) return 'entity' in b && a.entity === b.entity && a.column === b.column && a.examples === b.examples;
  return 'diagram' in b && a.diagram === b.diagram && a.node === b.node && a.dataflow === b.dataflow;
}

/** The open rejection on `target`, if any. */
export function rejectionOn(feedback: Feedback[], target: FeedbackTarget): Feedback | undefined {
  return feedback.find(f => f.kind === 'reject' && sameTarget(f.target, target));
}

export function feedbackOn(feedback: Feedback[], target: FeedbackTarget): Feedback[] {
  return feedback.filter(f => sameTarget(f.target, target));
}

const noTargets = (): ApproveRequest => ({ entities: [], nodes: [], diagrams: [], dataflows: [] });

/** The scope of an entity's items, a column's or the examples' items (given `part`; a process's example rows comment on the process), a flow node's, or arrows' items. */
export function popoverScope(items: ReviewedItem[], part?: PopoverPart): PopoverScope | null {
  const first = items[0];
  if (!first) return null;
  if (part !== undefined) {
    if (first.scope === 'flow' && first.node !== undefined && 'examples' in part) {
      const process: FeedbackTarget = { diagram: first.diagramPath, node: first.node };
      return { feedback: process, rejectTarget: process, approve: null, canReject: false };
    }
    if (first.scope === 'relationship' || first.scope === 'flow' || first.scope === 'dataflow') return null;
    const feedback: FeedbackTarget = 'column' in part ? { entity: first.entity, column: part.column } : { entity: first.entity, examples: true };
    return { feedback, rejectTarget: { entity: first.entity }, approve: null, canReject: false };
  }
  if (first.scope === 'relationship') return null;
  if (first.scope !== 'flow' && first.scope !== 'dataflow') {
    const target = { entity: first.entity };
    return { feedback: target, rejectTarget: target, approve: { ...noTargets(), entities: [first.entity] }, canReject: true };
  }

  const approve = noTargets();
  let feedback: FeedbackTarget | undefined;
  for (const item of items) {
    if (item.scope === 'dataflow') {
      feedback ??= { diagram: item.diagramPath, dataflow: item.dataflow };
      if (!approve.dataflows.some(d => d.diagramPath === item.diagramPath && d.dataflow === item.dataflow)) {
        approve.dataflows.push({ diagramPath: item.diagramPath, dataflow: item.dataflow });
      }
      continue;
    }
    if (item.scope !== 'flow') continue;
    if (item.node === undefined) {
      approve.diagrams.push(item.diagramPath);
      continue;
    }
    feedback ??= { diagram: item.diagramPath, node: item.node };
    approve.nodes.push(item.storeKind === undefined
      ? { diagramPath: item.diagramPath, node: item.node }
      : { diagramPath: item.diagramPath, node: item.node, storeKind: item.storeKind });
  }
  feedback ??= { diagram: first.diagramPath };
  return { feedback, rejectTarget: feedback, approve, canReject: true };
}
