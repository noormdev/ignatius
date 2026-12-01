import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';

// A viewer served over plain HTTP has no Async Clipboard API.
function copyFromSelection(text: string, button: HTMLButtonElement) {
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
  button.after(field);
  const focused = document.activeElement;
  try {
    field.select();
    field.setSelectionRange(0, text.length);
    if (!document.execCommand('copy')) throw new Error('Copy is unavailable');
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

/** The hover toolbar beside a table or column name: a copy button, then any `children` actions such as its comment button. */
export function CopySchemaName({ name, kind, children }: { name: string; kind: 'table' | 'column'; children?: ReactNode }) {
  const [status, setStatus] = useState<'copied' | 'failed' | null>(null);

  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(null), 1600);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(name);
      else copyFromSelection(name, event.currentTarget);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }

  const label = `Copy ${kind} name: ${name}`;
  const feedback = status === 'copied' ? `Copied ${name}` : status === 'failed' ? `Could not copy ${name}` : '';
  return (
    <span className="schema-copy">
      <button type="button" aria-label={label} title={feedback || label} onPointerDown={event => event.stopPropagation()} onClick={copy}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {status === 'copied' ? <path d="m3.5 8 3 3 6-6" /> : status === 'failed' ? <path d="m5 5 6 6m0-6-6 6" /> : (
            <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" /></>
          )}
        </svg>
      </button>
      <span className="sr-only" role="status">{feedback}</span>
      {children}
    </span>
  );
}
