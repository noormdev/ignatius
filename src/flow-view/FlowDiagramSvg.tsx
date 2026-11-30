/**
 * FlowDiagramSvg.tsx — custom SVG renderer for a single FlowDiagram.
 *
 * Matches the approved mock-e.html design exactly:
 *   - process  = blue numbered rounded-rect hub with optional ⤵ affordance
 *   - external = green rectangle
 *   - store    = open-ended rectangle (left kind/number cap + name, right edge open)
 *   - edges    = orthogonal paths (vertical trunks + right-angle elbows)
 *               solid grey for writes (proc→store, ext→proc, proc→ext)
 *               dashed amber for reads (store→proc only)
 *   - labels   = small dark rounded-chip on each edge, placed near destination node
 *
 * Layout coordinates come from buildFlowData (flow-layout.ts). The SVG viewBox
 * is computed from the bounding box of all node positions.
 *
 * Interactions:
 *   - Pan:  pointer-down on the SVG background + drag → translate the viewport
 *   - Zoom: wheel on the SVG → zoom toward the cursor (clamped to MIN/MAX_SCALE)
 *   - Drag: pointer-down on a node → drag to reposition; edges re-route live.
 *           A move < DRAG_THRESHOLD pixels is treated as a click (fires onDrill).
 *   - Persistence: on pointer-up after a node drag, saves all positions via
 *     the LayoutStoreHandle (if layoutKey and onPositionsChange are provided).
 *
 * Props:
 *   diagram          — the FlowDiagram to render
 *   onDrill          — called with processId when user clicks a drillable process
 *   onReady          — called once after first render
 *   savedPositions   — pre-loaded position map; overrides banded layout when present
 *   layoutKey        — fingerprint for this diagram; used for persistence save
 *   onPositionsChange — called with the new full position map after a drag ends
 *   onViewChange     — called with minimap data whenever pan/zoom/positions change
 */

import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { CopySchemaName } from '../app/components/ui/CopySchemaName';
import { buildFlowData, processNodeSize, PROC_LINE_H, normalizeEdgeData, resolveChipLines, stackNodeSize, stackRowLayout, STACK_ROW_PEEK_GAP, STORE_ROW_H, STORE_CAP_W, STORE_STROKE_W, storeBodyWidth, storeCapLabel, measureText, CHIP_LINE_H, CHIP_PAD_Y, chipHeight } from './flow-layout';
import { computeFitScale } from './zoom-scale';
import type { FlowDiagram, FlowEdge as FlowEdgeModel } from '../flows/flow-parse';
import type { NodePos, FlowElementData, StackNodeData, StackMember, StackRow, BuildFlowDataOpts, FlowStoreKind } from './flow-layout';
import type { PositionMap } from '../app/views/graph/layout-store';
import { animationsAllowed, createHoverIntent } from '../app/logic/motion';
import { addMark, GLOW_BLUR, GLOW_SPREAD, type ChangeMark } from '../app/logic/change-marks';
import { dataflowName } from '../flows/dataflow-name';
import type { FlowKindEntry, FlowKindKey } from '../theme/theme-defaults';

// ── Visual palettes — theme-aware ─────────────────────────────────────────────

/** All color roles used by the flow SVG renderer. */
export type FlowPalette = {
  canvas: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  procFill: string;
  procBorder: string;
  procText: string;
  /** Fill for the stacked-card elevation shadow drawn under drillable processes. */
  procElevation: string;
  extFill: string;
  extBorder: string;
  extText: string;
  storeFill: string;
  storeBorder: string;
  storeText: string;
  edge: string;
  chipBg: string;
};

export const DARK_PALETTE: FlowPalette = {
  canvas: '#0e1116',
  border: '#30363d',
  text: '#e6edf3',
  muted: '#8b949e',
  accent: '#58a6ff',

  procFill: '#0d419d',
  procBorder: '#58a6ff',
  procText: '#cfe2ff',
  procElevation: '#0a2d6b',

  extFill: '#1a3a1a',
  extBorder: '#3fb950',
  extText: '#b7f0c4',

  storeFill: '#3d2e00',
  storeBorder: '#d29922',
  storeText: '#f2d49b',

  edge: '#8b949e',
  chipBg: '#161b22',
};

export const LIGHT_PALETTE: FlowPalette = {
  canvas: '#f6f8fa',
  border: '#d0d7de',
  text: '#1f2328',
  muted: '#57606a',
  accent: '#0969da',

  procFill: '#dbeafe',
  procBorder: '#2563eb',
  procText: '#1e3a8a',
  procElevation: '#93c5fd',

  extFill: '#dcfce7',
  extBorder: '#16a34a',
  extText: '#14532d',

  storeFill: '#fef9c3',
  storeBorder: '#ca8a04',
  storeText: '#713f12',

  edge: '#57606a',
  chipBg: '#eaeef2',
};

// Bright highlight for the line being dragged. Themeable: override the CSS
// custom property `--flow-edge-highlight` to recolour it.
const EDGE_HIGHLIGHT = 'var(--flow-edge-highlight, #f0883e)';
// Opacity applied to everything outside the hovered element's connected set.
const DIM_OPACITY = 0.3;

// Node geometry constants.
// Process width/height are no longer fixed — they come from processNodeSize(label)
// (flow-layout.ts), the same helper that feeds ELK's nodeSize, so the rect drawn
// matches the box ELK laid out (#5). Only the corner radius + badge radius stay fixed.
const PROC_RX = 10;
const BADGE_R = 10;

const EXT_W = 120;
const EXT_H = 50;
const EXT_RX = 5;

// Single canonical value, shared with elk-flow-layout.ts's nodeSize via
// flow-layout.ts's STORE_ROW_H export — a one-row stack must draw at exactly
// this height to look identical to a plain store box.
const STORE_H = STORE_ROW_H;

const EDGE_SW = 1.6;
// How far short of the node boundary to stop the path, so the arrowhead
// (markerUnits=userSpaceOnUse, refX=7.5) sits flush against the node edge.
const ARROW_MARGIN = 8;
// Distance outside the target boundary where the horizontal channel sits, so the
// edge's final segment is always a vertical stub into the node (arrow points in).
// Must exceed ARROW_MARGIN so that stub has length and direction.
const EDGE_APPROACH = 26;

const CHIP_RX = 4;
const CHIP_FONT = 10.5;


const PADDING = 80; // canvas padding around content

// Interaction constants.
// Bounds are on the inner-<g> transform scale, where 1 = fit-to-container. The
// true on-screen zoom = scale × fitScale, so on a large model (fitScale ~0.4)
// native 1:1 needs scale ~2.5 and 400% needs ~10 — hence the wide MAX. The low
// MIN lets setPercent reach small true-percents on small models (fitScale > 1)
// without the clamp swallowing them; fit itself is scale===1 (never clamped).
const MIN_SCALE = 0.05;
const MAX_SCALE = 10.0;
// Pointer move < this viewBox-unit threshold on pointerdown → treated as click, not drag
const DRAG_THRESHOLD_VB = 4;
// Pointer move < this screen-pixel threshold on a chip pointerdown → treated as a
// click (opens the contract dialog) rather than a label drag.
const CHIP_CLICK_THRESHOLD_PX = 4;

// ── Minimap data ──────────────────────────────────────────────────────────────

export type MinimapData = {
  /** Bounding box of all nodes in world space */
  worldBounds: { x: number; y: number; w: number; h: number };
  /** All node positions (world coords) and their dimensions */
  nodeBoxes: Array<{ x: number; y: number; w: number; h: number; type: string }>;
  /** Current viewport: pan offset (world coords top-left) and scale */
  viewport: { tx: number; ty: number; scale: number; svgW: number; svgH: number };
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Strips the role-split layout suffixes (external src/snk routing copies,
 * split store read/write copies — see flow-layout.ts's `ext:<id>--src/--snk`
 * and `<kind>:<name>--read/--write` id schemes) so a node/edge-endpoint id
 * compares equal to the base token search.ts's searchFlowDiagrams produces
 * (graph-flow-search CP3, SC7).
 */
function baseToken(id: string): string {
  return id.replace(/--(src|snk|read|write)$/, '');
}

function storeWidth(name: string): number {
  return STORE_CAP_W + storeBodyWidth(name);
}

export type FlowNode = Extract<FlowElementData, { kind: 'node' }>;
export type FlowEdge = Extract<FlowElementData, { kind: 'edge' }>;

/** A stack node's sizing inputs — member list + rows, see stackNodeSize. */
export type StackSizeInfo = { members: StackMember[]; rows: StackRow[] };

/**
 * The sizing input a node needs for size estimation (#5, extended for stacks):
 *   - process → its label (wrapped + measured via processNodeSize)
 *   - store   → its display name (storeWidth)
 *   - stack   → its members + rows (stackNodeSize)
 *   - external → undefined (fixed EXT_W/EXT_H)
 * Single derivation, reused at every nodeBounds call site so edge anchoring /
 * viewBox / minimap all agree on a process's grown box (or a stack's rows).
 */
export function sizingInfo(node: FlowNode): string | StackSizeInfo | undefined {
  if (node.nodeType === 'process') return node.label;
  if (node.nodeType === 'store') return node.label ?? node.storeName ?? '';
  if (node.nodeType === 'stack') return { members: node.members, rows: node.rows };
  return undefined;
}

/** A stack node's display name, the way StackDialog's own title reads it:
 *  "Read stack"/"Write stack" for the default per-process grouping, else the
 *  stack's own resolved label (cluster/subtype/group/adjacency name). */
function stackNodeTitle(node: StackNodeData): string {
  if (node.source === 'per-process') return node.direction === 'read' ? 'Read stack' : 'Write stack';
  return node.label;
}

/** A stack edge's hover-tooltip body: one `Store: col, col` line per member,
 *  columns deduplicated within a store — so hovering a 5-member stack reads
 *  five distinguishable rows instead of a flat, indistinguishable column union. */
function memberTooltipLines(memberEdges: FlowEdgeModel[], storeDisplayNameById: ReadonlyMap<string, string>): string[] {
  const byStore = new Map<string, { displayName: string; cols: Set<string> }>();
  for (const e of memberEdges) {
    const storeEndpoint = e.from.kind === 'proc' ? e.to : e.from;
    const key = `${storeEndpoint.kind}:${storeEndpoint.name}`;
    const entry = byStore.get(key) ?? { displayName: storeDisplayNameById.get(key) ?? storeEndpoint.name, cols: new Set<string>() };
    for (const col of normalizeEdgeData(e.data)) entry.cols.add(col);
    byStore.set(key, entry);
  }
  return [...byStore.values()].map(({ displayName, cols }) => `${displayName}: ${[...cols].join(', ')}`);
}

/**
 * Bounds of a node — used for edge attachment point calculation. `sizeInfo`
 * sizes the box: a process's box is derived from its wrapped label
 * (processNodeSize), a store's from its display name, a stack's from its
 * member list + row count (stackNodeSize); an external's is fixed (ignored).
 */
export function nodeBounds(pos: NodePos, nodeType: string, sizeInfo?: string | StackSizeInfo): {
  x: number; y: number; w: number; h: number; cx: number; cy: number;
} {
  if (nodeType === 'process') {
    const { width: w, height: h } = processNodeSize(typeof sizeInfo === 'string' ? sizeInfo : '');
    return { x: pos.x - w / 2, y: pos.y - h / 2, w, h, cx: pos.x, cy: pos.y };
  }
  if (nodeType === 'external') {
    const w = EXT_W; const h = EXT_H;
    return { x: pos.x - w / 2, y: pos.y - h / 2, w, h, cx: pos.x, cy: pos.y };
  }
  if (nodeType === 'stack') {
    const info = typeof sizeInfo === 'object' && sizeInfo !== null ? sizeInfo : { members: [], rows: [] };
    // Width and the box's top come from the ELK-facing size (stackNodeSize) —
    // the same center StackNode anchors its top to. Height is the FULL drawn
    // box (stackRowLayout, rows plus every grouped row's peek reserve): a
    // grouped row's peek sheets extend past stackNodeSize's official height,
    // and edge anchors/chip placement/viewBox must never treat that space as
    // clear.
    const { width: w, height: officialH } = stackNodeSize(info.members, info.rows);
    const { height: visualH } = stackRowLayout(info.rows);
    return { x: pos.x - w / 2, y: pos.y - officialH / 2, w, h: visualH, cx: pos.x, cy: pos.y };
  }
  // store — center x is at middle of entire store width
  const sw = storeWidth(typeof sizeInfo === 'string' ? sizeInfo : '');
  return { x: pos.x - sw / 2, y: pos.y - STORE_H / 2, w: sw, h: STORE_H, cx: pos.x, cy: pos.y };
}

/** Per-edge horizontal attachment points after fan-out (world x). */
export type EdgeAnchors = { fromX: number; toX: number };

/** Spacing (world px) between adjacent fan-out anchors on one node side. */
const FANOUT_GAP = 5;

/**
 * Which side (top/bottom) of a node an edge endpoint attaches to.
 *
 * Processes follow the read/output rule: an edge *into* a process (the process
 * is the edge target, `role === 'to'`) is a read and docks at the TOP; an edge
 * *out of* a process (`role === 'from'`) is an output and docks at the BOTTOM —
 * regardless of where the other node sits. Stores and externals have no such
 * rule, so they attach on whichever side faces the other endpoint.
 */
function endpointSide(
  nodeType: string, role: 'from' | 'to', selfY: number, otherY: number,
): 'top' | 'bottom' {
  if (nodeType === 'process') {
    return role === 'to' ? 'top' : 'bottom';
  }
  return selfY <= otherY ? 'bottom' : 'top';
}

/**
 * Fan-out edge anchors. By default every edge would attach to its node's
 * center-x (top or bottom), so all edges touching one node stack on a single
 * point and become impossible to trace. Instead, for each node *side* (top or
 * bottom) we spread the attachment x-positions of its edges evenly across that
 * side. Within a side the edges are ordered by the x of their opposite endpoint
 * so the fan-out doesn't cross itself. A side with one edge keeps the center.
 *
 * Recomputed each render against live `positions`, so anchors re-balance as
 * nodes are dragged.
 */
export function computeEdgeAnchors(
  edges: FlowEdge[],
  nodeById: Map<string, FlowNode>,
  positions: Map<string, NodePos>,
): Map<string, EdgeAnchors> {
  type Slot = { edgeId: string; role: 'from' | 'to'; otherX: number };
  const groups = new Map<string, Slot[]>();
  const pushSlot = (key: string, slot: Slot) => {
    const list = groups.get(key);
    if (list) list.push(slot);
    else groups.set(key, [slot]);
  };

  // Group edges by the node side they attach to (same side rule as the router),
  // so a process's reads fan out across its top edge and its outputs across the
  // bottom edge.
  for (const edge of edges) {
    const fromPos = positions.get(edge.source);
    const toPos = positions.get(edge.target);
    const fromNode = nodeById.get(edge.source);
    const toNode = nodeById.get(edge.target);
    if (!fromPos || !toPos || !fromNode || !toNode) continue;
    const fromSide = endpointSide(fromNode.nodeType, 'from', fromPos.y, toPos.y);
    const toSide = endpointSide(toNode.nodeType, 'to', toPos.y, fromPos.y);
    pushSlot(`${edge.source}|${fromSide}`, { edgeId: edge.id, role: 'from', otherX: toPos.x });
    pushSlot(`${edge.target}|${toSide}`, { edgeId: edge.id, role: 'to', otherX: fromPos.x });
  }

  const slotX = new Map<string, number>(); // `${edgeId}|${role}` → world x
  for (const [key, slots] of groups) {
    const nodeId = key.slice(0, key.lastIndexOf('|'));
    const node = nodeById.get(nodeId);
    const pos = positions.get(nodeId);
    if (!node || !pos) continue;
    const { cx } = nodeBounds(pos, node.nodeType, sizingInfo(node));
    slots.sort((a, b) => a.otherX - b.otherX);
    const k = slots.length;
    const span = FANOUT_GAP * (k - 1);
    slots.forEach((slot, i) => {
      const offset = k === 1 ? 0 : -span / 2 + FANOUT_GAP * i;
      slotX.set(`${slot.edgeId}|${slot.role}`, cx + offset);
    });
  }

  const result = new Map<string, EdgeAnchors>();
  for (const edge of edges) {
    const fromPos = positions.get(edge.source);
    const toPos = positions.get(edge.target);
    if (!fromPos || !toPos) continue;
    result.set(edge.id, {
      fromX: slotX.get(`${edge.id}|from`) ?? fromPos.x,
      toX: slotX.get(`${edge.id}|to`) ?? toPos.x,
    });
  }
  return result;
}

export type Box = { x: number; y: number; w: number; h: number };
export type Pt = [number, number];

export function boxesOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function pointsToD(pts: Pt[]): string {
  return `M${pts[0]![0]},${pts[0]![1]} ` + pts.slice(1).map(p => `L${p[0]},${p[1]}`).join(' ');
}

/** Closest point to (px,py) on a polyline, used to slide a dragged label along its edge. */
function projectOntoPolyline(pts: Pt[], px: number, py: number): NodePos {
  let best: NodePos = { x: pts[0]![0], y: pts[0]![1] };
  let bestD = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1]!;
    const [bx, by] = pts[i]!;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const x = ax + t * dx, y = ay + t * dy;
    const d = (px - x) ** 2 + (py - y) ** 2;
    if (d < bestD) { bestD = d; best = { x, y }; }
  }
  return best;
}

