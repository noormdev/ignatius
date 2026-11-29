import { useState } from 'react';
import { storeCapLabel, type StackNodeData, type StackRow, type StackMember } from '../../../flow-view/flow-layout';
import type { FlowCluster } from '../../../flows/flow-clusters';
import type { GroupConfig } from '../../../model/parse';
import { Modal } from '../ui/Modal';
import { CopySchemaName } from '../ui/CopySchemaName';
import { CommentButton } from '../changes/FeedbackControls';
import { ChangeBadge } from '../changes/ChangeBadge';
import type { FlowDiagram } from '../../../flows/flow-parse';
import type { ExplainedChanges } from '../../logic/change-marks';

/** Where the stack's members sit for review: absent in the derived context and system diagrams. */
export type StackReview = {
  diagramPath: string;
  /** The diagram's node changes, keyed `<store kind>:<name>`. */
  nodeChanges: ReadonlyMap<string, ExplainedChanges> | null;
  diagrams: FlowDiagram[];
};

/** A member's change tag, and its comment button: an entity comment for a `db:` store, a node comment for any other. */
function MemberControls({ storeId, review }: { storeId: string; review: StackReview | undefined }) {
  const changes = review?.nodeChanges?.get(storeId);
  const colon = storeId.indexOf(':');
  const kind = storeId.slice(0, colon);
  const name = storeId.slice(colon + 1);
  const target = kind === 'db' ? { entity: name } : review ? { diagram: review.diagramPath, node: name } : undefined;
  return (
    <span className="member-review">
      {changes && <ChangeBadge mark={changes.mark} changes={changes} diagrams={review?.diagrams ?? null} />}
      {target && <CommentButton target={target} />}
    </span>
  );
}

/** Strips a grouped-node id's `<prefix>` and `--read`/`--write` direction
 *  suffix, leaving the bare slug/basetype/group name the id encodes. */
function bareIdAfter(prefix: string, id: string): string {
  return id.slice(prefix.length).replace(/--(read|write)$/, '');
}

/** Indent per nesting level, one level per StackRow depth — matches the
 *  dictionary sidebar's `.dict-nav-subtype` indent. */
const ROW_INDENT_PX = 16;

/**
 * One row of a stack's breakdown, at the current collapse level. A `store`
 * row opens its entity dialog directly; a `cluster`/`subtype`/`group` row is
 * a `<details>` toggle (the repo's expand affordance — see ExamplesAccordion)
 * that reveals its members (or nested rows) with kind-specific numbered caps,
 * indented one level under it.
 */
