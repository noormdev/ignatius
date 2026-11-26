import type { ReactNode } from 'react';
import { useState } from 'react';
import type { Feedback, FeedbackTarget } from '../../../model/change-review';
import { feedbackOn } from '../../logic/review-targets';
import { postFeedback, resolveFeedback, writeThenRefresh } from '../../logic/review-api';
import { absoluteTime, relativeTime } from '../../logic/relative-time';
import { Composer } from './Composer';
import { useFixedPopover } from './popover';
import { useReviewActions } from './review-actions';

/** One open piece of feedback; live viewers can resolve it. `target` adds a leading link to what it is about. */
export function FeedbackEntry({ feedback, target }: { feedback: Feedback; target?: ReactNode }) {
  const { live, notes, refresh } = useReviewActions();
  const [error, setError] = useState<string | null>(null);
  const addressedIn = feedback.addressedBy.map(file => notes.find(note => note.file === file)?.title ?? file);

  async function resolve() {
    setError(null);
    const result = await writeThenRefresh(resolveFeedback(feedback.id), refresh);
    if (!result.ok) setError(result.error);
  }

  return (
    <li className={`feedback-entry feedback-entry--${feedback.kind}`} data-ignatius="feedback-row" data-kind={feedback.kind}>
      <div className="feedback-entry-head">
        <span className={`feedback-chip feedback-chip--${feedback.kind}`}>{feedback.kind === 'reject' ? 'rejection' : 'comment'}</span>
        {target}
        <time dateTime={feedback.created} title={absoluteTime(feedback.created)}>{relativeTime(feedback.created)}</time>
      </div>
      {feedback.bodyHtml && <div className="feedback-entry-body md" dangerouslySetInnerHTML={{ __html: feedback.bodyHtml }} />}
      {addressedIn.length > 0 && <div className="feedback-entry-addressed">addressed in {addressedIn.join(', ')}</div>}
      {live && <button type="button" className="review-btn" data-action="resolve" onClick={resolve}>Resolve</button>}
      {error && <p className="review-error" role="alert">{error}</p>}
    </li>
  );
}

/** "1 rejection · 2 comments"; null when there is no feedback. */
function feedbackCountLabel(feedback: Feedback[]): string | null {
  const rejections = feedback.filter(f => f.kind === 'reject').length;
  const comments = feedback.length - rejections;
  const parts = [
    rejections > 0 ? `${rejections} ${rejections === 1 ? 'rejection' : 'rejections'}` : null,
    comments > 0 ? `${comments} ${comments === 1 ? 'comment' : 'comments'}` : null,
  ].filter(part => part !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** A Comment button with the count of open feedback on `target`; its popover lists that feedback and, live, takes a new comment.
 *  Renders nothing in a static export when there is no feedback to show. */
export function CommentButton({ target, className }: { target: FeedbackTarget; className?: string }) {
  const { live, feedback, refresh } = useReviewActions();
  const popover = useFixedPopover();
  const here = feedbackOn(feedback, target);
  if (!live && here.length === 0) return null;

  async function submit(body: string): Promise<string | null> {
    const result = await writeThenRefresh(postFeedback('comment', target, body), refresh);
    if (!result.ok) return result.error;
    popover.close();
    return null;
  }

  return (
    <span className={`change-badge-anchor ${className ?? ''}`} ref={popover.rootRef}>
      <button
        type="button"
        className={`review-btn review-btn--small comment-button${here.length > 0 ? ' comment-button--has' : ''}`}
        aria-expanded={popover.placement !== null}
        data-ignatius="comment-button"
        onClick={e => {
          e.stopPropagation();
          popover.toggle(e.currentTarget);
        }}
      >
        {feedbackCountLabel(here) ?? 'Comment'}
      </button>
      {popover.placement && (
        <div className="change-popover" style={popover.placement} role="dialog" aria-label="Feedback" data-ignatius="feedback-popover">
          {here.length > 0 && <ul className="feedback-list">{here.map(f => <FeedbackEntry key={f.id} feedback={f} />)}</ul>}
          {live && <Composer label="Comment" submitLabel="Post comment" required onSubmit={submit} onCancel={popover.close} />}
        </div>
      )}
    </span>
  );
}