/** Preserve the point where the pointer grabbed a chip while constraining the
 * chip's centre to its routed edge. Projecting the pointer itself would snap
 * the centre to the cursor on the first move. */
export function draggedChipPosition(
  points: Pt[],
  startPointer: NodePos,
  startChip: NodePos,
  currentPointer: NodePos,
): NodePos {
  return projectOntoPolyline(
    points,
    startChip.x + currentPointer.x - startPointer.x,
    startChip.y + currentPointer.y - startPointer.y,
  );
}

/**
 * Two chips within this many world px on the inter-band channel axis (chip.y
 * — see elkChannelChip/chipAnchor) count as the same outlet for
 * suppressDuplicateChips. Small enough that two genuinely different channels
 * (bands are 60+px apart) never merge; large enough to absorb the few px of
 * per-edge jitter that differing sibling-process box heights introduce into
 * an otherwise-identical channel y.
 */
const CHIP_CHANNEL_TOLERANCE = 24;

/**
 * Suppresses a chip whose rendered lines are byte-identical to an
 * already-visible sibling's leaving the SAME stack outlet, within one
 * inter-band channel of it — a stack read fanning out to eight processes
 * repeats the exact same label at the same outlet eight times, and
 * deoverlapChips' vertical-only search cascades those identical chips
 * downward until one lands on the next node.
 *
 * Scoped to stack sources only: a plain process or store can legitimately
 * send the same label to two genuinely different destinations (e.g. one
 * process writing an identical label to a store on its left and one on its
 * right) — those must both stay visible, so only an edge whose source
 * `nodeById` resolves to a `'stack'` node is ever a suppression candidate.
 *
 * An already-`chipOverrides`-dragged sibling in a group counts as that
 * group's visible representative — every auto (non-overridden) sibling is
 * suppressed regardless of the dragged position, so releasing the drag never
 * leaves a duplicate behind at the original outlet. With no override present,
 * the sibling closest to the group's mean chip.x survives (representative of
 * the outlet itself, since duplicates fan out tightly around it).
 *
 * The edge path and its hover/click affordances are untouched; only the
 * redundant label is hidden (`lines` set to `[]`). Mutates `renders` in
 * place, matching deoverlapChips' convention; must run before it, over every
 * render (including overridden ones) — see the call site.
 */
export function suppressDuplicateChips(
  renders: Array<{ id: string; source: string; lines: string[]; chip: NodePos }>,
  overriddenIds: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, FlowNode>,
): void {
  const byKey = new Map<string, typeof renders>();
  for (const r of renders) {
    if (r.lines.length === 0) continue;
    if (nodeById.get(r.source)?.nodeType !== 'stack') continue;
    const key = `${r.source}␟${r.lines.join('␟')}`;
    const list = byKey.get(key);
    if (list) list.push(r); else byKey.set(key, [r]);
  }

  for (const candidates of byKey.values()) {
    if (candidates.length < 2) continue;
    const sorted = [...candidates].sort((a, b) => a.chip.y - b.chip.y);
    const channels: (typeof candidates)[] = [];
    for (const r of sorted) {
      const channel = channels[channels.length - 1];
      // Anchor against the channel's FIRST member, not the previous one — a
      // chain of siblings each a few px from the last could otherwise merge
      // transitively into one channel spanning far more than the tolerance.
      const anchor = channel?.[0];
      if (channel && anchor && r.chip.y - anchor.chip.y <= CHIP_CHANNEL_TOLERANCE) channel.push(r);
      else channels.push([r]);
    }
    for (const channel of channels) {
      if (channel.length < 2) continue;
      const overridden = channel.filter(r => overriddenIds.has(r.id));
      if (overridden.length > 0) {
        for (const r of channel) if (!overriddenIds.has(r.id)) r.lines = [];
        continue;
      }
      const meanX = channel.reduce((sum, r) => sum + r.chip.x, 0) / channel.length;
      let survivor = channel[0]!;
      let bestDist = Math.abs(survivor.chip.x - meanX);
      for (const r of channel) {
        const d = Math.abs(r.chip.x - meanX);
        if (d < bestDist) { survivor = r; bestDist = d; }
      }
      for (const r of channel) if (r !== survivor) r.lines = [];
    }
  }
}

/**
 * Nudge chips vertically so they don't sit on top of node boxes or each other.
 * A chip rides a (near-)vertical part of its edge, so moving it up or down keeps
 * it on its line while clearing obstacles. For each chip we scan outward from its
 * natural y in growing steps and take the nearest slot that's fully clear — this
 * finds the closest gap without the oscillation a greedy "nearer side" pass hits
 * when a chip is sandwiched between two obstacles. Mutates `chip` in place.
 */
export function deoverlapChips(
  renders: Array<{ chip: NodePos; lines: string[] }>,
  nodeBoxes: Box[],
): void {
  const STEP = 8;
  const MAX_STEPS = 24; // ±192px of search before giving up
  const placed: Box[] = [];
  for (const r of renders) {
    if (r.lines.length === 0) continue;
    const { w, h } = chipDims(r.lines);
    const baseY = r.chip.y;
    const isClear = (cy: number): boolean => {
      const rect = { x: r.chip.x - w / 2, y: cy - h / 2, w, h };
      return !nodeBoxes.some(o => boxesOverlap(rect, o)) && !placed.some(o => boxesOverlap(rect, o));
    };
    let bestY = baseY;
    outer: for (let k = 0; k <= MAX_STEPS; k++) {
      for (const cy of k === 0 ? [baseY] : [baseY + k * STEP, baseY - k * STEP]) {
        if (isClear(cy)) { bestY = cy; break outer; }
      }
    }
    r.chip = { x: r.chip.x, y: bestY };
    placed.push({ x: r.chip.x - w / 2, y: bestY - h / 2, w, h });
  }
}

/**
 * Y of the edge's horizontal channel. For a normal down-jog (source above the
 * target) it sits at the midpoint, so the run — and the label that rides it —
 * lands halfway between the two nodes, well clear of the arrowheads. Only when a
 * read has to route up and over (source below the target) does the channel sit
 * just outside the target instead, so the path still ends in a clean stub.
 */
function edgeChannelY(fy: number, toSide: 'top' | 'bottom', toBoundary: number): number {
  const goingDown = fy <= toBoundary;
  if (goingDown) return (fy + toBoundary) / 2;
  return toSide === 'top' ? toBoundary - EDGE_APPROACH : toBoundary + EDGE_APPROACH;
}

/**
 * Compute an orthogonal edge path between two nodes. `fromX`/`toX` are the
 * fan-out attachment points; the attach *sides* follow the read/output rule
 * (see endpointSide). Plain orthogonal trunk — it passes behind any node in the
 * way, which reads fine because lines render under the nodes. Returns an SVG
 * path `d` string.
 */
function orthogonalPath(
  fromPos: NodePos, fromType: string, fromLabel: string | StackSizeInfo | undefined,
  toPos: NodePos, toType: string, toLabel: string | StackSizeInfo | undefined,
  fromX: number, toX: number,
): Pt[] {
  const fb = nodeBounds(fromPos, fromType, fromLabel);
  const tb = nodeBounds(toPos, toType, toLabel);

  const fromSide = endpointSide(fromType, 'from', fromPos.y, toPos.y);
  const toSide = endpointSide(toType, 'to', toPos.y, fromPos.y);

  const fy = fromSide === 'bottom' ? fb.y + fb.h : fb.y;
  const toBoundary = toSide === 'top' ? tb.y : tb.y + tb.h;
  const ty = toSide === 'top' ? toBoundary - ARROW_MARGIN : toBoundary + ARROW_MARGIN;
  const channelY = edgeChannelY(fy, toSide, toBoundary);

  if (Math.abs(fromX - toX) < 2) {
    return [[fromX, fy], [fromX, ty]];
  }
  return [[fromX, fy], [fromX, channelY], [toX, channelY], [toX, ty]];
}

/**
 * Pick a point along an orthogonal path for the data-label chip. The chip sits
 * on the horizontal channel (mid-line, off the arrows), biased to the
 * store/external end's x — those nodes are spread out, so chips don't pile up
 * the way they would at a process that carries many edges.
 */
