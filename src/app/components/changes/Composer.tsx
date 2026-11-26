import { useState } from 'react';

/** A labelled textarea with a submit button named for the act and a Cancel. `onSubmit` resolves to the server's error text, or null once the write landed. */
export function Composer({ label, submitLabel, required, onSubmit, onCancel }: {
  label: string;
  submitLabel: string;
  required: boolean;
  onSubmit: (body: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [body, setBody] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocked = pending || (required && body.trim() === '');

  async function submit() {
    if (blocked) return;
    setPending(true);
    setError(null);
    const failure = await onSubmit(body.trim());
    if (failure !== null) {
      setError(failure);
      setPending(false);
    }
  }

  return (
    <div className="review-composer" data-ignatius="feedback-composer">
      <label className="review-composer-label">
        {label}
        <textarea
          value={body}
          rows={3}
          autoFocus
          disabled={pending}
          onChange={e => setBody(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
            e.preventDefault();
            void submit();
          }}
        />
      </label>
      {error && <p className="review-error" role="alert">{error}</p>}
      <div className="review-composer-actions">
        <button type="button" className="review-btn review-btn--primary" data-action="submit" title="⌘/Ctrl + Enter" disabled={blocked} onClick={submit}>
          {pending ? 'Sending…' : submitLabel}
        </button>
        <button type="button" className="review-btn" data-action="cancel" disabled={pending} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
