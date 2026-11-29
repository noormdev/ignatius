import type { ReactNode } from 'react';
import type { ColumnDef, ModelNode, ModelEdge } from '../../../model/parse';
import { changeRowClass, columnChanges, type EntityChanges } from '../../logic/change-marks';
import { ChangeBadge } from '../changes/ChangeBadge';
import { CommentButton } from '../changes/FeedbackControls';
import { CopySchemaName } from '../ui/CopySchemaName';

/** The row's change tag, a button opening that column's reasons, and its Comment affordance. */
function ColumnMarks({ entity, name, changes }: { entity: string; name: string; changes: EntityChanges | undefined }) {
  const mark = changes?.columns.get(name);
  return (
    <>
      {mark && mark.change !== 'removed' && (
        <ChangeBadge mark={mark} changes={columnChanges(changes, name)} part={{ column: name }} variant="tag" />
      )}
      <CommentButton className="col-comment" target={{ entity, column: name }} />
    </>
  );
}

function RemovedColumnRows({ changes, codeType, onLink }: { changes: EntityChanges | undefined; codeType: boolean; onLink: (id: string) => void }) {
  return changes?.removedColumns.map(([name, col]) => (
    <tr key={`removed-${name}`} className={changeRowClass(changes.columns.get(name))}>
      <td><span className="schema-name"><code>{name}</code><CopySchemaName name={name} kind="column" /></span></td>
      <td>{codeType ? <code>{col.type}</code> : col.type}</td>
      <td>—</td>
      <td>{col.nullable ? 'Yes' : 'No'}</td>
      <td>{col.default ?? ''}</td>
      <DescCell col={col} onLink={onLink} />
    </tr>
  ));
}

/** A column's description; its rendered `[[links]]` call `onLink` with their target id. */
function DescCell({ col, onLink }: { col: ColumnDef; onLink: (id: string) => void }) {
  if (!col.descHtml) return <td>{col.desc ?? ''}</td>;
  return (
    <td
      className="col-desc"
      onClick={e => {
        if (!(e.target instanceof Element)) return;
        const id = e.target.closest('a[data-entity]')?.getAttribute('data-entity');
        if (!id) return;
        e.preventDefault();
        onLink(id);
      }}
      dangerouslySetInnerHTML={{ __html: col.descHtml }}
    />
  );
}

/**
 * Unified columns table for the entity modal and the data dictionary card.
 *
 * variant="modal" (default) — wraps in .doc-section with "Attributes" heading +
 *   .table-scroll; uses a plain <table>; header says "Null"; FK cells show
 *   "FK → <target>" using .fk-link; no missingTargets handling.
 *
 * variant="dict" — wraps in .dict-table-wrap; uses .dict-attr-table; header says
 *   "Nullable"; type cell is <code>; FK cells show target link only (no "FK → "
 *   prefix) with ` · ` separators; supports missingTargets + onNavigateMissing.
 *
 * `changes` marks added and changed rows and appends removed columns as struck-through rows.
 */