export function chipAnchor(
  fromPos: NodePos, fromType: string, fromLabel: string | StackSizeInfo | undefined,
  toPos: NodePos, toType: string, toLabel: string | StackSizeInfo | undefined,
  fromX: number, toX: number,
): NodePos {
  const fb = nodeBounds(fromPos, fromType, fromLabel);
  const tb = nodeBounds(toPos, toType, toLabel);
  const fromSide = endpointSide(fromType, 'from', fromPos.y, toPos.y);
  const toSide = endpointSide(toType, 'to', toPos.y, fromPos.y);
  const fy = fromSide === 'bottom' ? fb.y + fb.h : fb.y;
  const toBoundary = toSide === 'top' ? tb.y : tb.y + tb.h;
  const channelY = edgeChannelY(fy, toSide, toBoundary);

  let chipX: number;
  if (Math.abs(fromX - toX) < 2) {
    chipX = fromX;
  } else if (fromType !== 'process') {
    chipX = fromX; // store/external source (a read) — bias to the source end
  } else if (toType !== 'process') {
    chipX = toX; // store/external target (a write) — bias to the target end
  } else {
    chipX = (fromX + toX) / 2; // process → process
  }

  return { x: chipX, y: channelY };
}

/**
 * elkChannelChip — the chip anchor for an ELK-routed edge (CP4c): the
 * inter-band CHANNEL point, y midway between the source-bottom and
 * target-top (whichever is "upper"/"lower" in screen coordinates) with x
 * interpolated off the routed polyline at that y. The route midpoint lands
 * on a node; the channel point lands between them.
 */
export function elkChannelChip(
  fromPos: NodePos, fromType: string, fromLabel: string | StackSizeInfo | undefined,
  toPos: NodePos, toType: string, toLabel: string | StackSizeInfo | undefined,
  elkPts: Pt[],
): NodePos {
  const fb = nodeBounds(fromPos, fromType, fromLabel);
  const tb = nodeBounds(toPos, toType, toLabel);
  // upper = whichever box has the smaller center-y; lower = the other.
  const upperBottom = fb.cy <= tb.cy ? fb.y + fb.h : tb.y + tb.h;
  const lowerTop    = fb.cy <= tb.cy ? tb.y : fb.y;
  const channelY = (upperBottom + lowerTop) / 2;

  // Find the route's x at channelY by walking segments and interpolating on
  // the segment that spans channelY. Fall back to nearest point if none
  // spans it (guards against routes that don't cross the channel).
  let channelX: number = elkPts[0]?.[0] ?? fromPos.x;
  let foundSpan = false;
  for (let i = 1; i < elkPts.length; i++) {
    const prev = elkPts[i - 1];
    const curr = elkPts[i];
    if (prev === undefined || curr === undefined) continue;
    const [ax, ay] = prev;
    const [bx, by] = curr;
    const minY = Math.min(ay, by);
    const maxY = Math.max(ay, by);
    if (channelY >= minY && channelY <= maxY) {
      const span = by - ay;
      const t = span === 0 ? 0 : (channelY - ay) / span;
      channelX = ax + t * (bx - ax);
      foundSpan = true;
      break;
    }
  }
  if (!foundSpan) {
    let nearestDist = Infinity;
    for (const pt of elkPts) {
      const d = Math.abs(pt[1] - channelY);
      if (d < nearestDist) { nearestDist = d; channelX = pt[0]; }
    }
  }

  return { x: channelX, y: channelY };
}

// ── Sub-components ───────────────────────────────────────────────────────────

const UNEXPLAINED_GLOW_PAD = GLOW_SPREAD + 2;

/** Drawn behind a node: a blurred glow in the change color, over a wider red layer when no note covers it. */
function ChangeGlow({ mark, box }: { mark: ChangeMark; box: { x: number; y: number; w: number; h: number } }) {
  const layer = (className: string, pad: number) => (
    <rect
      className={className} filter="url(#flow-change-glow)"
      x={box.x - pad} y={box.y - pad} width={box.w + pad * 2} height={box.h + pad * 2} rx={pad + 4}
    />
  );
  return (
    <g className="flow-glow" pointerEvents="none">
      {mark.unexplained && layer('flow-glow-unexplained', UNEXPLAINED_GLOW_PAD)}
      {layer('flow-glow-kind', GLOW_SPREAD)}
    </g>
  );
}

// Radius of the ⓘ "open docs" badge drawn on every node.
const INFO_R = 7;

/**
 * A small ⓘ badge that opens the node's documentation dialog. Its pointerdown
 * stops propagation so it never starts a node drag or a sub-DFD drill — the
 * badge is a dedicated affordance, separate from the node body's click.
 *
 * Drawn as the Unicode ⓘ glyph (U+24D8), matching the app's icon convention
 * (the FAB / theme / nav chrome are all single glyphs — no icon library). A
 * dark backing disc keeps the glyph legible on the saturated process / external
 * fills, the same way the process number badge backs its text.
 */
function InfoBadge({ cx, cy, color, c, onOpen }: {
  cx: number; cy: number; color: string; c: FlowPalette; onOpen?: () => void;
}) {
  if (!onOpen) return null;
  return (
    <g
      data-ignatius="flow-info"
      style={{ cursor: 'pointer' }}
      onPointerDown={e => { e.stopPropagation(); e.preventDefault(); onOpen(); }}
    >
      {/* Generous transparent hit target around the glyph. */}
      <circle cx={cx} cy={cy} r={INFO_R + 4} fill="transparent" />
      {/* Backing disc for contrast against any node fill. */}
      <circle cx={cx} cy={cy} r={INFO_R - 0.5} fill={c.canvas} />
      <text
        x={cx} y={cy + 5.6} fill={color}
        fontSize={16.5} textAnchor="middle"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >{'ⓘ'}</text>
    </g>
  );
}

function ProcessNode({
  id, label, pos, num, hasSubDfd, c, onOpenDoc,
}: {
  id: string; label: string; pos: NodePos; num: string;
  hasSubDfd: boolean; c: FlowPalette; onOpenDoc?: () => void;
}) {
  // #5: the box sizes to the wrapped label via the shared pure helper. The same
  // helper drives ELK's nodeSize, so the rect drawn here is exactly the box ELK
  // laid out — short names floor at PROC_MIN (unchanged look), long names grow.
  const { lines, width: w, height: h } = processNodeSize(label);
  const x = pos.x - w / 2;
  const y = pos.y - h / 2;

  const badgeCx = x + BADGE_R + 10;
  const badgeCy = y + BADGE_R + 10;

  // Text sits in the area right of the badge, horizontally centered there.
  const textAreaX = badgeCx + BADGE_R + 4;
  const textAreaW = (x + w) - textAreaX;
  const textCenterX = textAreaX + textAreaW / 2;

  // Vertically center the line block in the box.
  const lineH = PROC_LINE_H;
  const totalTextH = lines.length * lineH;
  const textStartY = pos.y - totalTextH / 2 + lineH / 2;

  return (
    <g
      data-node-type="process"
      data-node-id={id}
      data-has-sub-dfd={hasSubDfd ? 'true' : undefined}
      style={{ cursor: hasSubDfd ? 'pointer' : 'move' }}
    >
      {/* Stacked-card elevation: two offset rects behind the main shape signal
          drill-down. Rendered before the main rect so they sit under it. The
          offsets are purely decorative — nodeBounds() uses the same processNodeSize
          box this rect draws, so edge anchoring stays in sync (CP6 invariant). */}
      {hasSubDfd && (
        <>
          <rect
            x={x + 8} y={y + 8} width={w} height={h} rx={PROC_RX}
            fill={c.procElevation} stroke={c.procBorder} strokeWidth={1}
            opacity={0.6}
          />
          <rect
            x={x + 4} y={y + 4} width={w} height={h} rx={PROC_RX}
            fill={c.procElevation} stroke={c.procBorder} strokeWidth={1.2}
            opacity={0.8}
          />
        </>
      )}
      <rect
        x={x} y={y} width={w} height={h} rx={PROC_RX}
        fill={c.procFill} stroke={c.procBorder} strokeWidth={1.6}
      />
      <circle cx={badgeCx} cy={badgeCy} r={BADGE_R} fill={c.canvas} stroke={c.procBorder} strokeWidth={1.3} />
      <text x={badgeCx} y={badgeCy + 4} fill={c.procText} fontSize={11} fontWeight={700} textAnchor="middle">{num}</text>
      {lines.map((line, i) => (
        <text
          key={i}
          x={textCenterX}
          y={textStartY + i * lineH}
          fill={c.procText}
          fontSize={11.5}
          fontWeight={600}
          textAnchor="middle"
        >
          {line}
        </text>
      ))}
      {hasSubDfd && (
        <text x={x + w - 10} y={y + h - 6} fill={c.procBorder} fontSize={12} textAnchor="middle">⤵</text>
      )}
      <InfoBadge cx={x + w - INFO_R - 5} cy={y + INFO_R + 5} color={c.procBorder} c={c} onOpen={onOpenDoc} />
    </g>
  );
}

function ExternalNode({ label, pos, c, kindColors, onOpenDoc }: {
  label: string; pos: NodePos; c: FlowPalette;
  /** When the external carries a `kind:`, override its fill/border/text. Absent → conventional green. */
  kindColors?: FlowKindEntry;
  onOpenDoc?: () => void;
}) {
  const x = pos.x - EXT_W / 2;
  const y = pos.y - EXT_H / 2;
  const fill = kindColors ? kindColors.bg : c.extFill;
  const stroke = kindColors ? kindColors.border : c.extBorder;
  const textFill = kindColors ? kindColors.fg : c.extText;

  return (
    <g data-node-type="external" style={{ cursor: 'move' }}>
      <rect x={x} y={y} width={EXT_W} height={EXT_H} rx={EXT_RX}
        fill={fill} stroke={stroke} strokeWidth={1.4} />
      <text x={pos.x} y={pos.y + 4} fill={textFill} fontSize={12.5} fontWeight={600} textAnchor="middle">
        {label}
      </text>
      <InfoBadge cx={x + EXT_W - INFO_R - 5} cy={y + INFO_R + 5} color={stroke} c={c} onOpen={onOpenDoc} />
    </g>
  );
}

type CopyViewport = { left: number; right: number };

function FlowStoreCopy({ name, left, right, y, pixelsPerUnit, copyViewport }: {
  name: string; left: number; right: number; y: number; pixelsPerUnit: number; copyViewport: CopyViewport;
}) {
  const px = 1 / pixelsPerUnit;
  const x = left - 19 * px >= copyViewport.left ? left - 19 * px
    : right + 19 * px <= copyViewport.right ? right - px
    : Math.max(left, copyViewport.left);
  return (
    <g className="flow-schema-copy" transform={`translate(${x},${y - 10 * px}) scale(${px})`}>
      <foreignObject width={20} height={20}>
        <CopySchemaName name={name} kind="table" />
      </foreignObject>
    </g>
  );
}

function StoreNode({
  storeKind, storeNum, storeName, tableName, pixelsPerUnit, copyViewport, pos, duplicated, c, kindColors, onOpenDoc,
}: {
  storeKind: FlowStoreKind; storeNum: number; storeName: string; pos: NodePos; duplicated: boolean; c: FlowPalette;
  tableName?: string;
  pixelsPerUnit: number;
  copyViewport: CopyViewport;
  /** Kind-specific colors for this store. */
  kindColors?: FlowKindEntry;
  onOpenDoc?: () => void;
}) {
  const sw = storeWidth(storeName);
  const x = pos.x - sw / 2;
  const y = pos.y - STORE_H / 2;
  const bodyX = x + STORE_CAP_W;
  const bodyW = sw - STORE_CAP_W;
  const capLabel = storeCapLabel(storeKind, storeNum);
  const strokeW = STORE_STROKE_W;
  const rightX = x + sw;
  const fill = kindColors ? kindColors.bg : c.storeFill;
  const stroke = kindColors ? kindColors.border : c.storeBorder;
  const textFill = kindColors ? kindColors.fg : c.storeText;

  return (
    <g data-node-type="store" className={tableName ? 'flow-schema-name' : undefined} style={{ cursor: 'move' }}>
      <rect x={bodyX} y={y} width={bodyW} height={STORE_H} fill={fill} />
      <rect x={x} y={y} width={STORE_CAP_W} height={STORE_H}
        fill={fill} stroke={stroke} strokeWidth={strokeW} />
      <path
        d={`M${x},${y} H${rightX} M${x},${y} V${y + STORE_H} H${rightX}`}
        fill="none" stroke={stroke} strokeWidth={strokeW}
      />
      {/* Duplicate-store marker: a thicker left border (canonical DFD notation
          for a store drawn more than once) painted in the border colour, so it
          reads as a doubled edge rather than carving a sub-cell — the cap
          keeps the same fixed width as a single store's. Inset to the border's
          *outer* edge (strokeW/2 beyond the box) so it bleeds like the border. */}
      {duplicated && (
        <rect
          data-ignatius="dup-marker"
          x={x - strokeW / 2} y={y - strokeW / 2}
          width={3 + strokeW / 2} height={STORE_H + strokeW}
          fill={stroke}
        />
      )}
      <line x1={bodyX} y1={y} x2={bodyX} y2={y + STORE_H} stroke={stroke} strokeWidth={strokeW} />
      <text
        x={x + STORE_CAP_W / 2} y={y + STORE_H / 2 + 4}
        fill={textFill} fontSize={11} fontWeight={700} textAnchor="middle"
      >
        {capLabel}
      </text>
      <text
        x={bodyX + 6} y={y + STORE_H / 2 + 4}
        fill={textFill} fontSize={11.5} textAnchor="start"
      >
        {storeName}
      </text>
      {/* Badge sits inside the body at the right edge (a slot reserved by
          STORE_INFO_PAD), vertically centred — on the store's own fill so the
          click always lands, and visibly part of the container. */}
      <InfoBadge cx={rightX - INFO_R - 4} cy={pos.y} color={stroke} c={c} onOpen={onOpenDoc} />
      {tableName && <FlowStoreCopy name={tableName} left={x} right={rightX} y={pos.y} pixelsPerUnit={pixelsPerUnit} copyViewport={copyViewport} />}
    </g>
  );
}

