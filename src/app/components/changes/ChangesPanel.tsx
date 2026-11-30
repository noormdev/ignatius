import { useEffect, useState, type MouseEvent } from 'react';
import type { ChangeClaim, ChangeItem, ChangeReview, FeedbackTarget, ReviewedItem } from '../../../model/change-review';
import { approve, writeThenRefresh } from '../../logic/review-api';
import { popoverScope } from '../../logic/review-targets';
import { absoluteTime, relativeTime } from '../../logic/relative-time';
import { ChangeIcon } from './ChangeIcon';
import { FeedbackEntry } from './FeedbackControls';
import { columnName, entityName, plainReviewLabel, ReviewLabel, tableName, type ReviewLabelPart } from './ReviewLabel';
import { useReviewActions } from './review-actions';
import type { FlowDiagram } from '../../../flows/flow-parse';
import { SYNTHETIC_DIAGRAM_IDS } from '../../../flows/flow-derive-levels';

const SORT_KEY = 'ignatius.changes.sort';

type SortOrder = 'newest' | 'oldest';

function readSortOrder(): SortOrder {
  try {
    return localStorage.getItem(SORT_KEY) === 'oldest' ? 'oldest' : 'newest';
  } catch {
    return 'newest';
  }
}

function byStamp<T>(order: SortOrder, stampOf: (value: T) => string): (a: T, b: T) => number {
  const direction = order === 'newest' ? -1 : 1;
  return (a, b) => direction * (Date.parse(stampOf(a)) - Date.parse(stampOf(b)));
}

function openFromLabel(event: MouseEvent<HTMLElement>, open: () => void) {
  event.currentTarget.querySelector<HTMLButtonElement>('.review-label-action')?.focus({ preventScroll: true });
  open();
}

function targetLabel(target: FeedbackTarget, diagrams: FlowDiagram[] | null): ReviewLabelPart[] {
  if ('entity' in target) {
    if (target.examples) return [tableName(target.entity), ' examples'];
    return entityName(target.entity, target.column);
  }
  if (target.dataflow !== undefined) {
    const [from = '', to = ''] = target.dataflow.split(' -> ');
    return [dataflowSubject({ diagramPath: target.diagram, from, to }, diagrams)];
  }
  const names = flowNames({ diagramPath: target.diagram, node: target.node }, diagrams);
  return [names.node === undefined ? names.diagram : `${names.diagram} / ${names.node}`];
}

/** `Diagram / From → To` with display labels. */
function dataflowSubject(arrow: { diagramPath: string; from: string; to: string }, diagrams: FlowDiagram[] | null): string {
  const from = flowNames({ diagramPath: arrow.diagramPath, node: arrow.from }, diagrams);
  const to = flowNames({ diagramPath: arrow.diagramPath, node: arrow.to }, diagrams);
  return `${from.diagram} / ${from.node ?? arrow.from} → ${to.node ?? arrow.to}`;
}

/** A process example table's name with its counterpart's display label in place of the `kind:name` token. */
function blockLabel(block: string, diagramPath: string, diagrams: FlowDiagram[] | null): string {
  return block.split(' · ').map((part, i) => {
    const colon = part.indexOf(':');
    if (i !== 1 || colon < 0) return part;
    const name = part.slice(colon + 1);
    return flowNames({ diagramPath, node: name }, diagrams).node ?? name;
  }).join(' · ');
}

function nameList(names: string[]): ReviewLabelPart[] {
  const parts: ReviewLabelPart[] = [];
  for (const name of names) {
    if (parts.length > 0) parts.push(', ');
    parts.push(columnName(name));
  }
  return parts;
}

type FlowItem = Extract<ChangeItem, { scope: 'flow' }>;

/** Diagram titles and the node's display label, falling back to ids for what the current flows no longer hold.
 *  Without a `nodeKind` (feedback names none) the node is looked up among processes, externals, then stores. */
