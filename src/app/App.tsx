import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { semanticColors, resolveFlowKindPalette, type FlowKindKey, type FlowKindEntry } from '../theme/theme-defaults';
import { parseHash, nextCollapseLevel, splitSection } from './hash-router';
import { findDiagramByRef } from '../flow-view/flow-nav';
import { currentHash, writeHash } from './logic/history';
import { buildFlowDocResolver, nodeToken } from './logic/doc-resolver';
import type { FlowDiagram, FlowProcess } from '../flows/flow-parse';
import type { HashState, FlowViewMode, FlowCollapseLevel, ViewName } from './hash-router';
import { RULES } from '../model/validate';
import type { EntityError } from '../model/validate';
import type {
  Model,
  ModelNode,
  GroupConfig,
} from '../model/parse';
import { buildEntityUsageIndex } from '../flows/flow-usage-index';
import { buildModelIndex } from '../model/model-index';
import type { ModelIndex } from '../model/model-index';
import { hexToRgba } from './logic/color';
import { buildAllFlowNodeIds } from './logic/flow-node-ids';
import { entityMatches, searchFlowDiagrams } from './logic/search';
import { Modal } from './components/ui/Modal';
import { CopySchemaName } from './components/ui/CopySchemaName';
import { MermaidZoom } from './components/ui/MermaidZoom';
import { HelpModal } from './components/ui/HelpModal';
import { SettingsModal } from './components/ui/SettingsModal';
import { downloadExport } from './logic/view-state';
import { ZoomControl } from './components/ui/ZoomControl';
import { GraphEditBar } from './components/ui/GraphEditBar';
import { loadLayoutMode, nextLayoutMode, prevLayoutMode } from './views/graph/graph-edits';
import { createLayoutStore } from './views/graph/layout-store';
import type { GraphEditState } from './views/graph/graph-edits';
import { SearchBar } from './components/ui/SearchBar';
import type { SearchBarHandle } from './components/ui/SearchBar';
import { FlowSearchResults } from './components/flow/FlowSearchResults';
import { EntityModal } from './components/entity/EntityModal';
import { FindingsPanel } from './components/findings/FindingsPanel';
import { ChangesPanel } from './components/changes/ChangesPanel';
import { publishReviewActions } from './components/changes/review-actions';
import { entityChanges } from './logic/change-marks';
import { LegendModal } from './views/flow/LegendModal';
import { FlowsView } from './views/flow/FlowsView';
import type { FlowsViewHandle } from './views/flow/FlowsView';
import { DictionaryView, scrollMemoryCovers } from './views/dict/DictionaryView';
import type { DictionaryViewHandle } from './views/dict/DictionaryView';
import { GraphView } from './views/graph/GraphView';
import type { GraphViewHandle, LayoutMode } from './views/graph/GraphView';
import { FabMenu, type FabMenuHandle } from './components/ui/FabMenu';
import { useModelData } from './hooks/useModelData';
import { useHashRoute } from './hooks/useHashRoute';
import { useThemeMode } from './hooks/useThemeMode';
import { useMermaid } from './hooks/useMermaid';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';

const VIEW_ABBREVIATIONS: Record<ViewName, string> = { graph: 'DG', dict: 'DD', flow: 'DF' };

function processTitle(process: FlowProcess): string {
  return `${process.dottedNumber} ${process.label}`.trim();
}

function sectionTitle(section: string, diagrams: FlowDiagram[] | null): string {
  const parts = splitSection(section);
  if (!parts) return section;
  const { kind, id } = parts;
  if (kind === 'entity') return id.replace(/_/g, ' ');
  for (const diagram of walkDiagrams(diagrams ?? [])) {
    if (kind === 'process') {
      const process = diagram.processes.find(p => p.id === id);
      if (process) return processTitle(process);
    } else if (kind === 'external') {
      const external = diagram.externals.find(e => e.id === id);
      if (external) return external.label;
    } else {
      const store = diagram.storeRefs.find(ref => ref.name === id);
      if (store) return store.displayName;
    }
  }
  return id.replace(/-/g, ' ');
}

function diagramTitle(ref: string, diagrams: FlowDiagram[] | null): string {
  const path = findDiagramByRef(diagrams ?? [], ref);
  const diagram = path?.[path.length - 1];
  if (!path || !diagram) return ref;
  const process = path[path.length - 2]?.processes.find(p => p.id === diagram.id);
  return process ? processTitle(process) : diagram.title;
}

function* walkDiagrams(diagrams: readonly FlowDiagram[]): Generator<FlowDiagram> {
  for (const diagram of diagrams) {
    yield diagram;
    yield* walkDiagrams(diagram.subDfds);
  }
}