// Down-right offset (px) of the "more inside" marker's nearer (middle) copy —
// the further (back) copy sits at STACK_ROW_PEEK_GAP.
const PEEK_MID_OFFSET = STACK_ROW_PEEK_GAP / 2;

/**
 * A stack node: one open-ended Gane-Sarson box (same left cap-bar / open-right
 * shape as StoreNode) whose rows are all drawn — one row per `node.rows`
 * entry, each STORE_ROW_H tall, so a one-row stack matches a plain store's
 * drawn height exactly (see stackNodeSize). A store row shows its own
 * kind-specific numbered cap; a cluster/subtype row shows `C` and a group row
 * `G` (both unnumbered), plus the row label and a `(N)` count. A grouped row
 * also gets the "more inside" affordance a process with a sub-DFD uses — the
 * hand-drawn stacked-paper-store convention: the row's own bottom edge closed
 * across the full width, then two sheets behind it, each showing only what a
 * sheet behind would show past the front box's own edges — a stair-stepped
 * slice of its left edge, its bottom edge (extended right by the sheet's own
 * offset), and a short mark at the top-right where its top edge pokes out —
 * never a full left edge or cap divider, and never above the row's own top.
 * Drawn in the space stackRowLayout reserves after the row so nothing bleeds
 * into the next.
 */
function StackNode({
  node, pos, c, kindPalette, onOpenDoc, suppressDuplicateMarker = false, pixelsPerUnit, copyViewport,
}: {
  node: StackNodeData; pos: NodePos; c: FlowPalette;
  pixelsPerUnit: number;
  copyViewport: CopyViewport;
  /** Full palette: every visible row resolves its own store kind independently. */
  kindPalette?: Record<FlowKindKey, FlowKindEntry>;
  onOpenDoc?: () => void;
  /** True in the per-process view, where a shared store repeats in every
   *  process's stack by design — the duplicate marker would cover nearly
   *  every row and stop marking anything exceptional. */
  suppressDuplicateMarker?: boolean;
}) {
  // Top is anchored to the OFFICIAL (ELK-facing) height, matching nodeBounds
  // exactly — a grouped row's peek gap is bottom padding on the drawn box
  // (see stackNodeSize), so the box extends further down than nodeBounds
  // reports rather than shifting its top or its center.
  const { width: w, height: officialH } = stackNodeSize(node.members, node.rows);
  const { offsets: rowOffsets, height: h } = stackRowLayout(node.rows);
  const x = pos.x - w / 2;
  const y = pos.y - officialH / 2;
  const rightX = x + w;
  const bodyX = x + STORE_CAP_W;
  const strokeW = STORE_STROKE_W;
  const membersById = new Map(node.members.map(m => [m.storeId, m]));
  const colorsForRow = (row: StackRow) => {
    // Cluster/subtype/group rows represent db entities; only concrete store
    // rows can carry a non-db kind.
    const kind = row.kind === 'store' ? row.storeKind : 'db';
    const colors = kindPalette?.[kind];
    return {
      fill: colors?.bg ?? c.storeFill,
      stroke: colors?.border ?? c.storeBorder,
      text: colors?.fg ?? c.storeText,
    };
  };
  const firstRowStroke = node.rows[0] ? colorsForRow(node.rows[0]).stroke : c.storeBorder;

  return (
    <g data-node-type="stack" style={{ cursor: 'pointer' }}>
      {/* Each row owns its fill. A cache/file/etc. cannot recolor sibling rows. */}
      {node.rows.map((row, i) => {
        const rowTop = y + rowOffsets[i]!;
        const { fill } = colorsForRow(row);
        return (
          <g key={`fill-${i}`} data-flow-store-fill={row.kind === 'store' ? row.storeId : undefined}>
            {row.kind !== 'store' && [STACK_ROW_PEEK_GAP, PEEK_MID_OFFSET].map(offset => (
              <rect key={offset} x={x + offset} y={rowTop + offset} width={w} height={STORE_ROW_H} fill={fill} />
            ))}
            <rect x={x} y={rowTop} width={w} height={STORE_ROW_H} fill={fill} />
          </g>
        );
      })}

      {/* Row-colored borders. The lower row owns a shared divider. */}
      {node.rows.map((row, i) => {
        const rowTop = y + rowOffsets[i]!;
        const rowBottom = rowTop + STORE_ROW_H;
        const { stroke } = colorsForRow(row);
        return (
          <g key={`border-${i}`}>
            <line x1={x} y1={rowTop} x2={rightX} y2={rowTop} stroke={stroke} strokeWidth={strokeW} />
            <line x1={x} y1={rowTop} x2={x} y2={rowBottom} stroke={stroke} strokeWidth={strokeW} />
            <line x1={bodyX} y1={rowTop} x2={bodyX} y2={rowBottom} stroke={stroke} strokeWidth={strokeW} />
          </g>
        );
      })}
      {node.rows[node.rows.length - 1]?.kind === 'store' && (() => {
        const lastRow = node.rows[node.rows.length - 1]!;
        const { stroke } = colorsForRow(lastRow);
        return <line x1={x} y1={y + h} x2={rightX} y2={y + h} stroke={stroke} strokeWidth={strokeW} />;
      })()}

      {/* Grouped rows retain the stacked-paper "more inside" marker. */}
      {node.rows.map((row, i) => {
        if (row.kind === 'store') return null;
        const rowTop = y + rowOffsets[i]!;
        const rowBottom = rowTop + STORE_ROW_H;
        const offsets = [PEEK_MID_OFFSET, STACK_ROW_PEEK_GAP];
        const { stroke } = colorsForRow(row);
        return (
          <g key={`peek-${i}`}>
            <line x1={x} y1={rowBottom} x2={rightX} y2={rowBottom} stroke={stroke} strokeWidth={strokeW} />
            {offsets.map((offset, sheetIdx) => {
              const prevOffset = sheetIdx === 0 ? 0 : offsets[sheetIdx - 1]!;
              return (
                <g key={offset}>
                  <line x1={x + offset} y1={rowBottom + prevOffset} x2={x + offset} y2={rowBottom + offset} stroke={stroke} strokeWidth={strokeW} />
                  <line x1={x + offset} y1={rowBottom + offset} x2={rightX + offset} y2={rowBottom + offset} stroke={stroke} strokeWidth={strokeW} />
                  <line x1={rightX} y1={rowTop + offset} x2={rightX + offset} y2={rowTop + offset} stroke={stroke} strokeWidth={strokeW} />
                </g>
              );
            })}
          </g>
        );
      })}

      {node.rows.map((row, i) => {
        const rowY = y + rowOffsets[i]!;
        const rowMidY = rowY + STORE_ROW_H / 2 + 4;
        const capLabel = row.kind === 'store' ? storeCapLabel(row.storeKind, row.storeNum) : row.cap;
        const bodyLabel = row.kind === 'store' ? row.displayName : `${row.label} (${row.count})`;
        const duplicated = !suppressDuplicateMarker && row.kind === 'store' && (membersById.get(row.storeId)?.duplicated ?? false);
        const { stroke, text } = colorsForRow(row);
        const tableName = row.kind === 'store' && row.storeKind === 'db' ? row.storeId.slice('db:'.length) : undefined;

        return (
          <g key={i} className={tableName ? 'flow-schema-name' : undefined} data-flow-store-row={row.kind === 'store' ? row.storeId : undefined}>
            {tableName && <rect x={x} y={rowY} width={w} height={STORE_ROW_H} fill="transparent" />}
            {duplicated && (
              <rect
                data-ignatius="dup-marker"
                x={x - strokeW / 2} y={rowY - strokeW / 2}
                width={3 + strokeW / 2} height={STORE_ROW_H + strokeW}
                fill={stroke}
              />
            )}
            <text x={x + STORE_CAP_W / 2} y={rowMidY} fill={text} fontSize={11} fontWeight={700} textAnchor="middle">
              {capLabel}
            </text>
            <text x={bodyX + 6} y={rowMidY} fill={text} fontSize={11.5} textAnchor="start">
              {bodyLabel}
            </text>
            {tableName && <FlowStoreCopy name={tableName} left={x} right={rightX} y={rowMidY - 4} pixelsPerUnit={pixelsPerUnit} copyViewport={copyViewport} />}
          </g>
        );
      })}

      {/* Badge centered on the first row, matching StoreNode's vertical centering. */}
      <InfoBadge cx={rightX - INFO_R - 4} cy={y + STORE_ROW_H / 2} color={firstRowStroke} c={c} onOpen={onOpenDoc} />
    </g>
  );
}

// All data flows render identically (solid arrow). Read vs write is conveyed by
// arrow direction — store→process is a read, process→store a write — per
// canonical SSADM/Gane-Sarson notation, not by line style or colour. Paths and
// chips render as two separate layers (all paths under the nodes, all chips
// above everything) so a line never draws over another edge's label.

/** The marks a drawn arrow can carry; removed arrows are not drawn. */
const CHANGE_MARKS: ChangeMark[] = [
  { change: 'added', unexplained: false },
  { change: 'added', unexplained: true },
  { change: 'changed', unexplained: false },
  { change: 'changed', unexplained: true },
];

function changeMarkerId(mark: ChangeMark): string {
  return `arrow-${mark.change}${mark.unexplained ? '-unexplained' : ''}`;
}

function changeLineClass(base: string, change: ChangeMark): string {
  return `${base} ${base}--${change.change}${change.unexplained ? ` ${base}--unexplained` : ''}`;
}

function EdgePath({
  d, label, hasHiddenLabel, opacity, highlighted, animate, c, onHoverChange, change,
}: {
  d: string;
  /** Set when an arrow this edge draws changed since the last approval. */
  change?: ChangeMark;
  label: string;
  /** When true, the label is too long for an inline chip — it is on-demand only. */
  hasHiddenLabel: boolean;
  opacity: number;
  highlighted: boolean;
  animate: boolean;
  c: FlowPalette;
  onHoverChange: (entering: boolean, clientX?: number, clientY?: number) => void;
}) {
  return (
    <g
      opacity={opacity}
      style={animate ? { transition: 'opacity 0.12s' } : undefined}
      onPointerEnter={e => onHoverChange(true, e.clientX, e.clientY)}
      onPointerLeave={() => onHoverChange(false)}
      onPointerMove={e => onHoverChange(true, e.clientX, e.clientY)}
      // data-contract is present on ALL labelled edges so the contract text is
      // reachable via the DOM for on-demand hover/click disclosure.
      data-contract={label || undefined}
      data-contract-type={hasHiddenLabel ? 'hidden' : 'inline'}
      data-change={change?.change}
      data-unexplained={change?.unexplained ? 'true' : undefined}
    >
      {/* Background-coloured casing drawn under the line. Edge groups render in
          order, so where a later edge crosses an earlier one this halo masks the
          line beneath — giving an over/under read at crossings. ~3px each side. */}
      <path
        d={d} fill="none"
        stroke={c.canvas}
        strokeWidth={(highlighted ? EDGE_SW + 1 : EDGE_SW) + 6}
        strokeLinecap="round"
      />
      {/* A changed line pulses from its own color (`color`, read as currentColor) to the change color; see .flow-edge-line. */}
      <path
        d={d} fill="none"
        stroke={highlighted ? EDGE_HIGHLIGHT : c.edge}
        color={c.edge}
        className={change && !highlighted ? changeLineClass('flow-edge-line', change) : undefined}
        strokeWidth={highlighted ? EDGE_SW + 1 : EDGE_SW}
        markerEnd={highlighted ? 'url(#arrowHi)' : change ? `url(#${changeMarkerId(change)})` : 'url(#arrow)'}
      />
      {/* Transparent wide stroke so the thin line is easy to hover. */}
      <path d={d} fill="none" stroke="transparent" strokeWidth={12} style={{ pointerEvents: 'stroke' }} />
    </g>
  );
}