function StackDialogRow({ row, depth, memberIndex, review, onOpenEntity }: {
  row: StackRow;
  depth: number;
  memberIndex: ReadonlyMap<string, StackMember>;
  review: StackReview | undefined;
  onOpenEntity: (token: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const indent = depth > 0 ? { paddingLeft: depth * ROW_INDENT_PX } : undefined;

  if (row.kind === 'store') {
    return (
      <tr>
        <td style={indent}>
          <span className={row.storeKind === 'db' ? 'schema-name' : undefined}>
            <a
              href={`#entity-${row.storeId}`}
              className="entity-link"
              onClick={e => { e.preventDefault(); onOpenEntity(row.storeId); }}
            >
              {storeCapLabel(row.storeKind, row.storeNum)} {row.displayName}
            </a>
            {row.storeKind === 'db' && <CopySchemaName name={row.storeId.slice('db:'.length)} kind="table" />}
          </span>
          <MemberControls storeId={row.storeId} review={review} />
        </td>
      </tr>
    );
  }

  const childRows: StackRow[] = row.children ?? row.memberIds.map(id => {
    const m = memberIndex.get(id);
    return { kind: 'store' as const, storeId: id, storeKind: m?.kind ?? 'db', displayName: m?.displayName ?? id, storeNum: m?.storeNum ?? 0 };
  });

  return (
    <>
      <tr>
        <td style={indent}>
          <details className="stack-dialog-row-toggle" onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>{row.cap} {row.label} ({row.count})</summary>
          </details>
        </td>
      </tr>
      {open && childRows.map((child, i) => (
        <StackDialogRow key={i} row={child} depth={depth + 1} memberIndex={memberIndex} review={review} onOpenEntity={onOpenEntity} />
      ))}
    </>
  );
}

/** A process id rendered as its dotted-number + label, linking to its dialog. */
function ProcessLink({ processId, processLabelById, onOpenEntity }: {
  processId: string;
  processLabelById: ReadonlyMap<string, string>;
  onOpenEntity: (token: string) => void;
}) {
  return (
    <a
      href={`#process-${processId}`}
      className="entity-link"
      onClick={e => { e.preventDefault(); onOpenEntity(`proc:${processId}`); }}
    >
      {processLabelById.get(processId) ?? processId}
    </a>
  );
}

/**
 * Extra content by the stack's grouping source (docs/design/dfd-store-clusters.md
 * Interaction): an author cluster's markdown body, a subtype row's link to
 * the basetype entity, a group's description, or — adjacency, which has no
 * `clusters/` file to draw a body from — the shared reader/writer processes.
 */
function StackDialogExtra({ node, clusters, groups, processLabelById, onOpenEntity }: {
  node: StackNodeData;
  clusters: FlowCluster[];
  groups: Record<string, GroupConfig>;
  processLabelById: ReadonlyMap<string, string>;
  onOpenEntity: (token: string) => void;
}) {
  if (node.source === 'cluster') {
    const slug = bareIdAfter('cluster:', node.id);
    const cluster = clusters.find(c => c.slug === slug);
    if (!cluster?.bodyHtml) return null;
    return (
      <div className="doc-section">
        <h2>About</h2>
        <div className="doc-body md" dangerouslySetInnerHTML={{ __html: cluster.bodyHtml }} />
      </div>
    );
  }

  if (node.source === 'subtype') {
    const basetype = bareIdAfter('subtype:', node.id);
    return (
      <div className="doc-section">
        <h2>Basetype</h2>
        <span className="schema-name">
          <a
            href={`#entity-db:${basetype}`}
            className="entity-link"
            onClick={e => { e.preventDefault(); onOpenEntity(`db:${basetype}`); }}
          >
            {basetype}
          </a>
          <CopySchemaName name={basetype} kind="table" />
        </span>
      </div>
    );
  }

  if (node.source === 'group') {
    const name = bareIdAfter('group:', node.id);
    const desc = groups[name]?.desc ?? groups[name]?.description;
    if (!desc) return null;
    return (
      <div className="doc-section">
        <h2>About</h2>
        <p>{desc}</p>
      </div>
    );
  }

  if (node.source === 'adjacency') {
    const writers = node.adjacencyWriters ?? [];
    const readers = node.adjacencyReaders ?? [];
    const joinLinks = (ids: string[]) =>
      ids.length === 0
        ? '—'
        : ids.map((id, i) => (
            <span key={id}>
              {i > 0 && ', '}
              <ProcessLink processId={id} processLabelById={processLabelById} onOpenEntity={onOpenEntity} />
            </span>
          ));
    return (
      <div className="doc-section">
        <h2>Processes</h2>
        <table className="dict-io-table">
          <thead>
            <tr><th>Role</th><th>Process</th></tr>
          </thead>
          <tbody>
            <tr><td>Writers</td><td>{joinLinks(writers)}</td></tr>
            <tr><td>Readers</td><td>{joinLinks(readers)}</td></tr>
          </tbody>
        </table>
      </div>
    );
  }

  return null;
}

const STACK_TITLES: Record<'read' | 'write', string> = { read: 'Read stack', write: 'Write stack' };

/**
 * StackDialog — a stack node's row breakdown at the current collapse level,
 * plus grouping-source-specific extra content. Opened through the same
 * FlowSurface dialog state the node and contract dialogs use; opening a
 * member's entity dialog closes this one first (FlowSurface's existing
 * dialog-close-before-entity-open rule).
 */
export function StackDialog({ node, feederProcessLabels, processLabelById, clusters, groups, review, onClose, onOpenEntity }: {
  node: StackNodeData;
  /** Dotted-number + label of every process whose edge feeds this stack. */
  feederProcessLabels: string[];
  /** Process id → dotted-number + label, for an adjacency stack's reader/writer links. */
  processLabelById: ReadonlyMap<string, string>;
  clusters: FlowCluster[];
  groups: Record<string, GroupConfig>;
  review?: StackReview;
  onClose: () => void;
  /** Opens a member's entity/doc dialog, closing this one first. */
  onOpenEntity: (token: string) => void;
}) {
  const memberIndex = new Map(node.members.map(m => [m.storeId, m]));
  const title = node.source === 'per-process' ? STACK_TITLES[node.direction] : node.label;
  const headerExtra = feederProcessLabels.length > 0
    ? <div className="modal-badges"><span className="pk-label">{feederProcessLabels.join(', ')}</span></div>
    : undefined;

  return (
    <Modal title={title} onClose={onClose} headerExtra={headerExtra}>
      <div className="doc-section">
        <h2>Members</h2>
        <div className="flow-table-wrap">
          <table className="dict-io-table">
            <thead>
              <tr><th>Store</th></tr>
            </thead>
            <tbody>
              {node.rows.map((row, i) => (
                <StackDialogRow key={i} row={row} depth={0} memberIndex={memberIndex} review={review} onOpenEntity={onOpenEntity} />
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <StackDialogExtra node={node} clusters={clusters} groups={groups} processLabelById={processLabelById} onOpenEntity={onOpenEntity} />
    </Modal>
  );
}
