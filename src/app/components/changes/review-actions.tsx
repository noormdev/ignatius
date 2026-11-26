import { useSyncExternalStore } from 'react';
import type { ChangeNote, Feedback } from '../../../model/change-review';

/** What the change-review surfaces share: the open feedback, the notes that answer it, and the refresh after a write. */
export type ReviewActions = {
  /** False in a static export, which shows feedback but offers no write buttons. */
  live: boolean;
  feedback: Feedback[];
  notes: ChangeNote[];
  refresh: () => Promise<void>;
};

// A module store, not a React context: the flow dialogs render in their own React root, where no provider reaches.
let current: ReviewActions = { live: false, feedback: [], notes: [], refresh: async () => {} };
const listeners = new Set<() => void>();

export function publishReviewActions(next: ReviewActions): void {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useReviewActions(): ReviewActions {
  return useSyncExternalStore(subscribe, () => current);
}