/** Box dimensions of a multi-line chip. */
export function chipDims(lines: string[]): { w: number; h: number } {
  return {
    w: Math.max(...lines.map(l => measureText(l, CHIP_FONT)), 40),
    h: chipHeight(lines),
  };
}

/** A data-flow label, one column per line, centred on `pos`. Draggable: it
 *  slides along its edge path via `onPointerDown`. Hovering it focuses its edge. */
function EdgeChip({
  pos, lines, change, opacity, animate, c, onPointerDown, onHoverChange,
}: {
  pos: NodePos;
  lines: string[];
  /** The edge's change; the chip border pulses with the line. */
  change?: ChangeMark;
  opacity: number;
  animate: boolean;
  c: FlowPalette;
  onPointerDown: (e: React.PointerEvent<SVGGElement>) => void;
  onHoverChange: (entering: boolean, clientX?: number, clientY?: number) => void;
}) {
  const { w: chipW, h: chipH } = chipDims(lines);
  const topY = pos.y - chipH / 2;
  return (
    <g
      data-ignatius="flow-chip"
      opacity={opacity}
      style={{ cursor: 'grab', userSelect: 'none', WebkitUserSelect: 'none', transition: animate ? 'opacity 0.12s' : undefined }}
      onPointerDown={onPointerDown}
      onPointerEnter={e => onHoverChange(true, e.clientX, e.clientY)}
      onPointerLeave={() => onHoverChange(false)}
      onPointerMove={e => onHoverChange(true, e.clientX, e.clientY)}
    >
      <rect
        x={pos.x - chipW / 2} y={topY}
        width={chipW} height={chipH} rx={CHIP_RX}
        fill={c.chipBg} stroke={c.border} color={c.border}
        className={change ? changeLineClass('flow-chip-box', change) : undefined}
      />
      {lines.map((line, i) => (
        <text
          key={i}
          x={pos.x} y={topY + CHIP_PAD_Y + CHIP_LINE_H * i + CHIP_LINE_H / 2 + CHIP_FONT * 0.34}
          fill={c.text} fontSize={CHIP_FONT} textAnchor="middle"
        >
          {line}
        </text>
      ))}
    </g>
  );
}

const TOOLTIP_OFFSET_X = 16;
const TOOLTIP_OFFSET_Y = 12;
const TOOLTIP_W_ESTIMATE = 220;

function tooltipPlacement(pointerX: number, pointerY: number): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  let left = pointerX + TOOLTIP_OFFSET_X;
  let top = pointerY + TOOLTIP_OFFSET_Y;
  if (left + TOOLTIP_W_ESTIMATE > vw) left = pointerX - TOOLTIP_W_ESTIMATE - TOOLTIP_OFFSET_X;
  if (top + 40 > vh) top = pointerY - 40 - TOOLTIP_OFFSET_Y;
  return { left, top };
}

// ── Main component ────────────────────────────────────────────────────────────

export type ElkPositionMap = Record<string, { x: number; y: number }>;

export type FlowDiagramSvgProps = {
  diagram: FlowDiagram;
  /** Current app theme. Selects the flow palette — 'dark' (default) or 'light'. */
  themeMode?: 'dark' | 'light';
  /** Resolved per-kind color palette for the current mode. When provided, stores
   *  and externals are colored by their `kind` rather than the uniform palette fill. */
  kindPalette?: Record<FlowKindKey, FlowKindEntry>;
  onDrill?: (processId: string) => void;
  /** Called with a node's canonical doc token (`proc:id` / `ext:Name` / `kind:name`)
   *  when the user clicks its ⓘ badge — opens the documentation dialog. */
  onOpenDoc?: (docToken: string) => void;
  /** Called with the aggregated raw edges (one for a plain store, one per
   *  member for a stack) and the source/target node labels (the same text
   *  the hover tooltip header shows) when the user clicks (no drag) a chip
   *  whose edge carries data — opens EdgeContractDialog. */
  onOpenContract?: (edges: FlowEdgeModel[], sourceLabel: string, targetLabel: string) => void;
  /** Called with a stack node, the labels of every process whose edge feeds
   *  it (dotted-number + label, e.g. "1.2 Process Two"), and a process id →
   *  label lookup (for an adjacency stack's reader/writer links) when the
   *  user clicks (no drag) anywhere on a stack, or its ⓘ badge — opens
   *  StackDialog. */
  onOpenStack?: (node: StackNodeData, feederProcessLabels: string[], processLabelById: ReadonlyMap<string, string>) => void;
  onReady?: () => void;
  /**
   * View/collapse-level/grouping opts passed straight through to buildFlowData
   * — must match whatever computeElkLayout(diagram, opts) was called with so
   * elkPositions/elkEdgeRoutes key against the same node/edge id set this
   * component builds. Omitting it keeps today's per-store rendering.
   */
  flowDataOpts?: BuildFlowDataOpts;
  /**
   * ELK-computed node positions, keyed by node id (from computeElkLayout).
   * When provided, this is the primary layout source — overrides the synchronous
   * banded positions from computeFlowLayout. savedPositions drag overrides still
   * win over both ELK positions and banded positions (same priority as before).
   * Shape is a plain Record (not Map) matching ElkLayoutResult.positions.
   */
  elkPositions?: ElkPositionMap;
  /**
   * ELK-routed edge geometry, keyed by edge id (from computeElkLayout).
   * Each entry is the full routed polyline: [startPoint, ...bendPoints, endPoint].
   * When provided for an edge, the renderer draws the ELK polyline instead of
   * self-routing via orthogonalPath — but ONLY when neither of the edge's
   * endpoints has been dragged off its ELK base position. If a node is dragged,
   * edges touching it revert to orthogonalPath (the live drag-time router).
   * Absent or undefined: orthogonalPath is used for all edges (no regression).
   */
  elkEdgeRoutes?: Record<string, Array<{ x: number; y: number }>>;
  /** Pre-loaded positions from persistence; overrides computed banded layout */
  savedPositions?: PositionMap;
  /** Fingerprint key for this diagram, used to scope saves */
  layoutKey?: string;
  /** Called after a drag-end with the complete updated position map */
  onPositionsChange?: (positions: PositionMap) => void;
  /** Called whenever pan, zoom, or node positions change (for minimap) */
  onViewChange?: (data: MinimapData) => void;
  /**
   * Called once on mount with a `panTo(worldX, worldY)` function so external
   * callers (e.g. the minimap) can pan the main viewport without a ref.
   * Called with null on unmount to clear the registration.
   */
  onRegisterPanTo?: (fn: ((worldX: number, worldY: number) => void) | null) => void;
  /**
   * Called whenever the scale changes (wheel, zoom-control buttons, reset).
   * Used by the app-level ZoomControl readout to stay in sync.
   *
   * `scale` is the inner-<g> transform factor (1 = fit-to-container, since the
   * viewBox = world content box). `fitScale` is the on-screen pixels-per-world-
   * unit at scale===1 — i.e. the viewBox→container ratio (#3 viewer-ux-polish).
   * The true on-screen zoom is `scale × fitScale`; the readout reports that so
   * 100% = native 1:1 regardless of model size. `setPercent` inverts via fitScale.
   */
  onZoomChange?: (scale: number, fitScale: number) => void;
  /**
   * Called once on mount with zoom/pan imperative operations, and with null
   * on unmount. Allows app-level ZoomControl handlers to drive the SVG zoom
   * without coupling the component to the control. `panBy` takes a
   * viewport-movement delta in screen px (keyboard arrow-key scrolling).
   */
  onRegisterZoomControl?: (ctrl: {
    zoomTo(scale: number): void;
    resetFit(): void;
    panBy(dxPx: number, dyPx: number): void;
  } | null) => void;
  /**
   * Match-set for graph-flow-search CP3: base tokens (role-split --src/--snk/
   * --read/--write suffixes stripped, see baseToken) that stay at full opacity
   * when no hover is active. null = no active search (no dimming from this
   * source). A pointer hover always wins over search dimming while it's active.
   */
  searchTokens?: ReadonlySet<string> | null;
  /** Change-review marks keyed by base token. null = no highlights. */
  changeMarks?: ReadonlyMap<string, ChangeMark> | null;
  /** Change-review marks keyed by data flow name (`<from> -> <to>`). null = no highlights. */
  edgeChangeMarks?: ReadonlyMap<string, ChangeMark> | null;
};

