export type ChangeIconKind = 'added' | 'changed' | 'removed' | 'rejected' | 'unexplained';

const WORDS: Record<ChangeIconKind, string> = {
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
  rejected: 'Rejected',
  unexplained: 'No note covers this',
};

/** Squares say what happened to an item (plus, dot, minus); circles say where its review stands (slash, question mark).
 *  Color comes from `change-icon--<kind>`; the word is for screen readers unless the caller labels it (`spoken={false}`). */
export function ChangeIcon({ kind, spoken = true }: { kind: ChangeIconKind; spoken?: boolean }) {
  const square = kind === 'added' || kind === 'changed' || kind === 'removed';
  return (
    <span className={`change-icon change-icon--${kind}`} data-change-icon={kind}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {square ? <rect x="3.5" y="3.5" width="17" height="17" rx="3" /> : <circle cx="12" cy="12" r="9" />}
        {kind === 'added' && <path d="M12 8v8M8 12h8" />}
        {kind === 'changed' && <circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none" />}
        {kind === 'removed' && <path d="M8 12h8" />}
        {kind === 'rejected' && <path d="M5.6 5.6l12.8 12.8" />}
        {kind === 'unexplained' && (
          <>
            <path d="M9.6 9.3a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.4" />
            <circle cx="12" cy="16.9" r="1" fill="currentColor" stroke="none" />
          </>
        )}
      </svg>
      {spoken && <span className="sr-only">{WORDS[kind]}</span>}
    </span>
  );
}

/** The words a change mark's icons stand for, for a tooltip. */
export function changeWords(change: 'added' | 'changed' | 'removed', unexplained: boolean): string {
  return unexplained ? `${WORDS[change]}; ${WORDS.unexplained.toLowerCase()}` : WORDS[change];
}