export function flowNames(
  item: { diagramPath: string; node?: string; nodeKind?: FlowItem['nodeKind']; storeKind?: FlowItem['storeKind'] },
  diagrams: FlowDiagram[] | null,
): { diagram: string; node?: string } {
  const titles: string[] = [];
  let level = diagrams ?? [];
  let found: FlowDiagram | undefined;
  for (const id of item.diagramPath.split('/')) {
    found = level.find(d => d.id === id);
    if (!SYNTHETIC_DIAGRAM_IDS.has(id)) titles.push(found?.title ?? id);
    level = found?.subDfds ?? [];
  }
  const diagram = titles.join(' / ');
  const node = item.node;
  if (node === undefined) return { diagram };
  const process = () => found?.processes.find(p => p.id === node)?.label;
  const external = () => found?.externals.find(e => e.id === node)?.label;
  const store = () => found?.storeRefs.find(s => s.name === node && (item.storeKind === undefined || s.kind === item.storeKind))?.displayName;
  const label = item.nodeKind === 'process' ? process()
    : item.nodeKind === 'external' ? external()
    : item.nodeKind === 'store' ? store()
    : process() ?? external() ?? store();
  return { diagram, node: label ?? node };
}

/** The label before the change kind, so a row can style the kind on its own. */
function labelSubject(item: ChangeItem, diagrams: FlowDiagram[] | null): ReviewLabelPart[] {
  switch (item.scope) {
    case 'entity':
      return [tableName(item.entity), ' — entity'];
    case 'column':
      return [...entityName(item.entity, item.column), ' — column'];
    case 'relationship':
      return [tableName(item.source), ' → ', tableName(item.target), ' (', ...nameList(Object.keys(item.on)), ') — relationship'];
    case 'doc':
      return [tableName(item.entity), ' — body'];
    case 'flow': {
      const names = flowNames(item, diagrams);
      if (names.node === undefined) return [`${names.diagram} — diagram`];
      if (item.example) return [`${names.diagram} / ${names.node} example ${blockLabel(item.example.block, item.diagramPath, diagrams)}, ${item.example.row} — row`];
      const node = item.storeKind === 'db' && item.node !== undefined ? tableName(item.node, names.node) : names.node;
      return [`${names.diagram} / `, node, ` — ${item.nodeKind ?? 'node'}`];
    }
    case 'dataflow':
      return [`${dataflowSubject(item, diagrams)} — data flow`];
    case 'example':
      return [tableName(item.entity), ` example ${item.row} — row`];
  }
}

function itemSuffix(item: ChangeItem): ReviewLabelPart[] {
  if (!('fields' in item) || !item.fields?.length) return [];
  return item.scope === 'example' ? [' (', ...nameList(item.fields), ')'] : [` (${item.fields.join(', ')})`];
}

export function itemLabel(item: ChangeItem, diagrams: FlowDiagram[] | null): string {
  return plainReviewLabel([...labelSubject(item, diagrams), ` ${item.kind}`, ...itemSuffix(item)]);
}

export function ReviewItemLabel({ item, diagrams }: { item: ChangeItem; diagrams: FlowDiagram[] | null }) {
  return <ReviewLabel parts={[...labelSubject(item, diagrams), ` ${item.kind}`, ...itemSuffix(item)]} />;
}

function claimLabel(claim: ChangeClaim): ReviewLabelPart[] {
  const target = 'entity' in claim
    ? entityName(claim.entity, claim.column)
    : [`${claim.diagram}${claim.node !== undefined ? ` / ${claim.node}` : claim.dataflow !== undefined ? ` / ${claim.dataflow}` : ''}`];
  return [...target, ` — named in ${claim.note}, unchanged`];
}

