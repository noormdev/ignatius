import { useState } from 'react';
import type { ChangeMark, ChangeSeverity, ExplainedChanges } from '../../logic/change-marks';
import type { FlowDiagram } from '../../../flows/flow-parse';
import type { FeedbackTarget, ReviewedItem } from '../../../model/change-review';
import { approve, postFeedback, resolveFeedback, writeThenRefresh, type WriteResult } from '../../logic/review-api';
import { popoverScope, rejectionOn, type PopoverPart, type PopoverScope } from '../../logic/review-targets';
import { absoluteTime, relativeTime } from '../../logic/relative-time';
import { flowNames, itemLabel } from './ChangesPanel';
import { Composer } from './Composer';
import { CommentIcon } from './FeedbackControls';
import { ChangeIcon, changeWords } from './ChangeIcon';
import { useFixedPopover, type Placement } from './popover';
import { useReviewActions } from './review-actions';

type Compose = 'comment' | 'reject';

/** An entity's or flow node's change mark. Given `changes`, the badge is a button that opens a popover listing what
 *  changed, why, and, in a live viewer, buttons to approve, reject, or comment; `diagrams` names flow items by title.
 *  With `part`, the popover is scoped to that column's or the examples' items; `variant="tag"` is the small tag on a row. */
export function ChangeBadge({ mark, changes, rejected: heldBack = false, diagrams = null, part, variant = 'badge' }: {
  mark: ChangeMark | undefined;
  changes?: ExplainedChanges;
  /** For a badge without `changes` (no popover): whether a rejection holds them. */
  rejected?: boolean;
  diagrams?: FlowDiagram[] | null;
  part?: PopoverPart;
  variant?: 'badge' | 'tag';
}) {
  const [compose, setCompose] = useState<Compose | null>(null);
  const popover = useFixedPopover(() => {
    if (compose === null) return false;
    setCompose(null);
    return true;
  });
  const open = popover.placement !== null;

  if (!mark) return null;
  const tag = variant === 'tag';
  const className = tag
    ? 'change-tag change-tag--button'
    : `change-badge change-badge--${mark.change}${mark.unexplained ? ' change-badge--unexplained' : ''}`;
  // A rejection on the entity or process holds every change under it, so each of their tags shows it.
  const rejected = changes ? changes.items.some(item => item.rejected) : heldBack;
  const words = `${changeWords(mark.change, mark.unexplained)}${rejected ? '; rejected' : ''}`;
  const icons = (
    <>
      <ChangeIcon kind={mark.change} />
      {mark.unexplained && <ChangeIcon kind="unexplained" />}
      {rejected && <ChangeIcon kind="rejected" />}
    </>
  );
  // On the badge's outermost element, so a name whose toolbar holds it can show its dots at rest.
  const status = { 'data-change': mark.change, 'data-unexplained': mark.unexplained || undefined, 'data-rejected': rejected || undefined };
  if (!changes || changes.items.length === 0) {
    return <span className={className} title={words} {...status}>{icons}</span>;
  }

  return (
    <span className="change-badge-anchor" ref={popover.rootRef} {...status}>
      <button
        type="button"
        className={tag ? className : `${className} change-badge--button`}
        aria-expanded={open}
        title={`${words}. Click for why.`}
        onClick={e => {
          e.stopPropagation();
          setCompose(null);
          popover.toggle(e.currentTarget);
        }}
      >
        {icons}<span className="change-caret" aria-hidden="true">▾</span>
      </button>
      {popover.placement && (
        <ChangePopover
          changes={changes}
          placement={popover.placement}
          diagrams={diagrams}
          part={part}
          compose={compose}
          setCompose={setCompose}
          close={popover.close}
        />
      )}
    </span>
  );
}

function targetName(target: FeedbackTarget, diagrams: FlowDiagram[] | null): string {
  if ('entity' in target) return target.entity;
  return flowNames({ diagramPath: target.diagram, node: target.node }, diagrams).node ?? target.diagram;
}

function reasonLine(item: ReviewedItem, changes: ExplainedChanges) {
  if (item.reasons.length === 0) {
    return item.status === 'unexplained' ? <span className="change-popover-unexplained">no note covers this</span> : null;
  }
  const titleOf = (file: string) => changes.notes.find(note => note.file === file)?.title ?? file;
  return item.reasons.map(reason => (
    <p key={reason.note} className="change-popover-reason">
      {reason.text}
      {item.reasons.length > 1 && <span className="change-popover-reason-note"> — {titleOf(reason.note)}</span>}
    </p>
  ));
}

