import { Fragment } from 'react';
import type { FlowDiagram, FlowEdge } from '../../../flows/flow-parse';
import { dataflowName } from '../../../flows/dataflow-name';
import { changeRowClass, mergeChanges, type ExplainedChanges } from '../../logic/change-marks';
import type { ChangeKind } from '../../../model/change-review';
import { ChangeBadge } from '../changes/ChangeBadge';
import { CommentButton } from '../changes/FeedbackControls';
import type { Model } from '../../../model/parse';
import { normalizeEdgeData } from '../../../flow-view/flow-layout';
import { hexToRgba } from '../../logic/color';
import { Modal } from '../ui/Modal';
import { CopySchemaName } from '../ui/CopySchemaName';

/** One row of the CONTRACT table: a store's column, its entity type, and its
 *  group badge (absent for a store with no `group:`). */
type ContractRow = {
  key: string;
  group?: { label: string; color: string };
  storeKind: string;
  storeId: string;
  column: string;
  type: string;
  /** Set when the column joined or left this arrow since the last approval. */
  change?: ChangeKind;
};

/** One data line, with how it changed since the last approval. */
type DataLine = { line: string; change?: ChangeKind };

/** Where the dialog's arrows sit for review: absent in the derived context and system diagrams. */
export type ArrowReview = {
  diagramPath: string;
  /** The diagram's arrow changes by data flow name. */
  arrowChanges: ReadonlyMap<string, ExplainedChanges> | null;
  diagrams: FlowDiagram[];
};

/** The change tag and comment button for one arrow, or for the arrows to one stack member. */
function ArrowControls({ names, review }: { names: string[]; review: ArrowReview }) {
  const changes = mergeChanges(names.map(name => review.arrowChanges?.get(name)));
  const [only] = names;
  return (
    <span className="arrow-review" data-ignatius="arrow-review">
      {changes && <ChangeBadge mark={changes.mark} changes={changes} diagrams={review.diagrams} />}
      {names.length === 1 && only !== undefined && <CommentButton target={{ diagram: review.diagramPath, dataflow: only }} />}
    </span>
  );
}

/** The arrow's data as the last approval had it; undefined when it is unchanged, or when two arrows on its pair leave it unclear which. */
function baselineOf(edge: FlowEdge, review: ArrowReview | undefined): { label?: string; data: FlowEdge['data'] } | undefined {
  const items = review?.arrowChanges?.get(dataflowName(edge))?.items ?? [];
  const before = items.flatMap(item => (item.scope === 'dataflow' && item.kind === 'changed' && item.before ? [item.before] : []));
  return before.length === 1 ? before[0] : undefined;
}

/** The arrow's current data lines, marked added where the last approval lacked them, then the lines it has dropped. */
function dataLinesOf(edge: FlowEdge, review: ArrowReview | undefined): DataLine[] {
  const now = normalizeEdgeData(edge.data);
  const before = baselineOf(edge, review);
  if (!before) return now.map(line => ({ line }));
  const was = normalizeEdgeData(before.data);
  return [
    ...now.map(line => (was.includes(line) ? { line } : { line, change: 'added' as const })),
    ...was.filter(line => !now.includes(line)).map(line => ({ line, change: 'removed' as const })),
  ];
}

const lineClass = (change: ChangeKind | undefined) => changeRowClass(change ? { change, unexplained: false } : undefined);

/**
 * Contract dialog for a data-carrying flow edge — one edge for a plain store,
 * one per member for a stack edge. When any edge reaches a `db:` store, the
 * columns resolve against the entity model for a group/store/column/type
 * table, sorted by store then by the entity's own column order. Otherwise
 * (ext:, file:, queue:, ...) there is no entity-model backing, and the dialog
 * lists the authored data lines, under one heading per store for a stack.
 */
