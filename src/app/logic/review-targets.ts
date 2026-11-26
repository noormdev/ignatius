import type { Feedback, FeedbackTarget, ReviewedItem } from '../../model/change-review';

/** The body `POST /api/approve` takes for a partial approval. */
export type ApproveRequest = {
  entities: string[];
  nodes: { diagramPath: string; node: string; storeKind?: string }[];
  diagrams: string[];
};

/** What a change popover can do for the items it lists. */
export type PopoverScope = {
  /** Where a comment lands. */
  feedback: FeedbackTarget;
  /** Where a rejection lands and is looked up: the entity for a column, else `feedback`. */
  rejectTarget: FeedbackTarget;
  /** Null where approval is not offered (a single column). */
  approve: ApproveRequest | null;
  canReject: boolean;
};

export function sameTarget(a: FeedbackTarget, b: FeedbackTarget): boolean {
  if ('entity' in a) return 'entity' in b && a.entity === b.entity && a.column === b.column;
  return 'diagram' in b && a.diagram === b.diagram && a.node === b.node;
}

/** The open rejection on `target`, if any. */
export function rejectionOn(feedback: Feedback[], target: FeedbackTarget): Feedback | undefined {
  return feedback.find(f => f.kind === 'reject' && sameTarget(f.target, target));
}

export function feedbackOn(feedback: Feedback[], target: FeedbackTarget): Feedback[] {
  return feedback.filter(f => sameTarget(f.target, target));
}

/** The scope of an entity's items, a column's items (given `column`), or a flow node's items. */
export function popoverScope(items: ReviewedItem[], column?: string): PopoverScope | null {
  const first = items[0];
  if (!first) return null;
  if (column !== undefined) {
    return first.scope === 'column'
      ? { feedback: { entity: first.entity, column }, rejectTarget: { entity: first.entity }, approve: null, canReject: false }
      : null;
  }
  if (first.scope === 'entity' || first.scope === 'column' || first.scope === 'doc') {
    const target = { entity: first.entity };
    return { feedback: target, rejectTarget: target, approve: { entities: [first.entity], nodes: [], diagrams: [] }, canReject: true };
  }
  if (first.scope === 'relationship') return null;

  const approve: ApproveRequest = { entities: [], nodes: [], diagrams: [] };
  let feedback: FeedbackTarget = { diagram: first.diagramPath };
  for (const item of items) {
    if (item.scope !== 'flow') continue;
    if (item.node === undefined) {
      approve.diagrams.push(item.diagramPath);
      continue;
    }
    if (approve.nodes.length === 0) feedback = { diagram: item.diagramPath, node: item.node };
    approve.nodes.push(item.storeKind === undefined
      ? { diagramPath: item.diagramPath, node: item.node }
      : { diagramPath: item.diagramPath, node: item.node, storeKind: item.storeKind });
  }
  return { feedback, rejectTarget: feedback, approve, canReject: true };
}
