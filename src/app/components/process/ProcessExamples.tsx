import type { FlowDiagram, FlowProcess } from '../../../flows/flow-parse';
import { processExampleBlocks } from '../../../flows/process-example-blocks';
import { ExampleCell } from '../ui/ExampleCell';
import { CopySchemaName } from '../ui/CopySchemaName';
import { useSettings } from '../../hooks/useSettings';
import { changeRowClass, type ExplainedChanges } from '../../logic/change-marks';
import { RowTag } from '../entity/ExamplesAccordion';

/**
 * Renders the `examples: { in, out }` data from a FlowProcess as a series of
 * small tables — one per entry — after the process body in the dialog.
 * Mirrors ExamplesAccordion: columns = union of keys across that entry's rows;
 * blank cell (–) when a row lacks a key. Rows added or changed since the last
 * approval carry their own tag, and a table with one opens.
 * Returns null when the process has no examples (no empty section rendered).
 */
export function ProcessExamples({ examples, changes, diagrams = null }: { examples: FlowProcess['examples']; changes?: ExplainedChanges; diagrams?: FlowDiagram[] | null }) {
  const [{ alwaysOpenExamples }] = useSettings();
  const blocks = processExampleBlocks(examples);
  if (blocks.length === 0) return null;

  return (
    <div className="flow-process-examples">
      {blocks.map(({ direction, entry, key }) => {
        const counterpart = direction === 'in' ? entry.from : entry.to;
        const table = counterpart?.startsWith('db:') ? counterpart.slice('db:'.length) : undefined;
        // Columns = union of keys across all rows, in insertion order
        const colSet = new Set<string>();
        for (const row of entry.rows) {
          for (const k of Object.keys(row)) colSet.add(k);
        }
        const cols = Array.from(colSet);

        if (cols.length === 0 && entry.rows.length === 0) return null;

        const rowItems = changes?.items.filter(item => item.scope === 'flow' && item.example?.block === key) ?? [];
        const itemAt = (index: number) => rowItems.find(item => item.scope === 'flow' && item.example?.index === index);
        const changed = rowItems.length > 0;

        return (
          // The setting and the change are in the key so a <details> the user toggled remounts and takes the new `open`.
          <details key={`${key}-${alwaysOpenExamples}-${changed}`} className="modal-examples doc-section" open={alwaysOpenExamples || changed || entry.rows.length <= 3 || undefined}>
            <summary>
              {key} ({entry.rows.length} row{entry.rows.length === 1 ? '' : 's'})
              {table && <CopySchemaName name={table} kind="table" />}
            </summary>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>{cols.map(c => <th key={c}>{table ? <span className="schema-name">{c}<CopySchemaName name={c} kind="column" /></span> : c}</th>)}</tr>
                </thead>
                <tbody>
                  {entry.rows.map((row, ri) => {
                    const item = itemAt(ri);
                    return (
                      <tr key={ri} className={item ? changeRowClass({ change: item.kind, unexplained: item.status === 'unexplained' }) : undefined}>
                        {cols.map((c, ci) => (
                          <td key={c}>
                            <ExampleCell value={row[c]} label={c} emptyClassName="example-empty" />
                            {ci === 0 && changes && <RowTag item={item} changes={changes} diagrams={diagrams} />}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </details>
        );
      })}
    </div>
  );
}