/** The change review as notes, unexplained items, unchanged claims, and note errors; renders nothing when empty. */
export function ChangesPanel({
  review,
  flowDiagrams,
  overlay,
  onOverlayChange,
  collapsed,
  onCollapse,
  onExpand,
  onNavigateEntity,
  onOpenDiagram,
  onRefresh,
}: {
  review: ChangeReview;
  flowDiagrams: FlowDiagram[] | null;
  overlay: boolean;
  onOverlayChange: (on: boolean) => void;
  collapsed: boolean;
  onCollapse: () => void;
  onExpand: () => void;
  onNavigateEntity: (entityId: string) => void;
  /** Takes a `diagramPath`, which `FlowsView.selectDiagramById` resolves. */
  onOpenDiagram: (diagramPath: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [order, setOrder] = useState<SortOrder>(readSortOrder);
  const { live } = useReviewActions();

  useEffect(() => {
    setApproving(false);
    setApproveError(null);
  }, [review]);

  const { items, claims, notes, noteErrors, feedback, feedbackErrors } = review;
  if (items.length + claims.length + notes.length + noteErrors.length + feedback.length + feedbackErrors.length === 0) return null;

  function chooseOrder(next: SortOrder) {
    setOrder(next);
    try {
      localStorage.setItem(SORT_KEY, next);
    } catch {
      // A blocked localStorage only loses the preference.
    }
  }

  async function approveAndRefresh(request?: Parameters<typeof approve>[0]) {
    setApproving(true);
    setApproveError(null);
    const result = await writeThenRefresh(approve(request), onRefresh);
    setApproving(false);
    if (!result.ok) setApproveError(result.error);
  }

  function openItem(item: ReviewedItem) {
    if (item.scope === 'flow' || item.scope === 'dataflow') onOpenDiagram(item.diagramPath);
    else onNavigateEntity(item.scope === 'relationship' ? item.source : item.entity);
  }

  /** `used` counts keys already given out in this list: two arrows of one kind on the same pair share a name. */
  function itemRow(item: ReviewedItem, used: Map<string, number>) {
    let key = itemLabel(item, null);
    if (item.scope === 'flow') key = [item.diagramPath, item.nodeKind, item.storeKind, item.node, item.example?.block, item.example?.row, item.kind].join('|');
    else if (item.scope === 'dataflow') key = [item.diagramPath, item.dataflow, item.kind, ...(item.fields ?? [])].join('|');
    else if (item.scope === 'relationship') key = `${key}|${JSON.stringify(item.on)}`;
    const repeat = used.get(key) ?? 0;
    used.set(key, repeat + 1);
    if (repeat > 0) key = `${key}#${repeat}`;
    const className = `changes-panel-item changes-panel-item--${item.kind}`;
    // A removed diagram has nowhere to open.
    const openable = !(item.scope === 'flow' && item.node === undefined && item.kind === 'removed');
    const label = itemLabel(item, flowDiagrams);
    const content = item.kind === 'removed'
      ? (
        <>
          <ChangeIcon kind="removed" spoken={false} />
          <ReviewLabel parts={labelSubject(item, flowDiagrams)} /> <span className="changes-panel-removed">removed</span>
        </>
      )
      : <ReviewItemLabel item={item} diagrams={flowDiagrams} />;
    const reason = item.reasons.map(r => r.text).join(' · ');
    const request = item.scope === 'relationship' ? undefined : popoverScope([item])?.approve ?? undefined;
    // An example row's button approves what owns the rows, so it names the entity or process.
    const ownerName = item.scope === 'flow' && item.example ? flowNames(item, flowDiagrams).node
      : item.scope === 'relationship' || item.scope === 'flow' || item.scope === 'dataflow' ? undefined : item.entity;
    const approveLabel = ownerName === undefined ? 'Approve' : `Approve ${ownerName}`;
    const approveTitle = ownerName === undefined ? undefined : `Approves every change on ${ownerName}`;
    const body = (
      <>
        <span className="changes-panel-item-label">
          {content}
          {item.rejected && <span className="changes-panel-chip changes-panel-chip--rejected" title="Rejected"><ChangeIcon kind="rejected" /></span>}
        </span>
        <span className="changes-panel-item-meta">
          {reason && <span className="changes-panel-reason" title={reason}>{reason}</span>}
          <time dateTime={item.seenAt} title={absoluteTime(item.seenAt)}>{relativeTime(item.seenAt)}</time>
        </span>
      </>
    );
    return (
      <li key={key} className="changes-panel-row" data-ignatius="changes-item">
        <div className={className} onClick={openable ? event => openFromLabel(event, () => openItem(item)) : undefined}>
          {openable && <button type="button" className="review-label-action" aria-label={label} />}
          {body}
        </div>
        {live && request && !item.rejected && (
          <button type="button" className="review-btn review-btn--small" data-action="approve-item" title={approveTitle} disabled={approving} onClick={() => approveAndRefresh(request)}>
            {approveLabel}
          </button>
        )}
      </li>
    );
  }

  function itemList(list: ReviewedItem[]) {
    const used = new Map<string, number>();
    return <ul className="changes-panel-items">{[...list].sort(byStamp(order, item => item.seenAt)).map(item => itemRow(item, used))}</ul>;
  }

  const toReview = items.length + claims.length + noteErrors.length + feedbackErrors.length;

  if (collapsed) {
    return (
      <aside className="side-panel side-panel--collapsed changes-panel">
        <button className="side-panel-badge changes-panel-badge" onClick={onExpand}>
          {toReview} to review
        </button>
      </aside>
    );
  }

  const unexplained = items.filter(item => item.status === 'unexplained');
  const sortedNotes = [...notes].sort(byStamp(order, note => note.writtenAt));
  const sortedFeedback = [...feedback].sort(byStamp(order, f => f.created));
  const anyRejected = items.some(item => item.rejected);

  return (
    <aside className="side-panel changes-panel">
      <header className="side-panel-header changes-panel-header">
        <h3>Changes ({toReview} to review)</h3>
        <button className="side-panel-collapse" onClick={onCollapse} aria-label="Collapse panel">
          −
        </button>
      </header>
      <div className="changes-panel-actions">
        <label className="changes-panel-overlay">
          <input type="checkbox" checked={overlay} onChange={e => onOverlayChange(e.target.checked)} />
          Highlight changes
        </label>
        {live && (
          <button className="changes-panel-approve" onClick={() => approveAndRefresh()} disabled={approving}>
            {approving ? 'Approving…' : anyRejected ? 'Approve all except rejected' : 'Approve'}
          </button>
        )}
      </div>
      <div className="changes-panel-sort" role="group" aria-label="Sort order">
        <button type="button" aria-pressed={order === 'newest'} data-sort="newest" onClick={() => chooseOrder('newest')}>Newest</button>
        <button type="button" aria-pressed={order === 'oldest'} data-sort="oldest" onClick={() => chooseOrder('oldest')}>Oldest</button>
      </div>
      {approveError && <p className="changes-panel-error" role="alert">{approveError}</p>}
      <div className="changes-panel-body">
        {notes.length > 0 && (
          <section className="changes-panel-section changes-panel-section--notes">
            {sortedNotes.map(note => (
              <article key={note.file} className="changes-panel-note">
                <h4>{note.title}</h4>
                <div className="doc-body md" dangerouslySetInnerHTML={{ __html: note.bodyHtml }} />
                {itemList(items.filter(item => item.notes.includes(note.file)))}
              </article>
            ))}
          </section>
        )}
        {unexplained.length > 0 && (
          <section className="changes-panel-section changes-panel-section--unexplained">
            <h4>Unexplained ({unexplained.length})</h4>
            {itemList(unexplained)}
          </section>
        )}
        {feedback.length > 0 && (
          <section className="changes-panel-section changes-panel-section--feedback" data-ignatius="feedback-section">
            <h4>Feedback ({feedback.length})</h4>
            <ul className="feedback-list">
              {sortedFeedback.map(f => {
                const label = targetLabel(f.target, flowDiagrams);
                const open = () => ('entity' in f.target ? onNavigateEntity(f.target.entity) : onOpenDiagram(f.target.diagram));
                return (
                  <FeedbackEntry
                    key={f.id}
                    feedback={f}
                    target={
                      <span className="feedback-target" onClick={event => openFromLabel(event, open)}>
                        <button
                          type="button"
                          className="review-label-action"
                          aria-label={plainReviewLabel(label)}
                        />
                        <ReviewLabel parts={label} />
                      </span>
                    }
                  />
                );
              })}
            </ul>
          </section>
        )}
        {claims.length > 0 && (
          <section className="changes-panel-section changes-panel-section--claims">
            <h4>Named but unchanged ({claims.length})</h4>
            <ul className="changes-panel-items">
              {claims.map(claim => {
                const label = claimLabel(claim);
                return <li key={plainReviewLabel(label)} className="changes-panel-text"><ReviewLabel parts={label} /></li>;
              })}
            </ul>
          </section>
        )}
        {noteErrors.length + feedbackErrors.length > 0 && (
          <section className="changes-panel-section changes-panel-section--errors">
            <h4>File errors ({noteErrors.length + feedbackErrors.length})</h4>
            <ul className="changes-panel-items">
              {[...noteErrors, ...feedbackErrors].map(err => <li key={err.file} className="changes-panel-text">{err.file}: {err.error}</li>)}
            </ul>
          </section>
        )}
      </div>
    </aside>
  );
}