export function EdgeContractDialog({ edges, sourceLabel, targetLabel, entityModel, review, onClose, onOpenEntity }: {
  edges: FlowEdge[];
  /** Source/target node labels — the same text the hover tooltip header shows,
   *  naming a stack the way its own dialog does (its label, or "Read
   *  stack"/"Write stack" for a per-process stack). */
  sourceLabel: string;
  targetLabel: string;
  entityModel?: Model;
  /** A single arrow takes its review controls in the header; a stack edge's arrows take theirs on each store's first row. */
  review?: ArrowReview;
  onClose: () => void;
  /** Opens the store's entity dialog for a `db:` token, closing this dialog
   *  first — reuses FlowSurface's existing dialog-close-before-entity-open rule. */
  onOpenEntity: (token: string) => void;
}) {
  if (edges.length === 0) return null;

  const storeEndpointOf = (edge: FlowEdge) => (edge.from.kind === 'proc' ? edge.to : edge.from);
  const first = edges[0]!;
  // A read has the store as the edge's `from` (store → process); a write has
  // it as `to`. sourceLabel/targetLabel already name each side the way the
  // canvas does, so reuse whichever one is the store side as the title
  // fallback — never the raw endpoint slug, and never a bare "Contract".
  const storeSideLabel = first.from.kind !== 'proc' ? sourceLabel : targetLabel;
  const commonLabel = edges.every(e => e.label === first.label) ? first.label : undefined;
  const title = commonLabel ?? storeSideLabel;
  const singleTable = edges.length === 1 && storeEndpointOf(first).kind === 'db' ? storeEndpointOf(first).name : undefined;
  const names = [...new Set(edges.map(dataflowName))];
  const relabeled = edges.length === 1 ? baselineOf(first, review) : undefined;
  const route = (
    <div className="modal-badges">
      <span className="pk-label">
        {first.from.kind === 'db' && singleTable ? <span className="schema-name">{sourceLabel}<CopySchemaName name={singleTable} kind="table" /></span> : sourceLabel}
        {' → '}
        {first.to.kind === 'db' && singleTable ? <span className="schema-name">{targetLabel}<CopySchemaName name={singleTable} kind="table" /></span> : targetLabel}
      </span>
      {review && names.length === 1 && <ArrowControls names={names} review={review} />}
      {relabeled && relabeled.label !== first.label && (
        <span className="arrow-was" data-ignatius="arrow-was">was “{relabeled.label ?? normalizeEdgeData(relabeled.data).join(', ')}”</span>
      )}
    </div>
  );
  const storeControls = (storeId: string) => {
    if (!review || names.length === 1) return null;
    const storeNames = [...new Set(edges.filter(edge => storeEndpointOf(edge).name === storeId).map(dataflowName))];
    return <ArrowControls names={storeNames} review={review} />;
  };

  // A mixed stack takes the contract table when any member is a table, so authored order does not decide it.
  if (!edges.some(edge => storeEndpointOf(edge).kind === 'db')) {
    const stores = [...new Set(edges.map(edge => storeEndpointOf(edge).name))];
    const linesOf = (store: string) => edges.filter(edge => storeEndpointOf(edge).name === store).flatMap(edge => dataLinesOf(edge, review));
    return (
      <Modal title={title} onClose={onClose} headerExtra={route}>
        <div className="doc-section">
          <h2>Data</h2>
          <div className="flow-table-wrap">
            <table className="dict-io-table">
              <thead>
                <tr><th>Item</th></tr>
              </thead>
              <tbody>
                {stores.map(store => (
                  <Fragment key={store}>
                    {stores.length > 1 && <tr><th scope="rowgroup">{store.replace(/_/g, ' ')}{storeControls(store)}</th></tr>}
                    {linesOf(store).map(({ line, change }, i) => (
                      <tr key={`${line}-${i}`} className={lineClass(change)} data-change={change}><td>{line}</td></tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Modal>
    );
  }

  const rows: ContractRow[] = [];
  for (const edge of edges) {
    const storeEndpoint = storeEndpointOf(edge);
    const entity = entityModel?.nodes.find(n => n.id === storeEndpoint.name);
    const groupCfg = entity?.group ? entityModel?.groups[entity.group] : undefined;
    const columnOrder = entity ? Object.keys(entity.columns) : [];
    const isRemoved = (line: DataLine) => Number(line.change === 'removed');
    const columns = dataLinesOf(edge, review)
      .sort((a, b) => isRemoved(a) - isRemoved(b) || columnOrder.indexOf(a.line) - columnOrder.indexOf(b.line));
    for (const { line: column, change } of columns) {
      rows.push({
        change,
        key: `${storeEndpoint.name}-${column}`,
        group: groupCfg ? { label: groupCfg.label, color: groupCfg.color } : undefined,
        storeKind: storeEndpoint.kind,
        storeId: storeEndpoint.name,
        column,
        type: entity?.columns[column]?.type ?? '—',
      });
    }
  }
  rows.sort((a, b) => a.storeId.localeCompare(b.storeId));
  const firstRowOfStore = new Set(rows.flatMap((row, i) => (i === 0 || rows[i - 1]?.storeId !== row.storeId ? [i] : [])));

  return (
    <Modal
      title={title}
      titleAction={commonLabel === undefined && singleTable ? <CopySchemaName name={singleTable} kind="table" /> : undefined}
      onClose={onClose}
      headerExtra={route}
    >
      <div className="doc-section">
        <h2>Contract</h2>
        <div className="flow-table-wrap">
          <table className="dict-io-table">
            <thead>
              <tr><th>Group</th><th>Store</th><th>Column</th><th>Type</th></tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={`${row.key}-${i}`} className={lineClass(row.change)} data-change={row.change}>
                  <td>
                    {row.group && (
                      <span
                        className="badge"
                        style={{ background: hexToRgba(row.group.color, 0.2), color: row.group.color }}
                      >
                        {row.group.label}
                      </span>
                    )}
                  </td>
                  <td>
                    <span className={row.storeKind === 'db' ? 'schema-name' : undefined}>
                      <a
                        href={`#entity-${row.storeId}`}
                        className="entity-link"
                        data-entity={row.storeId}
                        onClick={e => { e.preventDefault(); onOpenEntity(`${row.storeKind}:${row.storeId}`); }}
                      >
                        {row.storeId.replace(/_/g, ' ')}
                      </a>
                      {row.storeKind === 'db' && <CopySchemaName name={row.storeId} kind="table" />}
                    </span>
                    {firstRowOfStore.has(i) && storeControls(row.storeId)}
                  </td>
                  <td>{row.storeKind === 'db' ? (
                    <span className="schema-name"><code>{row.column}</code><CopySchemaName name={row.column} kind="column" /></span>
                  ) : <code>{row.column}</code>}</td>
                  <td>{row.type}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
}
