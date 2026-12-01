import type { ModelNode } from '../../../model/parse';
import type { ReviewedItem } from '../../../model/change-review';
import type { FlowDiagram } from '../../../flows/flow-parse';
import { ExampleCell } from '../ui/ExampleCell';
import { CopySchemaName } from '../ui/CopySchemaName';
import { useSettings } from '../../hooks/useSettings';
import { changeRowClass, exampleChanges, type EntityChanges, type ExplainedChanges } from '../../logic/change-marks';
import { ChangeBadge } from '../changes/ChangeBadge';
import { CommentButton } from '../changes/FeedbackControls';

/** The change tag and comment button over the table; rows added or changed since the last approval carry their own tag. */
function ExamplesReview({ entity, changes }: { entity: string; changes: ExplainedChanges | undefined }) {
  return (
    <span
      className="examples-review"
      data-ignatius="examples-review"
      // These controls and their popovers sit in the <summary>, which toggles on a click on popover text and on a Space
      // key-up from the comment box; the space is already typed by then, so cancelling the key-up only stops the toggle.
      onClick={e => {
        const heading = e.currentTarget.closest('summary');
        if (e.target instanceof Element && e.target.closest('a, button, input, textarea, select, summary') === heading) e.preventDefault();
      }}
      onKeyUp={e => {
        if (e.key === ' ' && e.target instanceof Element && e.target.closest('input, textarea')) e.preventDefault();
      }}
    >
      {changes && <ChangeBadge mark={changes.mark} changes={changes} part={{ examples: true }} variant="tag" />}
      <CommentButton target={{ entity, examples: true }} />
    </span>
  );
}

/** A row's own change tag; removed rows are listed in the examples tag's popover and the Changes panel.
 *  `diagrams` names a process's rows by diagram title and node label. */
export function RowTag({ item, changes, diagrams = null }: { item: ReviewedItem | undefined; changes: ExplainedChanges | undefined; diagrams?: FlowDiagram[] | null }) {
  if (!item || !changes || item.kind === 'removed') return null;
  const mark = { change: item.kind, unexplained: item.status === 'unexplained' };
  const files = new Set(item.notes);
  return (
    <ChangeBadge
      mark={mark}
      changes={{ mark, items: [item], notes: changes.notes.filter(note => files.has(note.file)) }}
      part={{ examples: true }}
      diagrams={diagrams}
      variant="tag"
    />
  );
}

export function ExamplesAccordion({ node, variant = 'modal', changes }: { node: ModelNode; variant?: 'modal' | 'dict'; changes?: EntityChanges }) {
  const [{ alwaysOpenExamples }] = useSettings();
  const examples = node.examples;
  if (!examples || examples.length === 0) return null;

  const rowChanges = exampleChanges(changes);
  const itemAt = (index: number) => rowChanges?.items.find(item => item.scope === 'example' && item.index === index);
  const rowClass = (index: number) => {
    const item = itemAt(index);
    return item ? changeRowClass({ change: item.kind, unexplained: item.status === 'unexplained' }) : undefined;
  };

  const pkSet: Record<string, true> = {};
  for (const k of node.pk) pkSet[k] = true;
  const declaredCols = Object.keys(node.columns).filter(k => !pkSet[k]);
  const headers = [...node.pk, ...declaredCols];
  // Changed rows open the table so their tags are seen.
  const isOpen = alwaysOpenExamples || examples.length <= 3 || rowChanges !== undefined;
  const openKey = `${alwaysOpenExamples}-${rowChanges !== undefined}`;

  const cell = (row: Record<string, unknown>, h: string, emptyClassName: string) => (
    <ExampleCell
      value={row[h]}
      columnType={node.columns[h]?.type}
      label={`${node.id} · ${h}`}
      emptyClassName={emptyClassName}
    />
  );
  const firstCell = (row: Record<string, unknown>, index: number, h: string, emptyClassName: string) => (
    <>
      {cell(row, h, emptyClassName)}
      {h === headers[0] && <RowTag item={itemAt(index)} changes={rowChanges} />}
    </>
  );

  if (variant === 'dict') {
    return (
      // React re-applies `open` only when the prop changes, so the key remounts a <details> the user toggled.
      <details key={openKey} className="dict-examples" open={isOpen || undefined}>
        <summary>
          Examples ({examples.length} row{examples.length === 1 ? '' : 's'})
          <ExamplesReview entity={node.id} changes={rowChanges} />
        </summary>
        <div className="dict-examples-table-wrap">
          <table className="dict-examples-table">
            <thead>
              <tr>{headers.map(h => <th key={h}><span className="schema-name"><code>{h}</code><CopySchemaName name={h} kind="column" /></span></th>)}</tr>
            </thead>
            <tbody>
              {examples.map((row, i) => (
                <tr key={i} className={rowClass(i)}>
                  {headers.map(h => (
                    <td key={h}>{firstCell(row, i, h, 'dict-example-empty')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    );
  }

  return (
    <details key={openKey} className="modal-examples doc-section" open={isOpen || undefined}>
      <summary>
        Examples ({examples.length})
        <ExamplesReview entity={node.id} changes={rowChanges} />
      </summary>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {headers.map(h => <th key={h}><span className="schema-name">{h}<CopySchemaName name={h} kind="column" /></span></th>)}
            </tr>
          </thead>
          <tbody>
            {examples.map((row, i) => (
              <tr key={i} className={rowClass(i)}>
                {headers.map(h => (
                  <td key={h}>{firstCell(row, i, h, 'example-empty')}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