export function ColumnsTable({
  node,
  edges,
  onNavigate,
  variant = 'modal',
  missingTargets,
  onNavigateMissing,
  changes,
  onDescLink,
}: {
  node: ModelNode;
  edges: ModelEdge[];
  onNavigate: (entityId: string) => void;
  variant?: 'modal' | 'dict';
  /** dict variant only — entities whose graph nodes are missing (broken-demo). */
  missingTargets?: Set<string>;
  /** dict variant only — called when clicking a missing FK target. */
  onNavigateMissing?: (id: string) => void;
  changes?: EntityChanges;
  /** Follows a `[[link]]` in a column description; defaults to `onNavigate`. */
  onDescLink?: (id: string) => void;
}) {
  const fkTargets: Record<string, string> = {};
  for (const edge of edges) {
    if (edge.source === node.id) {
      for (const childCol of Object.keys(edge.on)) {
        fkTargets[childCol] = edge.target;
      }
    }
  }

  const cols = Object.entries(node.columns);
  const removedCols = changes?.removedColumns ?? [];
  if (cols.length + removedCols.length === 0) return null;
  const markOf = (name: string) => changes?.columns.get(name);

  if (variant === 'dict') {
    const pkSet: Record<string, true> = {};
    for (const k of node.pk) pkSet[k] = true;

    const akSet: Record<string, true> = {};
    for (const ak of node.alternateKeys ?? []) {
      if (!Array.isArray(ak?.columns)) continue;
      for (const col of ak.columns) akSet[col] = true;
    }

    return (
      <div className="dict-table-wrap">
        <table className="dict-attr-table">
          <thead>
            <tr>
              <th>Attribute</th>
              <th>Type</th>
              <th>Key</th>
              <th>Nullable</th>
              <th>Default</th>
              <th>Description</th>
            </tr>
          </thead>
          <tbody>
            {cols.map(([name, col]) => {
              const isPk = pkSet[name];
              const isFk = fkTargets[name];
              const isAk = akSet[name];
              const parts: ReactNode[] = [];
              if (isPk) parts.push('PK');
              if (isFk) {
                const target = fkTargets[name] ?? '';
                parts.push(
                  <span key="fk" className="schema-name">
                    {missingTargets?.has(target)
                      ? <a className="dict-link-missing" href={`#missing-${target}`} onClick={e => { e.preventDefault(); onNavigateMissing?.(target); }}>{target}</a>
                      : <a href={`#entity-${target}`} onClick={e => { e.preventDefault(); onNavigate(target); }}>{target}</a>}
                    <CopySchemaName name={target} kind="table" />
                  </span>
                );
              }
              if (isAk) parts.push('AK');
              return (
                <tr key={name} className={changeRowClass(markOf(name))}>
                  <td><span className="schema-name"><code>{name}</code><CopySchemaName name={name} kind="column" /></span><ColumnMarks entity={node.id} name={name} changes={changes} /></td>
                  <td><code>{col.type}</code></td>
                  <td>
                    {parts.length === 0 ? '—' : parts.map((p, i) => (
                      <span key={i}>{i > 0 ? ' · ' : ''}{p}</span>
                    ))}
                  </td>
                  <td>{col.nullable ? 'Yes' : 'No'}</td>
                  <td>{col.default != null ? String(col.default) : ''}</td>
                  <DescCell col={col} onLink={onDescLink ?? onNavigate} />
                </tr>
              );
            })}
            <RemovedColumnRows changes={changes} codeType onLink={onDescLink ?? onNavigate} />
          </tbody>
        </table>
      </div>
    );
  }

  // variant === 'modal'
  function renderRoles(name: string) {
    const parts: (string | ReactNode)[] = [];
    if (node.pk.includes(name)) parts.push('PK');
    if (fkTargets[name]) {
      const target = fkTargets[name];
      parts.push(
        <span key="fk">
          FK →{' '}
          <span className="schema-name">
            <a className="fk-link" onClick={() => onNavigate(target)}>{target}</a>
            <CopySchemaName name={target} kind="table" />
          </span>
        </span>
      );
    }
    for (const ak of node.alternateKeys) {
      if (ak.columns.includes(name)) parts.push('AK');
    }
    if (parts.length === 0) return '—';
    return parts.map((p, i) => (
      <span key={i}>{i > 0 ? ', ' : ''}{p}</span>
    ));
  }

  return (
    <div className="doc-section">
      <h2>Attributes</h2>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Attribute</th>
              <th>Type</th>
              <th>Key</th>
              <th>Null</th>
              <th>Default</th>
              <th>Description</th>
            </tr>
          </thead>
          <tbody>
            {cols.map(([name, col]) => (
              <tr key={name} className={changeRowClass(markOf(name))}>
                <td><span className="schema-name"><code>{name}</code><CopySchemaName name={name} kind="column" /></span><ColumnMarks entity={node.id} name={name} changes={changes} /></td>
                <td>{col.type}</td>
                <td>{renderRoles(name)}</td>
                <td>{col.nullable ? 'Yes' : 'No'}</td>
                <td>{col.default ?? ''}</td>
                <DescCell col={col} onLink={onDescLink ?? onNavigate} />
              </tr>
            ))}
            <RemovedColumnRows changes={changes} codeType={false} onLink={onDescLink ?? onNavigate} />
          </tbody>
        </table>
      </div>
    </div>
  );
}