function ChangePopover({ changes, placement, diagrams, part, compose, setCompose, close }: {
  changes: ExplainedChanges;
  placement: Placement;
  diagrams: FlowDiagram[] | null;
  part?: PopoverPart;
  compose: Compose | null;
  setCompose: (next: Compose | null) => void;
  close: () => void;
}) {
  const { live, feedback, refresh } = useReviewActions();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scope: PopoverScope | null = popoverScope(changes.items, part);
  const approveRequest = scope?.approve ?? undefined;
  const ownRejection = scope ? rejectionOn(feedback, scope.rejectTarget) : undefined;
  // An arrow is held back with a rejected end node; that node's rejection is the one to show and withdraw.
  const heldBy = ownRejection ? undefined : changes.items.flatMap(item => (item.scope === 'dataflow' && item.rejected
    ? [item.from, item.to].flatMap(node => {
      const found = rejectionOn(feedback, { diagram: item.diagramPath, node });
      return found ? [{ node: flowNames({ diagramPath: item.diagramPath, node }, diagrams).node ?? node, rejection: found }] : [];
    })
    : []))[0];
  const rejection = ownRejection ?? heldBy?.rejection;
  // A column, examples, or example-row popover shows the rejection of the entity or process it belongs to.
  const parent = part !== undefined && scope ? targetName(scope.rejectTarget, diagrams) : undefined;
  const rejected = changes.items.some(item => item.rejected);
  const anyReason = changes.items.some(item => item.reasons.length > 0);

  async function write(action: () => Promise<WriteResult>, then: () => void) {
    setBusy(true);
    setError(null);
    const result = await writeThenRefresh(action(), refresh);
    setBusy(false);
    if (result.ok) then();
    else setError(result.error);
  }

  async function submit(kind: Compose, body: string): Promise<string | null> {
    if (!scope) return 'Nothing to attach this to.';
    const target = kind === 'reject' ? scope.rejectTarget : scope.feedback;
    const result = await writeThenRefresh(postFeedback(kind, target, body), refresh);
    if (!result.ok) return result.error;
    setCompose(null);
    return null;
  }

  return (
    <div className="change-popover" style={placement} role="dialog" aria-label="Why this changed" data-ignatius="change-popover">
      <h4>What changed</h4>
      <ul className="change-popover-items">
        {changes.items.map((item, i) => (
          <li key={i} className="change-popover-item" data-ignatius="change-popover-item">
            <div className="change-popover-item-head">
              <span>{itemLabel(item, diagrams)}</span>
              <time dateTime={item.seenAt} title={absoluteTime(item.seenAt)}>{relativeTime(item.seenAt)}</time>
            </div>
            {reasonLine(item, changes)}
          </li>
        ))}
      </ul>
      {rejected && (
        <div className="change-popover-rejected" data-ignatius="change-popover-rejected">
          <strong>{heldBy ? `Rejected with ${heldBy.node}` : parent ? `${parent} is rejected` : 'Rejected'}</strong>
          {rejection?.bodyHtml && <div className="md" dangerouslySetInnerHTML={{ __html: rejection.bodyHtml }} />}
        </div>
      )}
      {changes.notes.length === 0 ? (
        <p className="change-popover-empty">No change note covers these changes.</p>
      ) : (
        <details className="change-popover-fullnote" open={!anyReason}>
          <summary>Full note{changes.notes.length > 1 ? 's' : ''}</summary>
          {changes.notes.map(note => (
            <section key={note.file} className="change-popover-note">
              <div className="change-popover-note-title">
                {note.title} <code>{note.file}</code>
              </div>
              <div className="md" dangerouslySetInnerHTML={{ __html: note.bodyHtml }} />
            </section>
          ))}
        </details>
      )}
      {live && scope && (
        <div className="change-popover-actions">
          {approveRequest && !rejected && (
            <button type="button" className="review-btn review-btn--primary" data-action="approve" disabled={busy}
              onClick={() => write(() => approve(approveRequest), close)}>
              Approve
            </button>
          )}
          {rejected && rejection && (
            <button type="button" className="review-btn" data-action="withdraw" disabled={busy}
              onClick={() => write(() => resolveFeedback(rejection.id), () => {})}>
              Withdraw rejection
            </button>
          )}
          {scope.canReject && !rejected && (
            <button type="button" className="review-btn review-btn--danger" data-action="reject" disabled={busy} onClick={() => setCompose('reject')}>
              Reject
            </button>
          )}
          <button type="button" className="review-btn review-btn--icon" data-action="comment" aria-label="Comment" title="Comment" disabled={busy} onClick={() => setCompose('comment')}>
            <CommentIcon />
          </button>
        </div>
      )}
      {live && compose && (
        <Composer
          key={compose}
          label={compose === 'reject' ? 'Why reject? (optional)' : 'Comment'}
          submitLabel={compose === 'reject' ? 'Reject' : 'Post comment'}
          required={compose === 'comment'}
          onSubmit={body => submit(compose, body)}
          onCancel={() => setCompose(null)}
        />
      )}
      {error && <p className="review-error" role="alert">{error}</p>}
    </div>
  );
}

/** A static dot colored by the worst change inside a flow index or level menu row's diagram,
 *  or, given the row's own `mark`, a dot that pulses in its kind color. */
export function ChangeDot({ severity, mark = null }: { severity: ChangeSeverity | null; mark?: ChangeMark | null }) {
  if (mark) {
    const label = `${mark.change === 'added' ? 'Added' : 'Changed'}${mark.unexplained ? ', not covered by a change note' : ''}`;
    return (
      <span
        className="change-dot change-dot--pulse"
        data-ignatius="flow-change-dot"
        data-change={mark.change}
        data-unexplained={mark.unexplained ? 'true' : undefined}
        role="img"
        aria-label={label}
        title={label}
      />
    );
  }
  if (!severity) return null;
  const label = severity === 'unexplained' ? 'Contains changes no note covers' : 'Contains changes';
  return (
    <span
      className={`change-dot change-dot--${severity}`}
      data-ignatius="flow-change-dot"
      data-severity={severity}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}