export function FlowDiagramSvg({
  diagram,
  themeMode = 'dark',
  kindPalette,
  onDrill,
  onOpenDoc,
  onOpenContract,
  onOpenStack,
  onReady,
  flowDataOpts,
  elkPositions,
  elkEdgeRoutes,
  savedPositions,
  onPositionsChange,
  onViewChange,
  onRegisterPanTo,
  onZoomChange,
  onRegisterZoomControl,
  searchTokens = null,
  changeMarks = null,
  edgeChangeMarks = null,
}: FlowDiagramSvgProps) {
  // Select palette based on current theme.
  const c = themeMode === 'light' ? LIGHT_PALETTE : DARK_PALETTE;

  // Memoized: every hover and drag re-renders this component, and rebuilding
  // the node/edge model each time is what made hovering a large DFD stall.
  const { nodes, edges, positions: bandedPositions } = useMemo(
    () => buildFlowData(diagram, flowDataOpts),
    [diagram, flowDataOpts],
  );
  const animate = animationsAllowed(nodes.length + edges.length);

  // In the per-process view, a shared store repeats in every process's own
  // stack by design — nearly every row would carry the duplicate marker, so
  // it no longer marks anything exceptional. Drawing is suppressed here; the
  // underlying `duplicated` data flag is untouched (still read in the
  // connected view, where a duplicate remains the exception).
  const suppressDuplicateMarker = flowDataOpts?.view === 'per-process';

  // Build a quick lookup: nodeId → node metadata. Memoized so it only
  // rebuilds when the diagram (and thus `nodes`) changes, not every render.
  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);

  // A node's display label for a tooltip/dialog header — a stack node reads
  // the way its own dialog title does (stackNodeTitle), everything else its
  // plain `label`. Shared by the hover tooltip and the click-to-contract-dialog
  // handler so both name a stack edge's endpoints identically.
  const endpointLabel = (id: string): string => {
    const n = nodeById.get(id);
    if (!n) return '';
    return n.nodeType === 'stack' ? stackNodeTitle(n) : n.label;
  };

  // kind:name → displayName, for the stack-edge tooltip's per-member lines.
  const storeDisplayNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of diagram.storeRefs) m.set(`${s.kind}:${s.name}`, s.displayName);
    return m;
  }, [diagram]);

  // Position source priority (highest → lowest):
  //   1. savedPositions drag overrides (user dragged a node — always wins)
  //   2. elkPositions (ELK-computed via computeElkLayout, when wired in FlowsView)
  //   3. bandedPositions (synchronous fallback from computeFlowLayout)
  //
  // When elkPositions is provided, it replaces bandedPositions as the base.
  // savedPositions always overrides whichever base is active, as before.
  const basePositions: Map<string, NodePos> = elkPositions !== undefined
    ? new Map(Object.entries(elkPositions))
    : new Map(bandedPositions);

  // Merge base positions with any saved drag overrides. savedPositions holds node
  // positions keyed by node id, and dragged-label positions keyed `chip:<edgeId>`.
  const initialPositions: Map<string, NodePos> = new Map(basePositions);
  const initialChipOverrides = new Map<string, NodePos>();
  if (savedPositions) {
    for (const [id, saved] of Object.entries(savedPositions)) {
      if (id.startsWith('chip:')) {
        initialChipOverrides.set(id.slice('chip:'.length), { x: saved.x, y: saved.y });
      } else if (initialPositions.has(id)) {
        initialPositions.set(id, { x: saved.x, y: saved.y });
      }
    }
  }

  // ── State ────────────────────────────────────────────────────────────────

  // Node positions (world space). Mutable during drag; triggers re-render on change.
  const [positions, setPositions] = useState<Map<string, NodePos>>(initialPositions);
  // User-dragged label positions, keyed by edge id (slid along the edge path).
  const [chipOverrides, setChipOverrides] = useState<Map<string, NodePos>>(initialChipOverrides);
  // Mirror of chipOverrides for the debounced save (avoids a stale closure).
  const chipOverridesRef = useRef(chipOverrides);
  useEffect(() => { chipOverridesRef.current = chipOverrides; }, [chipOverrides]);

  // Hover focus: dim everything except the hovered node/edge and what it connects
  // to. `kind` distinguishes a node id from an edge id.
  const [hover, setHover] = useState<{ kind: 'node' | 'edge'; id: string } | null>(null);
  // Edge whose label is being dragged — its line shows the bright highlight.
  const [draggingEdge, setDraggingEdge] = useState<string | null>(null);

  // HTML tooltip for edge hover: shows full dataLines content at pointer coords.
  // Appears when an edge hover settles; after that, pointer moves reposition the
  // element directly (tooltipRef) so following the pointer never re-renders the SVG.
  const [edgeTooltip, setEdgeTooltip] = useState<{ edgeId: string; x: number; y: number } | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  // Hover targets are `node:<id>` / `edge:<id>` keys. Crossing from an edge's
  // path layer to its chip layer (two separate <g> elements) reports the same
  // key, so the settled hover and its tooltip hold across the gap.
  const hoverIntent = useMemo(() => createHoverIntent(key => {
    if (key === null) {
      setHover(null);
      setEdgeTooltip(null);
      return;
    }
    const kind = key.startsWith('node:') ? 'node' : 'edge';
    const id = key.slice(kind.length + 1);
    setHover({ kind, id });
    setEdgeTooltip(kind === 'edge' ? { edgeId: id, ...pointerRef.current } : null);
  }), []);
  useEffect(() => () => hoverIntent.cancel(), [hoverIntent]);

  /** The authored arrows a drawn edge carries: a stack edge's members, else the one diagram edge its id indexes. */
  const flowEdgesOf = (edge: { id: string; memberEdges?: FlowEdgeModel[] }): FlowEdgeModel[] =>
    edge.memberEdges
      ?? (edge.id.startsWith('flow-edge-')
        ? [diagram.edges[Number(edge.id.slice('flow-edge-'.length))]].filter((r): r is FlowEdgeModel => r !== undefined)
        : []);

  const onEdgeHoverChange = (edgeId: string) => (entering: boolean, clientX?: number, clientY?: number) => {
    const key = `edge:${edgeId}`;
    if (clientX !== undefined && clientY !== undefined) {
      pointerRef.current = { x: clientX, y: clientY };
      const el = tooltipRef.current;
      if (el && hoverIntent.applied() === key) {
        const { left, top } = tooltipPlacement(clientX, clientY);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
      }
    }
    hoverIntent.set(entering ? key : null);
  };

  // Pan: world-space translate applied as CSS transform on the inner <g>.
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  // Zoom: scale factor
  const [scale, setScale] = useState(1);

  // SVG element ref — for getBoundingClientRect and coordinate transforms.
  const svgRef = useRef<SVGSVGElement>(null);

  // ── World bounding box (from all node positions + padding) ────────────────

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [id, pos] of positions) {
    const node = nodeById.get(id);
    if (!node) continue;
    const bounds = nodeBounds(pos, node.nodeType, sizingInfo(node));
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.w);
    maxY = Math.max(maxY, bounds.y + bounds.h);
  }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 400; maxY = 300; }

  const vbX = minX - PADDING;
  const vbY = minY - PADDING;
  const vbW = maxX - minX + PADDING * 2;
  const vbH = maxY - minY + PADDING * 2;

  // ── Minimap data emission ────────────────────────────────────────────────

  const emitViewChange = useCallback(() => {
    if (!onViewChange || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const svgW = rect.width || vbW;
    const svgH = rect.height || vbH;

    const worldBounds = { x: vbX, y: vbY, w: vbW, h: vbH };

    const nodeBoxes: MinimapData['nodeBoxes'] = [];
    for (const [id, pos] of positions) {
      const node = nodeById.get(id);
      if (!node) continue;
      const b = nodeBounds(pos, node.nodeType, sizingInfo(node));
      nodeBoxes.push({ x: b.x, y: b.y, w: b.w, h: b.h, type: node.nodeType });
    }

    onViewChange({ worldBounds, nodeBoxes, viewport: { tx, ty, scale, svgW, svgH } });
  }, [onViewChange, positions, tx, ty, scale, vbX, vbY, vbW, vbH]);

  // Emit minimap data whenever relevant state changes.
  useEffect(() => { emitViewChange(); }, [emitViewChange]);

  // ── Ready signal ─────────────────────────────────────────────────────────

  const readyRef = useRef(false);
  useEffect(() => {
    if (!readyRef.current) {
      readyRef.current = true;
      onReady?.();
    }
  }, []);

  // ── Minimap pan registration ──────────────────────────────────────────────

  // Expose a panTo(worldX, worldY) function so the minimap can drive pan.
  // When the user clicks world coords (worldX, worldY), we center the viewport
  // on that point by adjusting tx/ty in vb space:
  //   tx = (vbX + vbW/2) - worldX * scale
  //   ty = (vbY + vbH/2) - worldY * scale
  // We capture scale/tx/ty via refs so closures always have the latest values.
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const txRef = useRef(tx);
  txRef.current = tx;
  const tyRef = useRef(ty);
  tyRef.current = ty;

  useEffect(() => {
    if (!onRegisterPanTo) return;
    function panTo(worldX: number, worldY: number) {
      const s = scaleRef.current;
      setTx((vbX + vbW / 2) - worldX * s);
      setTy((vbY + vbH / 2) - worldY * s);
    }
    onRegisterPanTo(panTo);
    return () => { onRegisterPanTo(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterPanTo, vbX, vbY, vbW, vbH]);

  // ── Zoom control registration ─────────────────────────────────────────────

  // On-screen pixels-per-world-unit at internal scale 1 (the viewBox→container
  // ratio under the default xMidYMid-meet). The true zoom percent reported to
  // the readout is `scale × fitScale` (#3 viewer-ux-polish: 100% = native 1:1).
  const currentFitScale = useCallback(() => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return 1;
    return computeFitScale({ w: vbW, h: vbH }, { width: rect.width, height: rect.height });
  }, [vbW, vbH]);

  const [fitScale, setFitScale] = useState(1);
  const pixelsPerUnit = scale * fitScale;
  const copyViewport = { left: (vbX - tx) / scale, right: (vbX + vbW - tx) / scale };
  useEffect(() => {
    const measure = () => setFitScale(currentFitScale() || 1);
    measure();
    const el = svgRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentFitScale]);

  useEffect(() => {
    onZoomChange?.(scale, fitScale);
  }, [scale, fitScale, onZoomChange]);

  // ── Pinch-zoom page-zoom guard (viewer-ux-polish #4) ──────────────────────
  // Trackpad pinch arrives as a wheel event with ctrlKey===true. The browser's
  // default for ctrl+wheel is to PAGE-zoom, which scrolls the viewer chrome out
  // of view. The React synthetic onWheel below DOES zoom the canvas, but React
  // registers wheel listeners as PASSIVE at the root, so its preventDefault is
  // ignored — the page still zooms. A native NON-PASSIVE listener is required
  // to actually block the browser default. This guard only calls preventDefault
  // (the React onWheel still receives the event and performs the zoom).
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    function blockPageZoom(ev: WheelEvent) {
      if (ev.ctrlKey || ev.metaKey) ev.preventDefault();
    }
    el.addEventListener('wheel', blockPageZoom, { passive: false });
    return () => { el.removeEventListener('wheel', blockPageZoom); };
  }, []);

  // Expose imperative zoom operations so the app-level ZoomControl buttons can
  // drive the SVG zoom without the control knowing about SVG internals.
  // `zoomTo` zooms about the viewport center: adjust tx/ty so the center world
  // point stays fixed — same math as onWheel but targetted at vb center.
  useEffect(() => {
    if (!onRegisterZoomControl) return;
    function zoomTo(targetScale: number) {
      const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, targetScale));
      // Zoom about the vb center: keep the world point at the vb midpoint fixed.
      const centerVbX = vbX + vbW / 2;
      const centerVbY = vbY + vbH / 2;
      const s = scaleRef.current;
      const worldCenterX = (centerVbX - txRef.current) / s;
      const worldCenterY = (centerVbY - tyRef.current) / s;
      setTx(centerVbX - worldCenterX * clamped);
      setTy(centerVbY - worldCenterY * clamped);
      setScale(clamped);
    }
    function resetFit() {
      setTx(0);
      setTy(0);
      setScale(1);
    }
    function panBy(dxPx: number, dyPx: number) {
      // Screen px → vb units, same mapping as the pointer drag-pan above.
      const rect = svgRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) return;
      const vbDx = (dxPx / rect.width) * vbW;
      const vbDy = (dyPx / rect.height) * vbH;
      // (dxPx, dyPx) is the direction the VIEWPORT moves — the content
      // translate goes the opposite way.
      setTx(txRef.current - vbDx);
      setTy(tyRef.current - vbDy);
    }
    onRegisterZoomControl({ zoomTo, resetFit, panBy });
    return () => { onRegisterZoomControl(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterZoomControl, vbX, vbY, vbW, vbH]);

  // ── Interaction state (kept in refs, not state, to avoid re-renders) ──────

  // Pan gesture tracking
  const panActive = useRef(false);
  const panStart = useRef({ clientX: 0, clientY: 0, tx: 0, ty: 0 });

  // Drag gesture tracking
  const dragActive = useRef(false);
  const dragNodeId = useRef<string | null>(null);
  // Tracks whether the dragged node is a drillable process and what its processId is.
  // Stored in refs because onSvgPointerUp (which fires via pointer capture) needs
  // this info to fire the drill on a short click without movement.
  const dragNodeIsSubDfd = useRef(false);
  const dragNodeProcessId = useRef<string | null>(null);
  // A stack node's open-dialog action, captured at pointerdown time (it needs
  // the feeder-process labels computed there) and fired on a short click —
  // same click-vs-drag distinction the sub-DFD drill above uses.
  const dragNodeClickAction = useRef<(() => void) | null>(null);
  const dragStart = useRef({ clientX: 0, clientY: 0, worldX: 0, worldY: 0 });
  const dragMoved = useRef(false);

  // Label (chip) drag tracking — slides along the edge's path.
  const dragChipId = useRef<string | null>(null);
  const dragChipPoints = useRef<Pt[]>([]);
  // Distinguishes a chip click (opens the contract dialog) from a chip drag —
  // set true once pointer movement crosses CHIP_CLICK_THRESHOLD_PX.
  const dragChipMoved = useRef(false);
  const dragChipStart = useRef({ clientX: 0, clientY: 0, worldX: 0, worldY: 0, chipX: 0, chipY: 0 });

  // Save debounce timer
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Pan handlers ─────────────────────────────────────────────────────────

  function onSvgPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    // Only start pan on background clicks (not on node elements).
    // Node pointer events are stopped by onNodePointerDown.
    if (dragActive.current) return;
    // Only primary button
    if (e.button !== 0) return;

    panActive.current = true;
    panStart.current = { clientX: e.clientX, clientY: e.clientY, tx, ty };
    svgRef.current?.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  // Convert a client (screen) point to world coords, inverting the viewBox
  // mapping and the pan/zoom transform on the inner group.
  function clientToWorld(clientX: number, clientY: number): NodePos {
    const rect = svgRef.current!.getBoundingClientRect();
    const vbPx = vbX + ((clientX - rect.left) / rect.width) * vbW;
    const vbPy = vbY + ((clientY - rect.top) / rect.height) * vbH;
    return { x: (vbPx - tx) / scale, y: (vbPy - ty) / scale };
  }

  function onSvgPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (dragChipId.current) {
      if (!svgRef.current) return;
      if (!dragChipMoved.current) {
        const ddx = e.clientX - dragChipStart.current.clientX;
        const ddy = e.clientY - dragChipStart.current.clientY;
        if (Math.abs(ddx) > CHIP_CLICK_THRESHOLD_PX || Math.abs(ddy) > CHIP_CLICK_THRESHOLD_PX) {
          dragChipMoved.current = true;
        }
      }
      // Below the click threshold, leave the chip in its auto-placed position
      // — a sub-threshold pointer wobble on a click must not register as a drag.
      if (dragChipMoved.current) {
        const pointer = clientToWorld(e.clientX, e.clientY);
        const snapped = draggedChipPosition(
          dragChipPoints.current,
          { x: dragChipStart.current.worldX, y: dragChipStart.current.worldY },
          { x: dragChipStart.current.chipX, y: dragChipStart.current.chipY },
          pointer,
        );
        setChipOverrides(prev => {
          const next = new Map(prev);
          next.set(dragChipId.current!, snapped);
          return next;
        });
      }
      return;
    }

    if (dragActive.current && dragNodeId.current) {
      // Node drag: compute delta in vb space
      if (!svgRef.current) return;
      const rect = svgRef.current.getBoundingClientRect();
      const dx = (e.clientX - dragStart.current.clientX) / (rect.width / vbW);
      const dy = (e.clientY - dragStart.current.clientY) / (rect.height / vbH);

      if (!dragMoved.current && (Math.abs(dx) > DRAG_THRESHOLD_VB || Math.abs(dy) > DRAG_THRESHOLD_VB)) {
        dragMoved.current = true;
      }

      if (dragMoved.current) {
        const newX = dragStart.current.worldX + dx / scale;
        const newY = dragStart.current.worldY + dy / scale;
        setPositions(prev => {
          const next = new Map(prev);
          next.set(dragNodeId.current!, { x: newX, y: newY });
          return next;
        });
      }
      return;
    }

    if (!panActive.current) return;
    const dx = (e.clientX - panStart.current.clientX);
    const dy = (e.clientY - panStart.current.clientY);
    // Convert screen delta to vb-space delta
    if (!svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const vbDx = (dx / rect.width) * vbW;
    const vbDy = (dy / rect.height) * vbH;
    setTx(panStart.current.tx + vbDx);
    setTy(panStart.current.ty + vbDy);
  }

  // Build the persisted map: node positions by id + dragged labels as `chip:<id>`.
  function buildPosMap(curPositions: Map<string, NodePos>): PositionMap {
    const map: PositionMap = {};
    for (const [id, pos] of curPositions) map[id] = { x: pos.x, y: pos.y };
    for (const [eid, p] of chipOverridesRef.current) map[`chip:${eid}`] = { x: p.x, y: p.y };
    return map;
  }

  function scheduleSave() {
    if (!onPositionsChange) return;
    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      setPositions(current => { onPositionsChange(buildPosMap(current)); return current; });
    }, 400);
  }

  function onSvgPointerUp(e: React.PointerEvent<SVGSVGElement>) {
    if (dragChipId.current) {
      const edgeId = dragChipId.current;
      const moved = dragChipMoved.current;
      dragChipId.current = null;
      dragChipPoints.current = [];
      dragChipMoved.current = false;
      setDraggingEdge(null);
      if (moved) {
        scheduleSave();
      } else if (onOpenContract) {
        const flowEdge = edges.find(x => x.id === edgeId);
        if (flowEdge && flowEdge.dataLines.length > 0) {
          const memberEdges = flowEdgesOf(flowEdge);
          if (memberEdges.length > 0) {
            // The dialog replaces the tooltip — clear it so it doesn't stay
            // mounted (and stale) over the modal.
            hoverIntent.applyNow(null);
            onOpenContract(memberEdges, endpointLabel(flowEdge.source), endpointLabel(flowEdge.target));
          }
        }
      }
      return;
    }

    if (dragActive.current) {
      const movedEnough = dragMoved.current;
      const nodeId = dragNodeId.current;
      const isSubDfd = dragNodeIsSubDfd.current;
      const processId = dragNodeProcessId.current;
      const clickAction = dragNodeClickAction.current;

      // Reset drag state before any callbacks (prevents re-entrancy).
      dragActive.current = false;
      dragNodeId.current = null;
      dragNodeIsSubDfd.current = false;
      dragNodeProcessId.current = null;
      dragNodeClickAction.current = null;
      dragMoved.current = false;

      if (!movedEnough && isSubDfd && processId) {
        // Short tap on a drillable node (no significant movement) → fire drill.
        onDrill?.(processId);
        return;
      }

      if (!movedEnough && clickAction) {
        // Short tap on a stack (no significant movement) → open StackDialog.
        clickAction();
        return;
      }

      if (movedEnough && nodeId) {
        scheduleSave();
      }
      return;
    }
    panActive.current = false;
  }

  // Cancelled pointers (touch interrupted, pen lift, etc.) must run the same
  // cleanup as pointerup — otherwise dragActive/panActive stay true and the
  // next pointerdown early-returns, leaving the view permanently stuck.
  function onSvgPointerCancel(e: React.PointerEvent<SVGSVGElement>) {
    dragActive.current = false;
    dragNodeId.current = null;
    dragNodeIsSubDfd.current = false;
    dragNodeProcessId.current = null;
    dragNodeClickAction.current = null;
    dragMoved.current = false;
    dragChipId.current = null;
    dragChipPoints.current = [];
    dragChipMoved.current = false;
    setDraggingEdge(null);
    panActive.current = false;
    // Release pointer capture if still held (no-op if already released).
    try { svgRef.current?.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  }

  // ── Zoom handler ─────────────────────────────────────────────────────────

  function onWheel(e: React.WheelEvent<SVGSVGElement>) {
    // Browser page-zoom (ctrl/meta + wheel) is blocked by the native non-passive
    // listener registered above — React's synthetic onWheel is passive, so
    // calling preventDefault here is a no-op (and warns). We only do the zoom.
    if (!svgRef.current) return;

    const rect = svgRef.current.getBoundingClientRect();
    // Cursor in vb space (before any inner <g> transform)
    const cursorVbX = vbX + ((e.clientX - rect.left) / rect.width) * vbW;
    const cursorVbY = vbY + ((e.clientY - rect.top) / rect.height) * vbH;

    // Tamed wheel sensitivity: smaller step per notch so single-notch scrolls
    // are controllable (0.9/1.1 was too aggressive; 0.95/1.05 matches the graph).
    const delta = e.deltaY > 0 ? 0.95 : 1.05;
    const newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * delta));

    // Keep the cursor point fixed: adjust tx/ty so the world point under the
    // cursor stays at the same vb position.
    // Point in world space (before inner transform): worldPt = (cursorVb - pan) / scale
    // After zoom: newPan = cursorVb - worldPt * newScale
    const worldPtX = (cursorVbX - tx) / scale;
    const worldPtY = (cursorVbY - ty) / scale;
    setTx(cursorVbX - worldPtX * newScale);
    setTy(cursorVbY - worldPtY * newScale);
    setScale(newScale);
  }

  // ── Node drag start ──────────────────────────────────────────────────────

  function onNodePointerDown(
    e: React.PointerEvent<SVGGElement>,
    nodeId: string,
    hasSubDfd: boolean,
    processId: string,
    onClick?: () => void,
  ) {
    // Prevent the SVG's pan handler from starting (stopPropagation on pointerdown).
    e.stopPropagation();
    if (e.button !== 0) return;

    dragActive.current = true;
    dragNodeId.current = nodeId;
    dragNodeIsSubDfd.current = hasSubDfd;
    dragNodeProcessId.current = processId;
    dragNodeClickAction.current = onClick ?? null;
    dragMoved.current = false;

    const currentPos = positions.get(nodeId) ?? { x: 0, y: 0 };
    dragStart.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      worldX: currentPos.x,
      worldY: currentPos.y,
    };

    // Capture pointer on the SVG so pointermove/pointerup reach onSvgPointerMove
    // and onSvgPointerUp even when the cursor leaves the node element.
    // WHY SVG (not the <g>): SVG is the event surface; capturing it ensures the
    // drag/drill cleanup always runs via onSvgPointerUp, regardless of stopPropagation
    // called on child elements. onNodePointerUp is NOT needed and is removed.
    svgRef.current?.setPointerCapture(e.pointerId);
  }

  function onChipPointerDown(e: React.PointerEvent<SVGGElement>, edgeId: string, points: Pt[], chip: NodePos) {
    e.stopPropagation(); // don't start a pan
    if (e.button !== 0) return;
    const pointer = clientToWorld(e.clientX, e.clientY);
    dragChipId.current = edgeId;
    dragChipPoints.current = points;
    dragChipMoved.current = false;
    dragChipStart.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      worldX: pointer.x,
      worldY: pointer.y,
      chipX: chip.x,
      chipY: chip.y,
    };
    setDraggingEdge(edgeId); // highlight the line while dragging its label
    svgRef.current?.setPointerCapture(e.pointerId);
  }

  // ── Cleanup on unmount ───────────────────────────────────────────────────

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    };
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────

  // Process id → "dotted-number label" (e.g. "1.2 Process Two"), for a
  // stack's dialog: the header's feeder-process line and, for an adjacency
  // stack, the reader/writer process links.
  const processLabelById = new Map(diagram.processes.map(p => [p.id, `${p.dottedNumber} ${p.label}`]));

  // Fan-out attachment points, recomputed against live positions so edges
  // re-balance their anchors as nodes are dragged.
  const edgeAnchors = computeEdgeAnchors(edges, nodeById, positions);

  // Node boxes, once — used as chip-collision targets (labels stay off nodes;
  // lines are allowed to pass behind them).
  const nodeBoxes: Box[] = [];
  for (const n of nodes) {
    const p = positions.get(n.id);
    if (!p) continue;
    const b = nodeBounds(p, n.nodeType, sizingInfo(n));
    nodeBoxes.push({ x: b.x, y: b.y, w: b.w, h: b.h });
  }

  // Pre-resolve each edge's path and chip once, so they can be drawn in two
  // separate layers (paths under the nodes, chips above everything).
  type EdgeRender = {
    id: string;
    /** The edge's source node id — chip-dedup key: siblings sharing an
     *  outlet with byte-identical rendered lines collapse to one visible chip. */
    source: string;
    d: string;
    points: Pt[];
    label: string;
    chip: NodePos;
    lines: string[];
    /** True when the label is hidden (too long for an inline chip). */
    hasHiddenLabel: boolean;
    /** Non-empty exactly when this edge has hover/click-eligible data (from CP1 dataLines). */
    dataLines: string[];
    /** The hover tooltip's rendered lines — one `Store: col, col` line per
     *  member for a stack edge, else the same as dataLines. */
    tooltipLines: string[];
    /** Human-readable source node label for the tooltip header — a stack
     *  endpoint reads the way its own dialog title does (endpointLabel). */
    sourceLabel: string;
    /** Human-readable target node label for the tooltip header. */
    targetLabel: string;
    /** The combined mark of the arrows this edge draws. */
    change?: ChangeMark;
  };
  const edgeChangeOf = (memberEdges: FlowEdgeModel[]): ChangeMark | undefined => {
    if (!edgeChangeMarks) return undefined;
    const merged = new Map<string, ChangeMark>();
    for (const member of memberEdges) {
      const mark = edgeChangeMarks.get(dataflowName(member));
      if (mark) addMark(merged, '', mark.change, mark.unexplained);
    }
    return merged.get('');
  };
  const edgeRenders: EdgeRender[] = edges.flatMap(edge => {
    const fromNode = nodeById.get(edge.source);
    const toNode = nodeById.get(edge.target);
    const fromPos = positions.get(edge.source);
    const toPos = positions.get(edge.target);
    if (!fromNode || !toNode || !fromPos || !toPos) return [];
    // Sizing label: store name or process label (#5 — a grown process box must
    // anchor its edges to the true top/bottom). External → undefined (fixed box).
    const fromLabel = sizingInfo(fromNode);
    const toLabel = sizingInfo(toNode);

    // CP4b: use ELK's routed geometry when available and neither endpoint has
    // been dragged off its ELK base position. "Moved" = current position differs
    // from basePositions (a savedPositions override or a live drag). When a
    // node is moved, its edges revert to the live hand-router (orthogonalPath).
    const elkRoute = elkEdgeRoutes?.[edge.id];
    const fromBase = basePositions.get(edge.source);
    const toBase = basePositions.get(edge.target);
    const fromMoved = fromBase === undefined
      || fromPos.x !== fromBase.x
      || fromPos.y !== fromBase.y;
    const toMoved = toBase === undefined
      || toPos.x !== toBase.x
      || toPos.y !== toBase.y;
    // Use ELK's routed polyline when present and neither endpoint has been
    // dragged off its ELK base position; else hand-route. `elkPts` is non-null
    // exactly when the route is usable — which also narrows the chip branch.
    const elkPts: Pt[] | null =
      elkRoute !== undefined && elkRoute.length >= 2 && !fromMoved && !toMoved
        ? elkRoute.map((p): Pt => [p.x, p.y])
        : null;

    let points: Pt[];
    if (elkPts !== null) {
      points = elkPts;
    } else {
      const a = edgeAnchors.get(edge.id) ?? { fromX: fromPos.x, toX: toPos.x };
      points = orthogonalPath(fromPos, fromNode.nodeType, fromLabel, toPos, toNode.nodeType, toLabel, a.fromX, a.toX);
    }

    // A dragged label slides along the path: snap its saved point onto the
    // (possibly re-routed) polyline. Otherwise use the auto-placed anchor.
    const override = chipOverrides.get(edge.id);
    let chip: NodePos;
    if (override) {
      chip = projectOntoPolyline(points, override.x, override.y);
    } else if (elkPts !== null) {
      chip = elkChannelChip(fromPos, fromNode.nodeType, fromLabel, toPos, toNode.nodeType, toLabel, elkPts);
    } else {
      const a = edgeAnchors.get(edge.id) ?? { fromX: fromPos.x, toX: toPos.x };
      chip = chipAnchor(fromPos, fromNode.nodeType, fromLabel, toPos, toNode.nodeType, toLabel, a.fromX, a.toX);
    }

    // A mixed stack edge (some members labelled, some not) carries its exact
    // chip lines precomputed — resolveChipLines' `label.split(', ')` would
    // re-fragment the unlabelled-members' multi-column preview line.
    const { lines, hasHiddenLabel } = edge.chipLines
      ? { lines: edge.chipLines, hasHiddenLabel: false }
      : resolveChipLines(edge.label, edge.hasAuthoredLabel);

    const sourceLabel = endpointLabel(edge.source);
    const targetLabel = endpointLabel(edge.target);
    const tooltipLines = edge.memberEdges && edge.memberEdges.length > 0
      ? memberTooltipLines(edge.memberEdges, storeDisplayNameById)
      : edge.dataLines;

    const change = edgeChangeOf(flowEdgesOf(edge));
    return [{ id: edge.id, source: edge.source, d: pointsToD(points), points, label: edge.label, chip, lines, hasHiddenLabel, dataLines: edge.dataLines, tooltipLines, sourceLabel, targetLabel, change }];
  });

  // Sibling duplicates at one stack outlet collapse to a single visible
  // chip before anything else runs. Over the FULL render set (not just the
  // auto ones) so a dragged (overridden) survivor still suppresses its
  // auto siblings — splitting first would let a drag "resurrect" a
  // duplicate at the original outlet once its own render drops out of the
  // auto set.
  suppressDuplicateChips(edgeRenders, new Set(chipOverrides.keys()), nodeById);

  // Keep auto-placed labels off the node boxes and off each other; user-placed
  // (overridden) labels stay where they were dropped.
  const autoChips = edgeRenders.filter(e => !chipOverrides.has(e.id));
  deoverlapChips(autoChips, nodeBoxes);

  // Hover focus set: the hovered element plus everything it connects to. Null
  // means no hover → nothing dimmed.
  let focus: { nodes: Set<string>; edges: Set<string> } | null = null;
  if (hover) {
    const fNodes = new Set<string>();
    const fEdges = new Set<string>();
    if (hover.kind === 'node') {
      fNodes.add(hover.id);
      for (const e of edges) {
        if (e.source === hover.id || e.target === hover.id) {
          fEdges.add(e.id);
          fNodes.add(e.source);
          fNodes.add(e.target);
        }
      }
    } else {
      fEdges.add(hover.id);
      const e = edges.find(x => x.id === hover.id);
      if (e) { fNodes.add(e.source); fNodes.add(e.target); }
    }
    focus = { nodes: fNodes, edges: fEdges };
  }
  // A stack node has no single base token of its own — it matches search when
  // ANY of its aggregated members does (docs/design/dfd-store-clusters.md
  // Interaction: "Search dimming keys off the base token of a node. A stack
  // matches when any member matches.").
  const idMatchesSearch = (id: string, tokens: ReadonlySet<string>): boolean => {
    const node = nodeById.get(id);
    if (node?.nodeType === 'stack') return node.members.some(m => tokens.has(baseToken(m.storeId)));
    return tokens.has(baseToken(id));
  };

  // A stack has no token of its own, so its marked members decide its mark.
  const changeMarkOf = (node: FlowNode): ChangeMark | undefined => {
    if (!changeMarks) return undefined;
    if (node.nodeType !== 'stack') return changeMarks.get(baseToken(node.id));
    const memberMarks = node.members.flatMap(m => changeMarks.get(baseToken(m.storeId)) ?? []);
    if (memberMarks.length === 0) return undefined;
    return {
      change: memberMarks.every(m => m.change === 'added') ? 'added' : 'changed',
      unexplained: memberMarks.some(m => m.unexplained),
    };
  };

  // Search dimming (graph-flow-search CP3, SC7) applies only while no hover is
  // active — hover always wins, matching the existing focus-tier precedence.
  const nodeOpacity = (id: string) => {
    if (focus) return focus.nodes.has(id) ? 1 : DIM_OPACITY;
    if (searchTokens) return idMatchesSearch(id, searchTokens) ? 1 : DIM_OPACITY;
    return 1;
  };
  const edgeOpacity = (id: string) => {
    if (focus) return focus.edges.has(id) ? 1 : DIM_OPACITY;
    if (searchTokens) {
      const edge = edges.find(e => e.id === id);
      if (!edge) return 1;
      const matches = idMatchesSearch(edge.source, searchTokens) || idMatchesSearch(edge.target, searchTokens);
      return matches ? 1 : DIM_OPACITY;
    }
    return 1;
  };

  // Resolve the hovered edge render for the tooltip.
  const tooltipEdge = edgeTooltip !== null
    ? edgeRenders.find(e => e.id === edgeTooltip.edgeId)
    : undefined;

  const tooltipPos = edgeTooltip !== null && tooltipEdge !== undefined && tooltipEdge.dataLines.length > 0
    ? tooltipPlacement(edgeTooltip.x, edgeTooltip.y)
    : null;

  return (
    <>
    <svg
      ref={svgRef}
      width="100%"
      height="100%"
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      style={{ display: 'block', background: c.canvas, touchAction: 'none' }}
      data-ignatius="flow-svg"
      data-motion={animate ? undefined : 'off'}
      onPointerDown={onSvgPointerDown}
      onPointerMove={onSvgPointerMove}
      onPointerUp={onSvgPointerUp}
      onPointerCancel={onSvgPointerCancel}
      onWheel={onWheel}
    >
      <defs>
        <marker id="arrow" markerWidth={10} markerHeight={10} refX={7.5} refY={3.5}
          orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0,0 L8,3.5 L0,7 Z" fill={c.edge} />
        </marker>
        {/* One head per change kind, colored and pulsed by CSS like its line; Safari does not support fill="context-stroke". */}
        {CHANGE_MARKS.map(mark => (
          <marker key={changeMarkerId(mark)} id={changeMarkerId(mark)} markerWidth={10} markerHeight={10} refX={7.5} refY={3.5}
            orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L8,3.5 L0,7 Z" color={c.edge} className={changeLineClass('flow-edge-head', mark)} />
          </marker>
        ))}
        <marker id="arrowHi" markerWidth={10} markerHeight={10} refX={7.5} refY={3.5}
          orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0,0 L8,3.5 L0,7 Z" fill={EDGE_HIGHLIGHT} />
        </marker>
        <filter id="flow-change-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation={GLOW_BLUR} />
        </filter>
      </defs>

      {/*
        Inner group: pan and zoom are applied as a CSS transform in vb space.
        translate(tx, ty) moves the world origin; scale(scale) zooms around it.
        The SVG viewBox stays fixed; only this group moves.
      */}
      <g transform={`translate(${tx},${ty}) scale(${scale})`}>
        {/* Layer 1: edge paths (under the nodes) */}
        {edgeRenders.map(e => (
          <EdgePath
            key={e.id}
            d={e.d}
            label={e.label}
            hasHiddenLabel={e.hasHiddenLabel}
            opacity={edgeOpacity(e.id)}
            highlighted={draggingEdge === e.id}
            animate={animate}
            c={c}
            onHoverChange={onEdgeHoverChange(e.id)}
            change={e.change}
          />
        ))}

        {/* Layer 2: nodes */}
        {nodes.map(node => {
          const pos = positions.get(node.id);
          if (!pos) return null;

          const hoverProps = {
            opacity: nodeOpacity(node.id),
            style: animate ? { transition: 'opacity 0.12s' } : undefined,
            onPointerEnter: () => hoverIntent.set(`node:${node.id}`),
            onPointerLeave: () => hoverIntent.set(null),
          };
          const mark = changeMarkOf(node);
          const changeProps = mark
            ? { 'data-change': mark.change, 'data-unexplained': mark.unexplained ? 'true' : undefined }
            : {};
          const changeGlow = mark ? <ChangeGlow mark={mark} box={nodeBounds(pos, node.nodeType, sizingInfo(node))} /> : null;

          if (node.nodeType === 'process') {
            const processId = node.processId ?? node.id;
            const hasSubDfd = node.hasSubDfd ?? false;
            const procToken = `proc:${processId}`;
            return (
              <g
                key={node.id}
                data-token={procToken}
                {...hoverProps}
                {...changeProps}
                onPointerDown={e => onNodePointerDown(e, node.id, hasSubDfd, processId)}
              >
                {changeGlow}
                <ProcessNode
                  id={processId}
                  label={node.label}
                  pos={pos}
                  num={diagram.processes.find(p => p.id === node.processId)?.dottedNumber ?? '?'}
                  hasSubDfd={hasSubDfd}
                  c={c}
                  onOpenDoc={onOpenDoc ? () => onOpenDoc(procToken) : undefined}
                />
              </g>
            );
          }

          if (node.nodeType === 'external') {
            const extToken = node.extId ?? `ext:${node.label}`;
            // When the external carries a kind, look it up in the kind palette.
            const extKindColors = node.extKind && kindPalette
              ? kindPalette[node.extKind]
              : undefined;
            return (
              <g key={node.id} data-token={extToken} {...hoverProps} {...changeProps} onPointerDown={e => onNodePointerDown(e, node.id, false, '')}>
                {changeGlow}
                <ExternalNode
                  label={node.label}
                  pos={pos}
                  c={c}
                  kindColors={extKindColors}
                  onOpenDoc={onOpenDoc ? () => onOpenDoc(extToken) : undefined}
                />
              </g>
            );
          }

          if (node.nodeType === 'store') {
            // The layout already resolved this store's kind-local sequence
            // number; split read/write copies intentionally share it.
            const num = node.storeNum;
            // Use the raw slug (storeName) to build the token; use the display
            // label (node.label = displayName) as the visible text in the SVG.
            const slugName = node.storeName ?? node.label;
            const displayLabel = node.label ?? slugName;
            const storeKind = node.storeKind;
            const storeToken = `${storeKind ?? 'db'}:${slugName}`;
            const storeKindColors = storeKind && kindPalette
              ? kindPalette[storeKind]
              : undefined;
            return (
              <g key={node.id} data-token={storeToken} {...hoverProps} {...changeProps} onPointerDown={e => onNodePointerDown(e, node.id, false, '')}>
                {changeGlow}
                <StoreNode
                  storeKind={storeKind}
                  storeNum={num}
                  storeName={displayLabel}
                  tableName={storeKind === 'db' ? slugName : undefined}
                  pixelsPerUnit={pixelsPerUnit}
                  copyViewport={copyViewport}
                  pos={pos}
                  duplicated={!suppressDuplicateMarker && (node.duplicated ?? false)}
                  c={c}
                  kindColors={storeKindColors}
                  onOpenDoc={onOpenDoc ? () => onOpenDoc(storeToken) : undefined}
                />
              </g>
            );
          }

          if (node.nodeType === 'stack') {
            // Every process whose edge touches this stack — the dialog's
            // "processes that feed it" header line, regardless of source.
            const feederIds = new Set<string>();
            for (const e of edges) {
              if (e.source === node.id) feederIds.add(e.target);
              else if (e.target === node.id) feederIds.add(e.source);
            }
            const feederProcessLabels = [...feederIds]
              .map(id => {
                const bare = id.startsWith('proc:') ? id.slice('proc:'.length) : id;
                return processLabelById.get(bare) ?? bare;
              })
              .sort();
            const openStack = onOpenStack ? () => onOpenStack(node, feederProcessLabels, processLabelById) : undefined;
            return (
              <g
                key={node.id}
                data-token={node.id}
                {...hoverProps}
                {...changeProps}
                onPointerDown={e => onNodePointerDown(e, node.id, false, '', openStack)}
              >
                {changeGlow}
                <StackNode
                  node={node}
                  pos={pos}
                  c={c}
                  kindPalette={kindPalette}
                  onOpenDoc={openStack}
                  pixelsPerUnit={pixelsPerUnit}
                  copyViewport={copyViewport}
                  suppressDuplicateMarker={suppressDuplicateMarker}
                />
              </g>
            );
          }

          return null;
        })}

        {/* Layer 3: edge chips (above everything, so a line never covers a label) */}
        {edgeRenders.map(e => (
          e.lines.length > 0
            ? <EdgeChip
                key={e.id}
                pos={e.chip}
                lines={e.lines}
                change={e.change}
                opacity={edgeOpacity(e.id)}
                animate={animate}
                c={c}
                onPointerDown={ev => onChipPointerDown(ev, e.id, e.points, e.chip)}
                onHoverChange={onEdgeHoverChange(e.id)}
              />
            : null
        ))}
      </g>
    </svg>
    {tooltipEdge !== undefined && tooltipPos !== null && (
      <div
        ref={tooltipRef}
        data-ignatius="flow-edge-tooltip"
        className="flow-edge-tooltip"
        style={{ left: tooltipPos.left, top: tooltipPos.top }}
      >
        <div className="flow-edge-tooltip__header">
          {tooltipEdge.sourceLabel} → {tooltipEdge.targetLabel}
        </div>
        <ul className="flow-edge-tooltip__list">
          {tooltipEdge.tooltipLines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
    )}
    </>
  );
}