export function App() {
  const graphRef = useRef<HTMLDivElement>(null);
  // Handle to GraphView — provides navigateToEntity, panelNavigate, resetLayout,
  // applyLayoutMode, zoom ops, retheme.
  const graphViewRef = useRef<GraphViewHandle>(null);
  const fabMenuRef = useRef<FabMenuHandle>(null);
  // Minimap container: rendered in shell JSX, ref passed down to GraphView.
  const minimapRef = useRef<HTMLDivElement>(null);
  // Global-error banner: ref used ONLY to measure its rendered height (see the
  // layout effect below) so the search bar can offset below it — the banner's
  // height is dynamic (row count varies with error count / text wrap width).
  const bannerRef = useRef<HTMLDivElement>(null);

  const [selected, setSelected] = useState<ModelNode | null>(null);

  const {
    model,
    findings,
    flowDiagrams,
    flowFindings,
    diff,
    refreshDiff,
    layoutKeyRef,
    bannerDismissed,
    setBannerDismissed,
  } = useModelData({
    onSseRefresh: (cleanedModel) => {
      setSelected(prev => {
        if (!prev) return null;
        const updated = cleanedModel.nodes.find(n => n.id === prev.id);
        return updated ?? null;
      });
    },
  });

  // Handle to FlowsView — provides selectDiagramById, resetLayout, zoom ops, openFlowToken.
  const flowsViewRef = useRef<FlowsViewHandle>(null);
  // Handle to DictionaryView — provides toggleLens for keyboard shortcut.
  const dictViewRef = useRef<DictionaryViewHandle>(null);
  // Handles to the per-view SearchBar — the `/` shortcut (CP4) focuses whichever
  // one belongs to the active view; Dictionary is reached via dictViewRef instead
  // since its search input lives inside DictionaryView, not a SearchBar.
  const graphSearchBarRef = useRef<SearchBarHandle>(null);
  const flowSearchBarRef = useRef<SearchBarHandle>(null);

  // The Dictionary section to bring into view; seq re-requests the same section.
  const [sectionTarget, setSectionTarget] = useState<{ section: string; seq: number } | null>(() => {
    const section = parseHash(location.hash).section;
    return section && !scrollMemoryCovers(section) ? { section, seq: 0 } : null;
  });
  const [nodeDialog, setNodeDialog] = useState<{ token: string; title: string } | null>(null);
  // A node= the view could not open yet (a deep link, or Back onto a view that is still mounting).
  const pendingNodeRef = useRef<string | null>(parseHash(location.hash).node ?? null);
  const linkedNodeRef = useRef<string | null>(null);
  const [activeDfd, setActiveDfd] = useState<string | null>(null);
  const activeDfdRef = useRef<string | null>(null);

  const { view, setView, openEntity, closeEntity, openNode, closeNode, leaveNode, leaveEntity, openSection, replaceSection } = useHashRoute({
    // Re-selecting the diagram on screen would re-render it and drop the dialog Back is reopening.
    onRestoreDfd: (dfdId) => {
      if (dfdId !== activeDfdRef.current) flowsViewRef.current?.selectDiagramById(dfdId);
    },
    // popstate reconcile: open/switch/close the modal to MATCH the hash. Sets
    // React state ONLY — never pushes history (we are responding to Back/Forward).
    onEntityChange: (id) => {
      if (id === null) {
        setShowEntityModal(false);
        setEntityModalOpenedFromFlow(false);
        return;
      }
      const node = modelIndexRef.current?.nodeById.get(id);
      if (node) {
        setSelected(node);
        setShowEntityModal(true);
        setEntityModalOpenedFromFlow(parseHash(location.hash).view === 'flow');
      }
    },
    // popstate reconcile for a pushed entry (e.g. an entity open) that
    // snapshotted an older flowview=/collapse= — see the flowView/
    // collapseLevel state below. React state only, same rule as onEntityChange.
    onRestoreFlowView: (v) => setFlowView(v),
    onRestoreCollapseLevel: (l) => setCollapseLevel(l),
    onSectionChange: (section) => {
      if (section) setSectionTarget(prev => ({ section, seq: (prev?.seq ?? 0) + 1 }));
      // An entry with no section= is the Dictionary never scrolled from its top.
      else if (parseHash(location.hash).view === 'dict') requestAnimationFrame(() => dictViewRef.current?.scrollToTop());
      document.title = tabTitle();
    },
    onNodeChange: (token) => {
      flowsViewRef.current?.dismissFlowDialog();
      dictViewRef.current?.dismissFlowNode();
      setNodeDialog(null);
      pendingNodeRef.current = token;
      if (token) requestAnimationFrame(openPendingNode);
    },
  });

  // A link from an entity dialog to a flow node leaves the dialog, and Back reopens it. Routing per target kind:
  // docs/spec/wiki-entity-links.md (Graph surface).
  function followFlowLink(id: string) {
    const result = flowDiagrams ? buildFlowDocResolver(flowDiagrams, model ?? undefined)(id) : null;
    if (!result || result.kind === 'entity' || result.kind === 'doc') return;
    setShowEntityModal(false);
    setEntityModalOpenedFromFlow(false);
    leaveEntity();
    if (result.kind === 'diagram') {
      handleChangeDiagram(result.diagramRef);
      return;
    }
    const { node, inDiagramRef } = result;
    const token = nodeToken(node);
    if (viewRef.current === 'flow' && flowsViewRef.current) {
      flowsViewRef.current.openFlowToken(token);
      return;
    }
    if (inDiagramRef !== undefined) {
      pendingNodeRef.current = token;
      linkedNodeRef.current = token;
      handleChangeDiagram(inDiagramRef);
      return;
    }
    jumpToSection('displayName' in node ? `store:${node.name}` : `external:${node.id}`);
  }

  function jumpToSection(section: string) {
    // The entry being left records where the reader was, so Back returns there.
    const leaving = viewRef.current === 'dict' ? dictViewRef.current?.topSection() : null;
    if (leaving) replaceSection(leaving);
    openSection(section);
    setSectionTarget(prev => ({ section, seq: (prev?.seq ?? 0) + 1 }));
  }

  // Scrolling sets the title directly: a re-render of the Dictionary rewrites every body's HTML,
  // which swaps rendered diagrams back to placeholders.
  function handleSectionInView(section: string) {
    replaceSection(section);
    document.title = tabTitle();
  }

  function handleNodeDialogChange(dialog: { token: string; title: string } | null, reason: 'opened' | 'closed' | 'left') {
    setNodeDialog(dialog);
    // A dialog a link navigated to belongs to that navigation's entry, so Back steps over both at once.
    const joinsLink = dialog !== null && linkedNodeRef.current === dialog.token;
    linkedNodeRef.current = null;
    if (dialog) openNode(dialog.token, joinsLink ? 'replace' : 'push');
    else if (reason === 'closed') closeNode();
    else leaveNode();
  }

  // Opens a node= that arrived before its view could show it; the view reports it back through handleNodeDialogChange.
  function openPendingNode() {
    const token = pendingNodeRef.current;
    if (!token) return;
    const current = viewRef.current;
    if (current === 'flow' && flowsViewRef.current) flowsViewRef.current.openFlowToken(token);
    else if (current === 'dict' && dictViewRef.current) dictViewRef.current.openFlowNode(token);
    else return;
    pendingNodeRef.current = null;
  }
  const viewRef = useRef(view);
  viewRef.current = view;

  const { themeMode, setTheme } = useThemeMode(model?.theme, model);
  const appRef = useRef<HTMLDivElement>(null);
  useMermaid(appRef, model, themeMode);

  // Zoom readout for the Flows view ZoomControl — updated by FlowsView via onZoomPercentChange.
  const [flowZoomPercent, setFlowZoomPercent] = useState(100);
  // Lifted from GraphView via onCyInitError — shell renders the error fallback.
  const [cyInitError, setCyInitError] = useState<string | null>(null);
  const [showEntityModal, setShowEntityModal] = useState(false);
  const [showGroups, setShowGroups] = useState(false);
  const [showLegend, setShowLegend] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [minimapOpen, setMinimapOpen] = useState(() => {
    return localStorage.getItem('ignatius-minimap') === 'true';
  });
  // Lifted from GraphView via onCyReadyChange — shell gates ZoomControl/minimap rendering.
  const [cyReady, setCyReady] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [changesCollapsed, setChangesCollapsed] = useState(false);
  const [changeOverlay, setChangeOverlay] = useState(true);
  const shownChanges = changeOverlay ? diff : null;
  const shownEntityChanges = useMemo(() => (shownChanges ? entityChanges(shownChanges) : null), [shownChanges]);
  // The graph and flow handles only work once their view has mounted, so a
  // Changes-panel click from another view parks its target until the switch.
  const pendingChangeEntityRef = useRef<string | null>(null);
  const pendingChangeDiagramRef = useRef<string | null>(null);
  // Dictionary state — keep-mounted so search text + scroll survive view switches.
  const [dictSearchText, setDictSearchText] = useState('');
  const [dictNavOpen, setDictNavOpen] = useState(() => localStorage.getItem('ignatius-dict-nav-open') === 'true');
  useEffect(() => {
    if (dictNavOpen) localStorage.setItem('ignatius-dict-nav-open', 'true');
    else localStorage.removeItem('ignatius-dict-nav-open');
  }, [dictNavOpen]);
  // Graph search state (graph-flow-search CP2) — term + includeBody, survive
  // view switches the same way dictSearchText does (shell-owned useState, not
  // reset on unmount since GraphView stays mounted across view switches).
  const [graphSearchTerm, setGraphSearchTerm] = useState('');
  const [graphSearchIncludeBody, setGraphSearchIncludeBody] = useState(false);
  const [graphSearchSelected, setGraphSearchSelected] = useState<string | null>(null);
  // Flow search state (graph-flow-search CP3) — term + includeBody, survives
  // view switches the same way graphSearchTerm does (shell-owned, FlowsView
  // stays mounted-but-inactive across view switches).
  const [flowSearchTerm, setFlowSearchTerm] = useState('');
  const [flowSearchIncludeBody, setFlowSearchIncludeBody] = useState(false);
  // Pan-free entity opener: selects the node and shows the rich SelectedEntityModal
  // WITHOUT panning the graph. Used by the flow viewer's db: store ⓘ badge so the
  // rich dialog opens even when the ERD graph is not mounted (flow surface).
  //
  // `fromFlow` marks the context: when true, the modal's FK/body/process-usage links
  // navigate in-place via the FlowsView handle instead of switching views.
  //
  // entity= in the URL hash is the single source of truth for "which modal is
  // open". Opening from ANY surface (graph tap, dict click, FK/[[wiki]] hop, flow
  // db: store) pushes ONE history entry via openEntity (it dedups when the hash
  // already carries this same entity). The popstate reconcile (onEntityChange)
  // mirrors React state back when the user navigates Back/Forward.
  function openEntityById(id: string, fromFlow = false) {
    const node = modelIndexRef.current?.nodeById.get(id);
    if (node) {
      setEntityModalOpenedFromFlow(fromFlow);
      setSelected(node);
      setShowEntityModal(true);
      openEntity(id);
    }
  }
  // Ref so the flow effect closure always calls the LIVE opener + reads the LIVE
  // model — without adding `model` to [view, flowDiagrams] deps (which would
  // rebuild/teardown the flow renderer on every entity-only SSE edit).
  const openEntityByIdRef = useRef<(id: string, fromFlow?: boolean) => void>(openEntityById);
  openEntityByIdRef.current = openEntityById;

  // Tracks whether the currently-open SelectedEntityModal was launched from the
  // Flows view (true) or from the Graph/DD view (false). Controls which nav handlers
  // are passed to the modal: flow-context → in-place via FlowsView handle; graph-context → graph pan / setView(dict).
  const [entityModalOpenedFromFlow, setEntityModalOpenedFromFlow] = useState(false);

  // Ref to the live entity model — passed as a getter to buildFlowDocResolver so
  // the resolver's entity-id classification always sees the current model.
  const entityModelRef = useRef<Model | undefined>(undefined);
  entityModelRef.current = model ?? undefined;
  // Ref mirror of modelIndex so cy-init closures and openEntityById always read the
  // live index without stale-closure bugs.
  const modelIndexRef = useRef<ModelIndex | null>(null);
  // NOTE: modelIndexRef.current is updated below, after the modelIndex useMemo.
  // Zoom control state for the Graph view.
  // zoomPercent: live readout (100 = fit-to-view baseline). Updated by GraphView via onZoomPercentChange.
  const [zoomPercent, setZoomPercent] = useState(100);
  const [graphEdits, setGraphEdits] = useState<GraphEditState>({ canUndo: false, canRedo: false, selectMode: false, hidden: [] });
  // Layout algorithm mode — shell owns it for FAB display; GraphView reads it via prop.
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => {
    const mode = loadLayoutMode(localStorage.getItem('ignatius-layout-mode'), createLayoutStore().hasEntries());
    // Stored at once, so a later load never has to work it out from the saved arrangements again.
    localStorage.setItem('ignatius-layout-mode', mode);
    return mode;
  });

  // Flow view + collapse level (docs/spec/dfd-store-clusters.md) — global,
  // localStorage-persisted settings, same pattern as layoutMode above. A hash
  // carrying flowview=/collapse= on THIS load wins over the stored setting;
  // otherwise falls back to localStorage, then the design's defaults.
  const [flowView, setFlowView] = useState<FlowViewMode>(() => {
    const fromHash = parseHash(location.hash).flowview;
    if (fromHash) return fromHash;
    return localStorage.getItem('ignatius-flow-view') === 'connected' ? 'connected' : 'per-process';
  });
  const [collapseLevel, setCollapseLevel] = useState<FlowCollapseLevel>(() => {
    const fromHash = parseHash(location.hash).collapse;
    if (fromHash) return fromHash;
    const stored = localStorage.getItem('ignatius-flow-collapse');
    return stored === 'stores' || stored === 'groups' ? stored : 'clusters';
  });

  // Writes flowview=/collapse= into the hash beside the existing params
  // (view/entity/zoom/pan/dfd) without adding a history entry — mirrors how
  // useHashRoute writes `view` on every change.
  function writeFlowViewHash(partial: Pick<HashState, 'flowview' | 'collapse'>) {
    writeHash({ ...currentHash(), ...partial }, 'replace');
  }

  function handleToggleFlowView() {
    const next: FlowViewMode = flowView === 'per-process' ? 'connected' : 'per-process';
    setFlowView(next);
    localStorage.setItem('ignatius-flow-view', next);
    writeFlowViewHash({ flowview: next });
  }

  function handleCycleCollapseLevel() {
    const next = nextCollapseLevel(collapseLevel);
    setCollapseLevel(next);
    localStorage.setItem('ignatius-flow-collapse', next);
    writeFlowViewHash({ collapse: next });
  }

  // A Dictionary node= deep link opens once the Dictionary has mounted.
  useEffect(() => {
    if (view === 'dict' && model) requestAnimationFrame(openPendingNode);
  }, [view, model]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const entity = pendingChangeEntityRef.current;
    if (view === 'graph' && entity !== null) {
      pendingChangeEntityRef.current = null;
      graphViewRef.current?.panelNavigate(entity);
    }
    const diagram = pendingChangeDiagramRef.current;
    if (view === 'flow' && diagram !== null) {
      pendingChangeDiagramRef.current = null;
      flowsViewRef.current?.selectDiagramById(diagram);
    }
  }, [view, changeOverlay]);

  function handleChangeEntity(id: string) {
    const ghostHidden = !changeOverlay && (diff?.removedNodes.some(node => node.id === id) ?? false);
    if (view === 'graph' && !ghostHidden) {
      graphViewRef.current?.panelNavigate(id);
      return;
    }
    // The pending-target effect runs after GraphView has re-added the ghosts.
    if (ghostHidden) setChangeOverlay(true);
    pendingChangeEntityRef.current = id;
    setView('graph');
  }

  function handleChangeDiagram(diagramPath: string) {
    if (view === 'flow') {
      flowsViewRef.current?.selectDiagramById(diagramPath);
      return;
    }
    pendingChangeDiagramRef.current = diagramPath;
    setView('flow');
  }

  // Re-apply Cytoscape styles when theme mode changes — delegate to GraphView handle
  // which owns cy, svg, and marker refs. Guard on view so it only fires for graph.
  useEffect(() => {
    if (view !== 'graph' || !model) return;
    graphViewRef.current?.retheme(themeMode, model, findings.entityErrors);
  }, [themeMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // `<view> - <subject> | <name>`: the open dialog, else the Dictionary section (from the URL) or Flows diagram.
  function tabTitle(): string {
    const name = model?._meta?.name ?? model?.branding?.title ?? 'Ignatius';
    const section = currentHash().section;
    const subject = showEntityModal && selected ? selected.id.replace(/_/g, ' ')
      : nodeDialog ? nodeDialog.title.replace(/_/g, ' ')
      : view === 'dict' && section ? sectionTitle(section, flowDiagrams)
      : view === 'flow' && activeDfd ? diagramTitle(activeDfd, flowDiagrams)
      : null;
    return `${VIEW_ABBREVIATIONS[view]}${subject ? ` - ${subject}` : ''} | ${name}`;
  }
  useEffect(() => {
    document.title = tabTitle();
  });

  // Whether the flow surface is active — hoisted early since it (and
  // bannerVisible below) are read by both the banner-offset effect and the
  // render's banner gate; a single derivation keeps them from diverging (F-1).
  const isFlowSurface = view === 'flow';
  // Global-error banner visibility: hidden on the flow surface (F-1 — this
  // used to be re-derived independently by the layout effect below and by
  // the render gate; one shared value now feeds both).
  const bannerVisible = !bannerDismissed && findings.globalErrors.length > 0 && !isFlowSurface;

  // Offset the graph search bar below the global-error banner (fixes the bar
  // being fully occluded by the full-width, higher-z-index banner). Measures
  // the banner's REAL rendered height via ResizeObserver rather than a fixed
  // constant because it can wrap into multiple rows (many/long global errors,
  // narrow viewport) — the fixed offset must track that and the bar must
  // snap back to its default top when the banner is dismissed or has no
  // errors. Written as a CSS custom property (consumed by .viewer-search-bar
  // in styles.css) rather than passed as a prop, since SearchBar renders
  // `.viewer-search-bar` directly with no style override slot.
  useLayoutEffect(() => {
    const el = bannerRef.current;
    const root = document.documentElement;
    if (!bannerVisible || !el) {
      root.style.removeProperty('--search-bar-top');
      return;
    }
    const BANNER_GAP = 12; // matches --search-bar-top's no-banner fallback in styles.css
    function applyOffset() {
      root.style.setProperty('--search-bar-top', `${el!.offsetHeight + BANNER_GAP}px`);
    }
    applyOffset();
    const ro = new ResizeObserver(applyOffset);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--search-bar-top');
    };
  }, [bannerVisible]);

  function toggleMinimapOpen() {
    const next = !minimapOpen;
    localStorage.setItem('ignatius-minimap', String(next));
    setMinimapOpen(next);
  }

  // Shared layout-mode toggle — used by BOTH the FAB button and the keyboard shortcut (l).
  // Extracted so both paths invoke exactly the same logic with no duplication.
  function storeLayoutMode(mode: LayoutMode) {
    setLayoutMode(mode);
    localStorage.setItem('ignatius-layout-mode', mode);
  }

  function applyLayoutMode(next: LayoutMode) {
    storeLayoutMode(next);
    graphViewRef.current?.applyLayoutMode(next);
  }

  function handleToggleLayoutMode() {
    applyLayoutMode(nextLayoutMode(layoutMode));
  }

  function handleResetLayout() {
    if (view === 'graph') graphViewRef.current?.resetLayout();
    else if (view === 'flow') flowsViewRef.current?.resetLayout();
  }

  // Keyboard-zoom (Cmd/Ctrl +/-/0) routes to the ACTIVE view's canvas zoom
  // handle. Graph → GraphView; Flow → FlowsView; Dict has no canvas → no-op.
  // Shares the same handle methods the ZoomControl buttons use (CP3 semantics).
  function handleKeyboardZoomIn() {
    if (view === 'graph') graphViewRef.current?.zoomIn();
    else if (view === 'flow') flowsViewRef.current?.zoomIn();
  }
  function handleKeyboardZoomOut() {
    if (view === 'graph') graphViewRef.current?.zoomOut();
    else if (view === 'flow') flowsViewRef.current?.zoomOut();
  }
  function handleKeyboardZoomReset() {
    if (view === 'graph') graphViewRef.current?.resetZoom();
    else if (view === 'flow') flowsViewRef.current?.resetZoom();
  }

  // Keyboard `/` (SC8) — focus the active view's search input. Graph and Flow
  // route through their SearchBar's focus handle; Dictionary's search input
  // lives inside DictionaryView, reached via its own handle.
  function handleKeyboardSearchFocus() {
    if (view === 'graph') graphSearchBarRef.current?.focus();
    else if (view === 'flow') flowSearchBarRef.current?.focus();
    else if (view === 'dict') dictViewRef.current?.focusSearch();
  }

  // Keyboard arrow-key pan — route to the ACTIVE canvas. (dx, dy) is the
  // viewport-movement delta in screen px; each view's panBy slides its content
  // the opposite way. Dict never reaches here (resolver returns null).
  function handleKeyboardPan(dx: number, dy: number) {
    if (view === 'graph') graphViewRef.current?.panBy(dx, dy);
    else if (view === 'flow') flowsViewRef.current?.panBy(dx, dy);
  }

  // Global keyboard shortcut handler — single window keydown listener.
  // Reads current `view`/callbacks via a ref inside the hook (no stale closures).
  useKeyboardShortcuts({
    view,
    onView: setView,
    onToggleLayout: handleToggleLayoutMode,
    onToggleLens: () => dictViewRef.current?.toggleLens(),
    onFlowIndex: () => flowsViewRef.current?.toggleIndex(),
    onZoomIn: handleKeyboardZoomIn,
    onZoomOut: handleKeyboardZoomOut,
    onZoomReset: handleKeyboardZoomReset,
    onHelp: () => setShowHelp(true),
    onSearch: handleKeyboardSearchFocus,
    onPan: handleKeyboardPan,
    onUndo: () => graphViewRef.current?.undo(),
    onRedo: () => graphViewRef.current?.redo(),
    onToggleSelectMode: () => graphViewRef.current?.toggleSelectMode(),
    onHideSelection: () => graphViewRef.current?.hideSelection(),
    onHideSelectionGroups: () => graphViewRef.current?.hideSelectionGroups(),
    onPrevLayout: () => applyLayoutMode(prevLayoutMode(layoutMode)),
    onToggleFlowView: handleToggleFlowView,
    onResetLayout: handleResetLayout,
    onCopyLink: () => fabMenuRef.current?.copyLink(),
  });

  // NOTE: cy-init effect, navigator toggle effect, and all cy-specific refs have been
  // moved into src/app/views/graph/GraphView.tsx (P2a-2). The shell interacts with the
  // graph renderer exclusively through graphViewRef (GraphViewHandle).


  const groupEntries = model ? Object.entries(model.groups) : [];

  function groupHidden(group: string): boolean {
    const members = model?.nodes.filter(n => n.group === group) ?? [];
    return members.length > 0 && members.every(n => graphEdits.hidden.includes(n.id));
  }

  const branding = model?.branding;
  const logoSrc = branding
    ? (themeMode === 'dark' ? branding.logo.dark : branding.logo.light)
    : undefined;

  // The fixed branding block is out of flow and its text comes from the model, so its
  // measured width is published as `--branding-gutter` for the chrome that must clear it.
  const brandingRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = brandingRef.current;
    const root = document.documentElement;
    if (el === null) {
      root.style.removeProperty('--branding-gutter');
      return;
    }
    const publish = () => {
      root.style.setProperty('--branding-gutter', `${Math.ceil(el.getBoundingClientRect().width)}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--branding-gutter');
    };
    // logoSrc: swapping the theme logo can change the block's width.
  }, [branding, logoSrc]);

  // Error fallback — cytoscape init threw; render banner instead of blank canvas
  if (cyInitError) {
    return (
      <div className="graph-error-fallback">
        <div className="graph-error-fallback-box">
          <h2>Graph failed to render</h2>
          <p>The graph initializer encountered an error. The model may contain data that Cytoscape cannot process. Check the global errors below and correct the model.</p>
          <pre>{cyInitError}</pre>
        </div>
      </div>
    );
  }

  // Memoize the entity ↔ process usage index so it is only rebuilt when the flow
  // diagrams list changes — not on every render (finding 5).
  const entityUsageIndex = useMemo(
    () => (flowDiagrams ? buildEntityUsageIndex(flowDiagrams) : null),
    [flowDiagrams],
  );

  // Full set of flow + entity node IDs for the flow-opened SelectedEntityModal's
  // upgrade pass. Memoized so it only rebuilds when diagrams or model changes.
  const appAllFlowNodeIds = useMemo(
    () => (flowDiagrams ? buildAllFlowNodeIds(flowDiagrams, model ?? undefined) : null),
    [flowDiagrams, model],
  );

  // O(1) lookup maps over the current parsed model. Rebuilt whenever the model
  // object changes (SSE refetch / static-mode initial load). Never serialized.
  const modelIndex = useMemo(
    () => (model ? buildModelIndex(model) : null),
    [model],
  );

  // Graph search (graph-flow-search CP2, SC1/SC2/SC5): match-set computation
  // over model.nodes using CP1's pure entityMatches. graphSearchActive tracks
  // whether a term is present at all — GraphView's searchMatches prop is null
  // (no active search, nothing dims) when inactive, and a Set (possibly empty,
  // meaning "active search, zero matches — dim everything") when active. Pure
  // UI state: never touches the model, layout fingerprint, layout-store, or
  // URL hash (SC9).
  const graphSearchActive = graphSearchTerm.trim() !== '';
  const graphSearchRemoved = shownChanges?.removedNodes;
  const findGraphSearchMatchIds = useCallback((input: string) => {
    const term = input.trim();
    if (!model || !term) return [];
    const ids: string[] = [];
    for (const node of model.nodes) {
      if (entityMatches(node, term, graphSearchIncludeBody)) ids.push(node.id);
    }
    for (const node of graphSearchRemoved ?? []) {
      if (entityMatches(node, term, graphSearchIncludeBody)) ids.push(node.id);
    }
    ids.sort((a, b) => a.localeCompare(b));
    return ids;
  }, [model, graphSearchIncludeBody, graphSearchRemoved]);
  const graphSearchMatchIds = useMemo(
    () => findGraphSearchMatchIds(graphSearchTerm),
    [findGraphSearchMatchIds, graphSearchTerm],
  );
  const graphSearchMatches = useMemo(
    () => (graphSearchActive ? new Set(graphSearchMatchIds) : null),
    [graphSearchActive, graphSearchMatchIds],
  );

  function handleGraphSearchEnter(input: string) {
    const committed = input === graphSearchTerm;
    const ids = committed ? graphSearchMatchIds : findGraphSearchMatchIds(input);
    if (ids.length === 0) return;
    const cursor = committed && graphSearchSelected ? ids.indexOf(graphSearchSelected) : -1;
    const nextId = ids[(cursor + 1) % ids.length]!;
    setGraphSearchSelected(nextId);
    graphViewRef.current?.navigateToEntity(nextId);
  }
  const graphSearchTable = graphSearchSelected && graphSearchMatches?.has(graphSearchSelected) ? graphSearchSelected : null;

  // Flow search (graph-flow-search CP3, SC6/SC7): cross-diagram match list via
  // CP1's searchFlowDiagrams, recomputed whenever the term/toggle/diagram set
  // changes. flowSearchActive gates both the dropdown (SearchBar's results
  // slot) and the token set threaded into FlowsView → FlowDiagramSvg for
  // in-diagram dimming — same "null = inactive, Set = active" contract as
  // the graph search above (SC9: never touches the model, layout store, or hash).
  const flowSearchActive = flowSearchTerm.trim() !== '';
  const flowSearchResults = useMemo(() => {
    if (!flowDiagrams || !flowSearchActive) return [];
    return searchFlowDiagrams(flowDiagrams, flowSearchTerm.trim(), flowSearchIncludeBody);
  }, [flowDiagrams, flowSearchActive, flowSearchTerm, flowSearchIncludeBody]);
  const flowSearchTokens = useMemo(
    () => (flowSearchActive ? new Set(flowSearchResults.map(r => r.token)) : null),
    [flowSearchActive, flowSearchResults],
  );

  // Row click / Enter routes through the existing selectDiagramById, which
  // already reconstructs the full breadcrumb path into any sub-DFD — no new
  // navigation machinery needed. Enter opens the first result (the keyboard
  // path to the top match).
  function handleFlowSearchSelect(diagramId: string) {
    flowsViewRef.current?.selectDiagramById(diagramId);
  }
  function handleFlowSearchEnter(input: string) {
    const term = input.trim();
    if (!flowDiagrams || !term) return;
    const first = input === flowSearchTerm
      ? flowSearchResults[0]
      : searchFlowDiagrams(flowDiagrams, term, flowSearchIncludeBody)[0];
    if (first) flowsViewRef.current?.selectDiagramById(first.diagramId);
  }

  // Deep-link modal restore: a URL loaded with entity=<id> opens that modal once
  // the model (and its index) is available. One-shot — guarded by a ref so an
  // SSE model refetch does not re-open a modal the user already closed. Works
  // for any initial view (the shell owns modal state, not GraphView).
  const deepLinkHandledRef = useRef(false);
  useEffect(() => {
    if (deepLinkHandledRef.current) return;
    if (!modelIndex) return;
    deepLinkHandledRef.current = true;
    const initialEntity = parseHash(location.hash).entity;
    if (initialEntity === undefined) return;
    const node = modelIndex.nodeById.get(initialEntity);
    if (node) {
      // Do NOT call openEntityById here — the hash already carries entity=, so
      // openEntity would dedup anyway, but going straight to state-set keeps the
      // history entry the user landed on intact (no replace/push churn).
      setSelected(node);
      setShowEntityModal(true);
      setEntityModalOpenedFromFlow(parseHash(location.hash).view === 'flow');
    }
  }, [modelIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // In static mode, liveOnly errors (e.g. example_unknown_column) must be hidden
  // because those validations only run when the server has filesystem access.
  // In live mode all entity errors are shown as-is.
  // Hoisted once here so both SelectedEntityModal and FindingsPanel share the
  // same filtered array without each doing an independent .filter() call.
  const visibleEntityErrors = useMemo(
    () =>
      window.__IGNATIUS_MODE__ === 'static'
        ? findings.entityErrors.filter(e => !RULES[e.ruleId]?.liveOnly)
        : findings.entityErrors,
    [findings.entityErrors],
  );

  // O(1) per-entity error lookup. Built over visibleEntityErrors so the modal
  // receives only the errors it should display, scoped to the selected entity.
  const appErrorsByEntityId = useMemo(() => {
    const m = new Map<string, EntityError[]>();
    for (const e of visibleEntityErrors) {
      const existing = m.get(e.entityId);
      if (existing !== undefined) {
        existing.push(e);
      } else {
        m.set(e.entityId, [e]);
      }
    }
    return m;
  }, [visibleEntityErrors]);
  // Keep the ref in sync so cy-init closures and early-declared functions always
  // read the live index without re-running effects or causing stale-closure bugs.
  modelIndexRef.current = modelIndex;

  useEffect(() => {
    publishReviewActions({
      live: window.__IGNATIUS_MODE__ !== 'static',
      feedback: diff?.feedback ?? [],
      notes: diff?.notes ?? [],
      refresh: refreshDiff,
    });
    // refreshDiff closes over nothing that changes.
  }, [diff]);

  useEffect(() => {
    let revealed: Element | null = null;
    function revealOnTouch(event: PointerEvent) {
      const next = event.pointerType === 'touch' && event.target instanceof Element
        ? event.target.closest(':not(.graph-schema-copy, foreignObject):has(> .schema-copy)')
        : null;
      if (next === revealed) return;
      revealed?.removeAttribute('data-copy-revealed');
      next?.setAttribute('data-copy-revealed', '');
      revealed = next;
    }
    document.addEventListener('pointerdown', revealOnTouch, true);
    return () => {
      document.removeEventListener('pointerdown', revealOnTouch, true);
      revealed?.removeAttribute('data-copy-revealed');
    };
  }, []);

  return (
    <div className="app" ref={appRef}>
      {/* ── ERD surface chrome (hidden on flow surface) ── */}
      {bannerVisible && (
        <div className="graph-global-banner" role="alert" ref={bannerRef}>
          <button
            className="graph-global-banner-close"
            onClick={() => setBannerDismissed(true)}
            aria-label="Dismiss"
          >
            ×
          </button>
          {findings.globalErrors.map((err, i) => (
            <div key={i} className="graph-global-banner-row">
              <strong>{RULES[err.ruleId]?.title ?? err.ruleId}:</strong>
              <span>{err.reason}</span>
            </div>
          ))}
        </div>
      )}

      {/* Shared: the container div that hosts both Cytoscape (ERD) and SVG (flow) */}
      <div className="graph-panel" ref={graphRef} />

      {/* ── GraphView — owns cy lifecycle, navigator, zoom adapter, hash wiring ── */}
      <GraphView
        ref={graphViewRef}
        containerRef={graphRef}
        minimapRef={minimapRef}
        isActive={view === 'graph'}
        model={model}
        themeMode={themeMode}
        modelIndex={modelIndex}
        findings={findings}
        layoutKey={layoutKeyRef.current}
        minimapOpen={minimapOpen}
        initialLayoutMode={layoutMode}
        searchMatches={graphSearchMatches}
        changeReview={shownChanges}
        onCyReadyChange={setCyReady}
        onZoomPercentChange={setZoomPercent}
        onLayoutModeChange={storeLayoutMode}
        onCyInitError={setCyInitError}
        onSelectEntity={(node) => {
          // Route graph node-tap through the shared opener so it pushes ONE
          // history entry (entity=). GraphView no longer writes entity= itself.
          setSelected(node);
          setShowEntityModal(true);
          openEntity(node.id);
        }}
        onPanelSelect={(node) => {
          // Findings-panel row click: pan+select in cy (done by GraphView) AND
          // open the entity modal so the row's issue is visible. Routes through
          // the single writer so entity= is pushed once and the URL stays truthful
          // (entity= ⟺ modal open).
          setSelected(node);
          setShowEntityModal(true);
          openEntity(node.id);
        }}
        onGraphEditsChange={setGraphEdits}
        onDeselectEntity={() => {
          // Background tap closes the modal and clears entity= from the URL
          // (replaceState — clean URL, not a Back step).
          setSelected(null);
          setShowEntityModal(false);
          closeEntity();
        }}
      />

      {/* ── DictionaryView (CP4) — keep-mounted via CSS hide; search + scroll survive detours ── */}
      {model ? (
        <div style={{ display: view === 'dict' ? 'block' : 'none' }}>
          <DictionaryView
            ref={dictViewRef}
            model={model}
            modelIndex={modelIndex}
            findings={findings}
            flowDiagrams={flowDiagrams}
            flowFindings={flowFindings}
            searchText={dictSearchText}
            onSearchChange={setDictSearchText}
            dictNavOpen={dictNavOpen}
            onToggleNav={() => setDictNavOpen(prev => !prev)}
            active={view === 'dict'}
            onOpenEntity={id => openEntityById(id)}
            onOpenDiagram={handleChangeDiagram}
            sectionTarget={sectionTarget}
            onJumpToSection={jumpToSection}
            onSectionInView={handleSectionInView}
            onNodeDialogChange={handleNodeDialogChange}
            themeMode={themeMode}
            changeReview={shownChanges}
            entityChanges={shownEntityChanges}
          />
        </div>
      ) : view === 'dict' ? (
        <div
          style={{ position: 'fixed', inset: 0, background: 'var(--color-background)', zIndex: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          data-ignatius="dict-loading"
        >
          <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>
        </div>
      ) : null}

      {/* ── Flow surface: FlowsView owns FlowChrome chrome + the imperative SVG renderer ── */}
      <FlowsView
        ref={flowsViewRef}
        containerRef={graphRef}
        isActive={isFlowSurface}
        flowDiagrams={flowDiagrams}
        themeMode={themeMode}
        getEntityModel={() => entityModelRef.current}
        getThemeConfig={() => entityModelRef.current?.theme}
        onOpenEntity={(id, fromFlow) => openEntityByIdRef.current(id, fromFlow)}
        onZoomPercentChange={setFlowZoomPercent}
        onNodeDialogChange={handleNodeDialogChange}
        onActiveDiagramChange={(id) => {
          activeDfdRef.current = id;
          setActiveDfd(id);
          requestAnimationFrame(openPendingNode);
        }}
        searchTokens={flowSearchTokens}
        changeReview={shownChanges}
        flowView={flowView}
        collapseLevel={collapseLevel}
      />

      {/* ── ERD surface chrome (hidden on flow surface) ── */}
      {view === 'graph' && minimapOpen && <div ref={minimapRef} id="minimap-panel" className="minimap" />}
      {/* Graph search bar (graph-flow-search CP2) — mounted while Graph view is active and a model is loaded. */}
      {view === 'graph' && model && (
        <SearchBar
          ref={graphSearchBarRef}
          term={graphSearchTerm}
          onTermChange={term => {
            setGraphSearchTerm(term);
            setGraphSearchSelected(null);
          }}
          includeBody={graphSearchIncludeBody}
          onIncludeBodyChange={includeBody => {
            setGraphSearchIncludeBody(includeBody);
            setGraphSearchSelected(null);
          }}
          matchCount={graphSearchActive ? graphSearchMatchIds.length : null}
          totalCount={model.nodes.length + (graphSearchRemoved?.length ?? 0)}
          onEnter={handleGraphSearchEnter}
          placeholder="Search entities…"
          ariaLabel="Search graph"
          className="viewer-search-bar--graph"
        >
          {graphSearchTable && (
            <div className="graph-search-table">
              <span>{graphSearchTable}</span>
              <CopySchemaName key={graphSearchTable} name={graphSearchTable} kind="table" />
            </div>
          )}
        </SearchBar>
      )}
      {/* Flow search bar (graph-flow-search CP3) — mounted while Flows view is active and diagrams exist. */}
      {view === 'flow' && (flowDiagrams?.length ?? 0) > 0 && (
        <SearchBar
          ref={flowSearchBarRef}
          term={flowSearchTerm}
          onTermChange={setFlowSearchTerm}
          includeBody={flowSearchIncludeBody}
          onIncludeBodyChange={setFlowSearchIncludeBody}
          matchCount={null}
          totalCount={0}
          onEnter={handleFlowSearchEnter}
          placeholder="Search flows…"
          ariaLabel="Search flows"
          className="viewer-search-bar--flow"
        >
          {flowSearchActive && (
            <FlowSearchResults results={flowSearchResults} onSelect={handleFlowSearchSelect} />
          )}
        </SearchBar>
      )}
      {/* Zoom control — Graph view: delegates to GraphView handle */}
      {view === 'graph' && cyReady && (
        <ZoomControl
          percent={zoomPercent}
          onZoomIn={() => graphViewRef.current?.zoomIn()}
          onZoomOut={() => graphViewRef.current?.zoomOut()}
          onSetPercent={(pct) => graphViewRef.current?.setPercent(pct)}
          onReset={() => graphViewRef.current?.resetZoom()}
        />
      )}
      {view === 'graph' && cyReady && (
        <GraphEditBar
          state={graphEdits}
          onUndo={() => graphViewRef.current?.undo()}
          onRedo={() => graphViewRef.current?.redo()}
          onToggleSelectMode={() => graphViewRef.current?.toggleSelectMode()}
          onShowHidden={(ids) => graphViewRef.current?.showHidden(ids)}
        />
      )}
      {/* Zoom control — Flows view: delegates to FlowsView handle (CP23) */}
      {view === 'flow' && (flowDiagrams?.length ?? 0) > 0 && (
        <ZoomControl
          percent={flowZoomPercent}
          onZoomIn={() => flowsViewRef.current?.zoomIn()}
          onZoomOut={() => flowsViewRef.current?.zoomOut()}
          onSetPercent={(pct) => flowsViewRef.current?.setPercent(pct)}
          onReset={() => flowsViewRef.current?.resetZoom()}
        />
      )}
      {branding && (
        <div className="branding-block" ref={brandingRef}>
          {logoSrc && (
            <img className="branding-logo" src={logoSrc} alt={branding.title} />
          )}
          <div className="branding-text">
            <h1 className="branding-title">{branding.title}</h1>
            <p className="branding-subtitle">{branding.subtitle}</p>
          </div>
        </div>
      )}
      {/* ── Shared chrome: help, FAB (all views) ── */}
      <button className="help-toggle" onClick={() => setShowHelp(true)} title="What am I looking at? (?)" aria-label="Help">
        ?
      </button>
      <MermaidZoom />
      <FabMenu
        ref={fabMenuRef}
        view={view}
        hasFlows={(flowDiagrams?.length ?? 0) > 0}
        groupEntries={groupEntries}
        layoutMode={layoutMode}
        minimapOpen={minimapOpen}
        flowView={flowView}
        collapseLevel={collapseLevel}
        onSetView={setView}
        onShowLegend={() => setShowLegend(true)}
        onShowGroups={() => setShowGroups(true)}
        onShowSettings={() => setShowSettings(true)}
        onExportHtml={window.__IGNATIUS_MODE__ === 'static' ? undefined : downloadExport}
        onToggleMinimap={toggleMinimapOpen}
        onToggleLayoutMode={handleToggleLayoutMode}
        onToggleFlowView={handleToggleFlowView}
        onCycleCollapseLevel={handleCycleCollapseLevel}
        onResetLayout={handleResetLayout}
        onToggleDictNav={() => setDictNavOpen(prev => !prev)}
      />
      {showGroups && (
        <Modal title="Groups" onClose={() => setShowGroups(false)}>
          {groupEntries.map(([name, cfg]) => (
            <div key={name} className="group-card">
              <div className="group-card-header">
                <span className="legend-swatch" style={{ background: cfg.color }} />
                <strong>{cfg.label}</strong>
                {groupHidden(name) ? (
                  <button className="group-card-toggle" onClick={() => graphViewRef.current?.showGroups([name])}>Show</button>
                ) : (
                  <button className="group-card-toggle" onClick={() => graphViewRef.current?.hideGroups([name])}>Hide</button>
                )}
              </div>
              {cfg.desc && (
                <div className="doc-body md" dangerouslySetInnerHTML={{ __html: cfg.desc }} />
              )}
            </div>
          ))}
        </Modal>
      )}
      {showLegend && <LegendModal onClose={() => setShowLegend(false)} view={view} themeMode={themeMode} kindPalette={resolveFlowKindPalette(themeMode, model?.theme?.flowKinds)} />}
      {showHelp && <HelpModal view={view} onClose={() => setShowHelp(false)} />}
      {showSettings && <SettingsModal themeMode={themeMode} onSetTheme={setTheme} onClose={() => setShowSettings(false)} />}
      {selected && showEntityModal && (
        <EntityModal
          selected={selected}
          model={model}
          nodeById={modelIndex?.nodeById}
          nodeIdSet={modelIndex?.nodeIdSet}
          entityErrors={appErrorsByEntityId.get(selected.id) ?? []}
          changes={shownEntityChanges?.get(selected.id)}
          onClose={() => { setShowEntityModal(false); setEntityModalOpenedFromFlow(false); closeEntity(); }}
          onNavigate={(id) => {
            if (entityModalOpenedFromFlow) {
              // Flow context: open the target entity in-place (no graph pan).
              // Preserve the fromFlow flag so chained navigations stay in-place.
              // openEntityById pushes ONE history entry, so an FK hop A→B stacks
              // …→A→B and Back returns to A.
              if (modelIndexRef.current?.nodeById.has(id)) openEntityById(id, true);
              else followFlowLink(id);
            } else {
              const target = modelIndexRef.current?.nodeById.get(id);
              if (target) {
                // Push the history entry for the modal switch (single writer),
                // then pan+select in cy. GraphView no longer writes entity=.
                setSelected(target);
                openEntity(id);
                graphViewRef.current?.navigateToEntity(id);
              } else {
                followFlowLink(id);
              }
            }
          }}
          processUsages={entityUsageIndex?.get(selected.id)}
          onNavigateToProcess={(processId) => {
            if (entityModalOpenedFromFlow && flowsViewRef.current) {
              // Flow context: the process dialog opens over the flow as its own entry; Back reopens this one.
              setShowEntityModal(false);
              setEntityModalOpenedFromFlow(false);
              leaveEntity();
              flowsViewRef.current.openFlowToken(`proc:${processId}`);
            } else {
              // A navigation away from the dialog: Back returns to it, so entity= stays on the old entry.
              setShowEntityModal(false);
              jumpToSection(`process:${processId}`);
            }
          }}
          allFlowNodeIds={appAllFlowNodeIds ?? undefined}
        />
      )}
      {branding && (
        <footer className="branding-footer">
          <span className="branding-copyright">
            &copy; {branding.copyright.year} {branding.copyright.holder}
          </span>
          {branding.poweredBy && (
            <span className="branding-powered">
              powered by{' '}
              <a href="https://noorm.dev" target="_blank" rel="noopener noreferrer">
                Noorm
              </a>
            </span>
          )}
        </footer>
      )}
      <div className="side-panel-stack">
        {diff && (
          <ChangesPanel
            review={diff}
            flowDiagrams={flowDiagrams}
            overlay={changeOverlay}
            onOverlayChange={setChangeOverlay}
            collapsed={changesCollapsed}
            onCollapse={() => setChangesCollapsed(true)}
            onExpand={() => setChangesCollapsed(false)}
            onNavigateEntity={handleChangeEntity}
            onOpenDiagram={handleChangeDiagram}
            onRefresh={refreshDiff}
          />
        )}
        <FindingsPanel
          globalErrors={
            view === 'flow'
              ? flowFindings.globalErrors
              : view === 'dict'
                ? [...findings.globalErrors, ...flowFindings.globalErrors]
                : findings.globalErrors
          }
          entityErrors={view === 'flow' ? [] : visibleEntityErrors}
          flowErrors={view === 'flow' || view === 'dict' ? flowFindings.flowErrors : undefined}
          collapsed={panelCollapsed}
          onCollapse={() => setPanelCollapsed(true)}
          onExpand={() => setPanelCollapsed(false)}
          onNavigate={(id) => graphViewRef.current?.panelNavigate(id)}
        />
      </div>
    </div>
  );
}
