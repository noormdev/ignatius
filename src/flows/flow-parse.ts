/**
 * flow-parse.ts — SSADM data flow diagram parser.
 *
 * Discovers flows/*\/  under modelDir; reads process files (*.md with process:
 * frontmatter), shared externals from <modelDir>/externals/*.md, and shared
 * stores from <modelDir>/stores/*.md; builds FlowModel with recursive sub-DFDs
 * (a process file paired with a same-named folder) and composed dotted SSADM
 * numbers.
 *
 * Externals and stores are declared ONCE at the model root (externals/,
 * stores/) and are shared across all diagrams and sub-DFDs. There is no
 * per-DFD externals or stores override.
 *
 * No Node I/O beyond Bun.file / Bun.Glob. Output is FlowParseResult.
 * Not bundled into the React bundle — only called from cli.ts and server.ts.
 */

import type { GlobalError } from '../model/validate';
import { titlelize } from './titlelize';
import { deriveLevels } from './flow-derive-levels';
import { md, isRecord, parseFrontmatter, normalizedLabel } from './flow-markdown';
import { parseClusters, expandClusterEdges, toClusterDataMap } from './flow-clusters';
import type { FlowCluster } from './flow-clusters';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FlowEndpoint = {
    kind: 'ext' | 'db' | 'cache' | 'queue' | 'file' | 'doc' | 'manual' | 'other' | 'proc';
    name: string;
    raw: string;
};

export type FlowData = string | string[];

export type FlowEdge = {
    from: FlowEndpoint;
    to: FlowEndpoint;
    data: FlowData;
    flowId: string;
    /** Optional prose label, independent of `data:`. Drives the chip text on the
     *  canvas and the dictionary's IoTable when present; falls back to a
     *  column-preview rendering when absent. */
    label?: string;
    /** Set on an edge produced by expanding a `cluster:<slug>` entry — the
     *  cluster's slug and label, regardless of whether the reference resolves. */
    cluster?: { slug: string; label: string };
    /** Set only on an edge expanded from an unresolved `cluster:` reference —
     *  never on an ordinary `db:` edge. Each value names the `flow.*` rule the
     *  validator raises and strips the edge for: `unknown_cluster` →
     *  `flow.unknown_cluster`, `cluster_member_unknown` →
     *  `flow.cluster_member_unknown`, `cluster_no_members` →
     *  `flow.cluster_no_members`. */
    clusterIssue?: 'unknown_cluster' | 'cluster_member_unknown' | 'cluster_no_members';
};

/** One row in a process example table. Values are plain scalars. */
export type FlowExampleRow = Record<string, string | number | boolean>;

/** One annotated data flow in a process `examples:` block (in or out direction). */
export type FlowExample = {
    /** Source token for in-flows (e.g. `ext:Customer`). */
    from?: string;
    /** Destination token for out-flows (e.g. `db:Payment`). */
    to?: string;
    /** Human label for the flow (mirrors the process `inputs/outputs` `data` label). */
    label?: string;
    /** Sample rows to display as a table. */
    rows: FlowExampleRow[];
};

export type FlowProcess = {
    id: string;
    label: string;
    number?: number;
    dottedNumber: string;
    inputs: FlowEdge[];
    outputs: FlowEdge[];
    body: string;
    bodyHtml: string;
    hasSubDfd: boolean;
    flowId: string;
    description?: string;
    /** Optional in/out data examples for rendering as tables in the process dialog. */
    examples?: { in: FlowExample[]; out: FlowExample[] };
};

export type FlowExternal = {
    id: string;
    label: string;
    /** Optional kind from `kind:` frontmatter. Absent → conventional green external color. */
    kind?: FlowStoreRef['kind'];
    body: string;
    bodyHtml: string;
    flowId: string;
    description?: string;
};

export const FLOW_STORE_KINDS = ['db', 'cache', 'queue', 'file', 'doc', 'manual', 'other'] as const;

export type FlowStoreRef = {
    kind: (typeof FLOW_STORE_KINDS)[number];
    /** Slug / identifier — used as the identity key (e.g. from `cache:orders-cache`). */
    name: string;
    /** Human-readable display label. Resolved as: title: frontmatter → titlelize(name).
     *  Falls back to `name` when no stores/*.md description is present. */
    displayName: string;
    body?: string;
    bodyHtml?: string;
    flowId: string;
    description?: string;
};

export type FlowDiagram = {
    id: string;
    /** Human-readable display title. Derived from titlelize(id) at parse time.
     *  Always use this for display; keep `id` for routing/lookup. */
    title: string;
    /** `description:` from the frontmatter of the diagram folder's index file
     *  (`flows/<dfd>/index.md`). Absent when the author wrote none; a sub-DFD's
     *  owning process `description:` is the display fallback, not copied here. */
    description?: string;
    processes: FlowProcess[];
    externals: FlowExternal[];
    storeRefs: FlowStoreRef[];
    edges: FlowEdge[];
    subDfds: FlowDiagram[];
};

export type FlowModel = {
    diagrams: FlowDiagram[];
    modelDir: string;
    /** The complete root external registry (all defined externals/ entries).
     *  Used by the validator's global-namespace checks (ambiguous_endpoint,
     *  unknown_external) so they see ALL defined externals, not just the
     *  referenced ones included in each diagram's externals array. */
    externals: FlowExternal[];
    /** The complete model-root clusters/ registry. Empty when no clusters/
     *  folder exists — never an error. */
    clusters: FlowCluster[];
};

export type FlowParseResult = {
    flowModel: FlowModel;
    globalErrors: GlobalError[];
};

// Used internally during resolution; full resolution lives in CP-3.
type EndpointContext = {
    externals: Set<string>;
    storeRefs: Map<string, FlowStoreRef>;
    processes: Set<string>;
};

// ---------------------------------------------------------------------------
// Endpoint string parsing
// ---------------------------------------------------------------------------

const VALID_KINDS_LIST: readonly string[] = ['ext', 'db', 'cache', 'queue', 'file', 'doc', 'manual', 'other', 'proc'];
const VALID_KINDS = new Set<string>(VALID_KINDS_LIST);

function isFlowKind(s: string): s is FlowEndpoint['kind'] {
    return VALID_KINDS.has(s);
}

// Known kinds that may appear in stores/*.md frontmatter (excludes 'db' and 'proc').
type KnownStoreKind = Exclude<FlowStoreRef['kind'], 'db'>;
const KNOWN_STORE_KIND_SET = new Set<string>(FLOW_STORE_KINDS.filter(kind => kind !== 'db'));

function isKnownStoreKind(v: unknown): v is KnownStoreKind {
    return typeof v === 'string' && KNOWN_STORE_KIND_SET.has(v);
}

function parseKind(raw: string): FlowEndpoint['kind'] | null {
    const colon = raw.indexOf(':');
    if (colon === -1) return null;
    const prefix = raw.slice(0, colon);
    if (isFlowKind(prefix)) return prefix;
    return null;
}

/**
 * Parse a raw endpoint string into a FlowEndpoint.
 *
 * Qualified (kind:name) → parse directly.
 * Bare name (no prefix) → set kind 'proc' provisionally (full resolution in CP-3).
 */
function parseEndpoint(raw: string): FlowEndpoint {
    const colon = raw.indexOf(':');
    if (colon !== -1) {
        const prefix = raw.slice(0, colon);
        if (isFlowKind(prefix)) {
            return {
                kind: prefix,
                name: raw.slice(colon + 1).trim(),
                raw,
            };
        }
    }
    // Bare name — provisional kind 'proc' (CP-3 does full resolution + ambiguity)
    return { kind: 'proc', name: raw.trim(), raw };
}

// ---------------------------------------------------------------------------
// Exported stub for CP-3 endpoint resolution
// ---------------------------------------------------------------------------

export type EndpointContextPublic = {
    externals: Set<string>;
    storeKindByName: Map<string, FlowEndpoint['kind']>;
    processes: Set<string>;
};

/**
 * resolveEndpoint — pure; splits on ':' prefix to determine kind.
 *
 * Qualified (kind:Name) → resolves directly without ambiguity check.
 * Returns null only when the qualified kind is unknown (shouldn't happen
 * if parseEndpoint ran first, but defensive).
 *
 * Bare (no prefix) → checks uniqueness across three namespaces:
 *   - externals (ext:Name)
 *   - storeRefs by name (any non-db/non-proc kind)
 *   - processes (proc:Name)
 * Unique match → resolves with that kind.
 * Zero matches → null (caller emits flow.unknown_process or similar).
 * Multiple matches (collision) → null (caller emits flow.ambiguous_endpoint).
 *
 * Comparison is against the resolved `kind:name` form so spelling variants
 * that yield the same pair are treated identically.
 */
export function resolveEndpoint(
    raw: string,
    context: EndpointContextPublic,
): FlowEndpoint | null {
    const trimmed = raw.trim();
    const kind = parseKind(trimmed);

    // Qualified — resolve directly.
    if (kind !== null) {
        const colon = trimmed.indexOf(':');
        const name = trimmed.slice(colon + 1).trim();
        return { kind, name, raw };
    }

    // Bare name — search all three namespaces for a unique match.
    const name = trimmed;
    const matches: FlowEndpoint[] = [];

    if (context.externals.has(name)) {
        matches.push({ kind: 'ext', name, raw });
    }

    // Check store namespaces: storeKindByName maps name → kind (non-db, non-proc)
    const storeKind = context.storeKindByName.get(name);
    if (storeKind !== undefined) {
        matches.push({ kind: storeKind, name, raw });
    }

    if (context.processes.has(name)) {
        matches.push({ kind: 'proc', name, raw });
    }

    if (matches.length === 1) {
        return matches[0]!;
    }

    // Zero matches or collision → null (caller emits appropriate rule)
    return null;
}

// ---------------------------------------------------------------------------
// Frontmatter parsing helpers
// ---------------------------------------------------------------------------

/**
 * Parse a process `examples:` frontmatter value into a typed structure.
 * Defensive: missing/malformed entries produce empty arrays rather than errors.
 * Returns undefined when the value is absent (no `examples` field in frontmatter).
 */
export function parseProcessExamples(
    raw: unknown,
): { in: FlowExample[]; out: FlowExample[] } | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!isRecord(raw)) return undefined;

    function parseExampleList(list: unknown): FlowExample[] {
        if (!Array.isArray(list)) return [];
        const result: FlowExample[] = [];
        for (const item of list) {
            if (!isRecord(item)) continue;
            const from = typeof item['from'] === 'string' ? item['from'] : undefined;
            const to = typeof item['to'] === 'string' ? item['to'] : undefined;
            const label = typeof item['label'] === 'string' ? item['label'] : undefined;
            const rows = parseExampleRows(item['rows']);
            result.push({ ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}), ...(label !== undefined ? { label } : {}), rows });
        }
        return result;
    }

    function parseExampleRows(rowsRaw: unknown): FlowExampleRow[] {
        if (!Array.isArray(rowsRaw)) return [];
        const result: FlowExampleRow[] = [];
        for (const row of rowsRaw) {
            if (!isRecord(row)) continue;
            const typed: FlowExampleRow = {};
            for (const [k, v] of Object.entries(row)) {
                if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                    typed[k] = v;
                }
            }
            result.push(typed);
        }
        return result;
    }

    return {
        in: parseExampleList(raw['in']),
        out: parseExampleList(raw['out']),
    };
}

// ---------------------------------------------------------------------------
// Edge building from process inputs/outputs
// ---------------------------------------------------------------------------

type RawEdgeItem = {
    from?: string;
    to?: string;
    data?: FlowData | Record<string, FlowData>;
    label?: string;
};

const CLUSTER_PREFIX = 'cluster:';

/** Narrows a raw `data:` value to the plain-edge shape (string or string
 *  array). A map — the `cluster:` entry shape, or a typo missing that prefix
 *  on a plain `db:`/`ext:` entry — is not a valid FlowData and collapses to
 *  empty rather than leaking an object into the rendered chip. */
function toEdgeData(raw: unknown): FlowData {
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw) && raw.every((v): v is string => typeof v === 'string')) return raw;
    return '';
}

function buildEdgeFromInput(
    item: RawEdgeItem,
    processId: string,
    flowId: string,
    clusters: Map<string, FlowCluster>,
): FlowEdge[] {
    if (typeof item.from !== 'string') return [];
    const to: FlowEndpoint = { kind: 'proc', name: processId, raw: `proc:${processId}` };
    if (item.from.startsWith(CLUSTER_PREFIX)) {
        const slug = item.from.slice(CLUSTER_PREFIX.length);
        const dataMap = toClusterDataMap(item.data);
        return expandClusterEdges(slug, dataMap, item.label, clusters, 'input', to, flowId);
    }
    const from = parseEndpoint(item.from);
    const data = toEdgeData(item.data);
    const label = normalizedLabel(item.label);
    return [{ from, to, data, flowId, ...(label !== undefined ? { label } : {}) }];
}

function buildEdgeFromOutput(
    item: RawEdgeItem,
    processId: string,
    flowId: string,
    clusters: Map<string, FlowCluster>,
): FlowEdge[] {
    if (typeof item.to !== 'string') return [];
    const from: FlowEndpoint = { kind: 'proc', name: processId, raw: `proc:${processId}` };
    if (item.to.startsWith(CLUSTER_PREFIX)) {
        const slug = item.to.slice(CLUSTER_PREFIX.length);
        const dataMap = toClusterDataMap(item.data);
        return expandClusterEdges(slug, dataMap, item.label, clusters, 'output', from, flowId);
    }
    const to = parseEndpoint(item.to);
    const data = toEdgeData(item.data);
    const label = normalizedLabel(item.label);
    return [{ from, to, data, flowId, ...(label !== undefined ? { label } : {}) }];
}

function collectStoreRefsFromEdges(
    edges: FlowEdge[],
    flowId: string,
    storeBodyByKindName: Map<string, { displayName: string; body: string; bodyHtml: string; description?: string }>,
): FlowStoreRef[] {
    const seen = new Map<string, FlowStoreRef>();
    for (const edge of edges) {
        for (const ep of [edge.from, edge.to]) {
            if (ep.kind === 'proc' || ep.kind === 'ext') continue;
            const key = `${ep.kind}:${ep.name}`;
            if (seen.has(key)) continue;
            const stored = storeBodyByKindName.get(key);
            const ref: FlowStoreRef = {
                kind: ep.kind,
                name: ep.name,
                // Display name: from stores/ description (with title: override) or titlelize(slug)
                displayName: stored?.displayName ?? titlelize(ep.name),
                flowId,
                ...(stored !== undefined ? { body: stored.body, bodyHtml: stored.bodyHtml } : {}),
                ...(stored?.description !== undefined ? { description: stored.description } : {}),
            };
            seen.set(key, ref);
        }
    }
    return Array.from(seen.values());
}

// ---------------------------------------------------------------------------
// External description loading
// ---------------------------------------------------------------------------

type ExternalDef = { label: string; kind?: FlowStoreRef['kind']; body: string; bodyHtml: string; description?: string };

/**
 * Read an `externals/*.md` folder into a map of `extId → {label, body, html}`.
 * Reads from the model-root `externals/` directory; shared across all diagrams.
 * Missing folder → empty map.
 */
async function readExternalsDir(
    dir: string,
    globalErrors: GlobalError[],
    indexFileName: string,
): Promise<Map<string, ExternalDef>> {
    const map = new Map<string, ExternalDef>();
    const glob = new Bun.Glob('*.md');
    try {
        for await (const extPath of glob.scan(dir)) {
            if (extPath === indexFileName) continue;
            const extFilePath = `${dir}/${extPath}`;
            try {
                const content = await Bun.file(extFilePath).text();
                const { frontmatter, body } = parseFrontmatter(content);
                const externalField = frontmatter['external'];
                if (typeof externalField !== 'string') {
                    globalErrors.push({
                        ruleId: 'parse.missing_id',
                        severity: 'error',
                        omitted: { kind: 'file', id: extFilePath },
                        reason: `External file "${extFilePath}" has no "external" field in frontmatter.`,
                    });
                    continue;
                }
                // Resolve display label: title: (explicit) → external: value → titlelize(id)
                const extId = extPath.replace(/\.md$/, '');
                const extTitleOverride = frontmatter['title'];
                const resolvedExtLabel =
                    typeof extTitleOverride === 'string' && extTitleOverride.trim()
                        ? extTitleOverride.trim()
                        : externalField || titlelize(extId);
                // Optional kind: coloring hint; absent → conventional green external color.
                const extRawKind = frontmatter['kind'];
                const extKind: FlowStoreRef['kind'] | undefined =
                    isKnownStoreKind(extRawKind) ? extRawKind : undefined;
                const extRawDescription = frontmatter['description'];
                const extDescription = typeof extRawDescription === 'string' ? extRawDescription : undefined;
                map.set(extId, {
                    label: resolvedExtLabel,
                    kind: extKind,
                    body,
                    bodyHtml: md.render(body),
                    ...(extDescription !== undefined ? { description: extDescription } : {}),
                });
            } catch (err) {
                globalErrors.push({
                    ruleId: 'parse.invalid_yaml',
                    severity: 'error',
                    omitted: { kind: 'file', id: extFilePath },
                    reason: `Cannot parse "${extFilePath}": ${err instanceof Error ? err.message : String(err)}`,
                });
            }
        }
    } catch {
        // directory does not exist — skip
    }
    return map;
}

// ---------------------------------------------------------------------------
// Diagram description (folder index file frontmatter)
// ---------------------------------------------------------------------------

/**
 * The index file doubles as the generated router (`ignatius index`), which
 * owns only its `<ignatius-*>` regions — a hand-authored frontmatter block
 * above them survives regeneration, so it is where a folder describes itself.
 * A router-only file has no frontmatter and yields no description.
 */
async function readDiagramDescription(
    folderPath: string,
    indexFileName: string,
    globalErrors: GlobalError[],
): Promise<string | undefined> {
    const indexPath = `${folderPath}/${indexFileName}`;
    const file = Bun.file(indexPath);
    if (!(await file.exists())) return undefined;
    const content = await file.text();
    if (!content.startsWith('---\n')) return undefined;
    try {
        return normalizedLabel(parseFrontmatter(content).frontmatter['description']);
    } catch (err) {
        globalErrors.push({
            ruleId: 'parse.invalid_yaml',
            severity: 'error',
            omitted: { kind: 'file', id: indexPath },
            reason: `Cannot parse "${indexPath}": ${err instanceof Error ? err.message : String(err)}`,
        });
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// Parse a single DFD folder (recursive)
// ---------------------------------------------------------------------------

async function parseDiagramFolder(
    diagramId: string,
    folderPath: string,
    parentDottedNumbers: number[],
    visitedPaths: Set<string>,
    rootExternals: Map<string, ExternalDef>,
    rootStoreBodyByKindName: Map<string, { displayName: string; body: string; bodyHtml: string; description?: string }>,
    clusters: Map<string, FlowCluster>,
    globalErrors: GlobalError[],
    indexFileName: string,
): Promise<FlowDiagram> {
    // Cycle guard: refuse to re-enter an ancestor folder
    const resolved = folderPath;
    if (visitedPaths.has(resolved)) {
        // Silently return empty diagram rather than looping
        return {
            id: diagramId,
            title: titlelize(diagramId),
            processes: [],
            externals: [],
            storeRefs: [],
            edges: [],
            subDfds: [],
        };
    }
    const nextVisited = new Set(visitedPaths);
    nextVisited.add(resolved);

    const flowId = diagramId;

    // --- Discover process .md files and sub-DFD folders at this level ---
    // List all direct children (non-underscore files and directories)
    const processGlob = new Bun.Glob('*.md');
    const processFiles: string[] = [];
    try {
        for await (const filePath of processGlob.scan(folderPath)) {
            processFiles.push(filePath);
        }
    } catch {
        // folder doesn't exist
    }

    // Sort for stable folder-order fallback numbering
    processFiles.sort();

    const allEdges: FlowEdge[] = [];
    const processes: FlowProcess[] = [];
    const subDfds: FlowDiagram[] = [];

    for (let i = 0; i < processFiles.length; i++) {
        const fileName = processFiles[i]!;
        if (fileName === indexFileName) continue;
        const filePath = `${folderPath}/${fileName}`;
        const processId = fileName.replace(/\.md$/, '');

        let frontmatter: Record<string, unknown>;
        let body: string;
        try {
            const content = await Bun.file(filePath).text();
            const parsed = parseFrontmatter(content);
            frontmatter = parsed.frontmatter;
            body = parsed.body;
        } catch (err) {
            globalErrors.push({
                ruleId: 'parse.invalid_yaml',
                severity: 'error',
                omitted: { kind: 'file', id: filePath },
                reason: `Cannot parse "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
        }

        const processLabel = frontmatter['process'];
        if (typeof processLabel !== 'string') {
            // Not a process file (no process: field) — skip silently
            // (could be a README.md or other doc)
            continue;
        }

        const rawDescription = frontmatter['description'];
        const processDescription = typeof rawDescription === 'string' ? rawDescription : undefined;

        // Resolve display label: title: (explicit) → process: value → titlelize(id)
        const titleOverride = frontmatter['title'];
        const resolvedProcessLabel =
            typeof titleOverride === 'string' && titleOverride.trim()
                ? titleOverride.trim()
                : processLabel || titlelize(processId);

        // Local number: authored number: field, else folder-order (1-indexed)
        const rawNumber = frontmatter['number'];
        const localNumber: number | undefined =
            typeof rawNumber === 'number' ? rawNumber : undefined;
        const folderOrderNumber = i + 1;
        const effectiveLocalNumber = localNumber ?? folderOrderNumber;

        // Compose dottedNumber by joining parent path numbers + this local number
        const dottedParts = [...parentDottedNumbers, effectiveLocalNumber];
        const dottedNumber = dottedParts.join('.');

        // Parse inputs / outputs
        const rawInputs = frontmatter['inputs'];
        const rawOutputs = frontmatter['outputs'];

        const inputItems: RawEdgeItem[] = Array.isArray(rawInputs)
            ? rawInputs.filter((x): x is RawEdgeItem => {
                if (isRecord(x)) return true;
                globalErrors.push({
                    ruleId: 'parse.invalid_yaml',
                    severity: 'error',
                    omitted: { kind: 'file', id: filePath },
                    reason: `inputs entry in "${filePath}" is not an object: ${JSON.stringify(x)}`,
                });
                return false;
            })
            : [];
        const outputItems: RawEdgeItem[] = Array.isArray(rawOutputs)
            ? rawOutputs.filter((x): x is RawEdgeItem => {
                if (isRecord(x)) return true;
                globalErrors.push({
                    ruleId: 'parse.invalid_yaml',
                    severity: 'error',
                    omitted: { kind: 'file', id: filePath },
                    reason: `outputs entry in "${filePath}" is not an object: ${JSON.stringify(x)}`,
                });
                return false;
            })
            : [];

        const inputEdges: FlowEdge[] = [];
        const outputEdges: FlowEdge[] = [];

        for (const item of inputItems) {
            inputEdges.push(...buildEdgeFromInput(item, processId, flowId, clusters));
        }
        for (const item of outputItems) {
            outputEdges.push(...buildEdgeFromOutput(item, processId, flowId, clusters));
        }

        allEdges.push(...inputEdges, ...outputEdges);

        // Check for a same-named sub-folder (sub-DFD)
        const subFolderPath = `${folderPath}/${processId}`;
        // Detect sub-DFD: scan for .md files in the same-named folder
        let hasSubDfd = false;
        const subFolderGlob = new Bun.Glob('*.md');
        const subItems: string[] = [];
        try {
            for await (const item of subFolderGlob.scan(subFolderPath)) {
                subItems.push(item);
            }
            hasSubDfd = subItems.length > 0;
        } catch {
            hasSubDfd = false;
        }

        // Parse optional examples: { in: [...], out: [...] } block
        const parsedExamples = parseProcessExamples(frontmatter['examples']);

        processes.push({
            id: processId,
            label: resolvedProcessLabel,
            ...(localNumber !== undefined ? { number: localNumber } : {}),
            dottedNumber,
            inputs: inputEdges,
            outputs: outputEdges,
            body,
            bodyHtml: md.render(body),
            hasSubDfd,
            flowId,
            ...(processDescription !== undefined ? { description: processDescription } : {}),
            ...(parsedExamples ? { examples: parsedExamples } : {}),
        });

        // Recurse into sub-DFD if it exists
        if (hasSubDfd) {
            const subDiagram = await parseDiagramFolder(
                processId,
                subFolderPath,
                dottedParts,
                nextVisited,
                rootExternals,
                rootStoreBodyByKindName,
                clusters,
                globalErrors,
                indexFileName,
            );
            subDfds.push(subDiagram);
        }
    }

    // Externals: only externals that are BOTH referenced by this diagram's edges
    // AND defined in the root registry. This is the RENDERED set — what the viewer
    // shows as actors. Defined-but-unreferenced externals are intentionally absent
    // so a model with 20 registered externals but 3 used in flows only renders 3.
    // The validator's global-namespace checks (ambiguous_endpoint, unknown_external)
    // use FlowModel.externals (the full root registry) instead of this per-diagram set.
    const referencedExtNames = new Set<string>();
    for (const e of allEdges) {
        if (e.from.kind === 'ext') referencedExtNames.add(e.from.name);
        if (e.to.kind === 'ext') referencedExtNames.add(e.to.name);
    }
    const externals: FlowExternal[] = [];
    for (const name of referencedExtNames) {
        const def = rootExternals.get(name);
        if (!def) continue; // referenced but not defined → validator flags unknown_external
        externals.push({
            id: name,
            label: def.label,
            kind: def.kind,
            body: def.body,
            bodyHtml: def.bodyHtml,
            flowId,
            ...(def.description !== undefined ? { description: def.description } : {}),
        });
    }

    // Build deduplicated store refs from all collected edges using the shared root store registry
    const storeRefs = collectStoreRefsFromEdges(allEdges, flowId, rootStoreBodyByKindName);

    const description = await readDiagramDescription(folderPath, indexFileName, globalErrors);

    return {
        id: diagramId,
        title: titlelize(diagramId),
        ...(description !== undefined ? { description } : {}),
        processes,
        externals,
        storeRefs,
        edges: allEdges,
        subDfds,
    };
}

// ---------------------------------------------------------------------------
// parseFlows — top-level entry
// ---------------------------------------------------------------------------

export async function parseFlows(modelDir: string, indexFileName = 'index.md'): Promise<FlowParseResult> {
    const globalErrors: GlobalError[] = [];
    const diagrams: FlowDiagram[] = [];

    const flowsRoot = `${modelDir}/flows`;

    // Shared clusters declared once at <modelDir>/clusters/ — usable by any DFD.
    // Parsed regardless of whether flows/ exists, so a clusters-only model still
    // reports its registry.
    const clusters = await parseClusters(modelDir, globalErrors, indexFileName);
    const clustersList = Array.from(clusters.values());

    // Discover top-level DFD folders under flows/
    const topLevelGlob = new Bun.Glob('*');
    const diagramFolders: string[] = [];

    try {
        for await (const entry of topLevelGlob.scan({ cwd: flowsRoot, onlyFiles: false })) {
            // Collect all entries; the isDirectory probe below filters to real
            // folders. Skip dot-prefixed entries (e.g. .DS_Store).
            if (entry.startsWith('.')) continue;
            diagramFolders.push(entry);
        }
    } catch {
        // flows/ directory does not exist — return empty model
        return {
            flowModel: { diagrams: [], modelDir, externals: [], clusters: clustersList },
            globalErrors,
        };
    }

    diagramFolders.sort();

    // Shared externals declared once at <modelDir>/externals/ — usable by any DFD
    // at any depth (passed down the recursion).
    const rootExternals = await readExternalsDir(`${modelDir}/externals`, globalErrors, indexFileName);

    // Shared stores declared once at <modelDir>/stores/ — usable by any DFD.
    const rootStoreBodyByKindName = new Map<string, { displayName: string; body: string; bodyHtml: string; description?: string }>();
    const storeGlob = new Bun.Glob('*.md');
    const storesDir = `${modelDir}/stores`;
    try {
        for await (const storePath of storeGlob.scan(storesDir)) {
            if (storePath === indexFileName) continue;
            const storeFilePath = `${storesDir}/${storePath}`;
            try {
                const content = await Bun.file(storeFilePath).text();
                const { frontmatter, body } = parseFrontmatter(content);
                const rawKind = frontmatter['kind'];
                // Accept recognised kinds; anything else (absent / unrecognised) → 'other'.
                const kind: FlowStoreRef['kind'] = isKnownStoreKind(rawKind) ? rawKind : 'other';
                const storeName = storePath.replace(/\.md$/, '');
                const key = `${kind}:${storeName}`;
                // Resolve display name: title: (explicit) → titlelize(slug)
                const storeTitleOverride = frontmatter['title'];
                const resolvedDisplayName =
                    typeof storeTitleOverride === 'string' && storeTitleOverride.trim()
                        ? storeTitleOverride.trim()
                        : titlelize(storeName);
                const storeRawDescription = frontmatter['description'];
                const storeDescription = typeof storeRawDescription === 'string' ? storeRawDescription : undefined;
                rootStoreBodyByKindName.set(key, {
                    displayName: resolvedDisplayName,
                    body,
                    bodyHtml: md.render(body),
                    ...(storeDescription !== undefined ? { description: storeDescription } : {}),
                });
            } catch (err) {
                globalErrors.push({
                    ruleId: 'parse.invalid_yaml',
                    severity: 'error',
                    omitted: { kind: 'file', id: storeFilePath },
                    reason: `Cannot parse "${storeFilePath}": ${err instanceof Error ? err.message : String(err)}`,
                });
            }
        }
    } catch {
        // stores/ directory does not exist — skip
    }

    for (const diagramName of diagramFolders) {
        const diagramPath = `${flowsRoot}/${diagramName}`;
        // Verify it is actually a folder by scanning it
        const checkGlob = new Bun.Glob('*');
        let isDirectory = false;
        try {
            // Attempt to iterate; if it errors it's likely a file
            // We only want directories here
            const iter = checkGlob.scan({ cwd: diagramPath, onlyFiles: false });
            await iter.next();
            isDirectory = true; // scan didn't throw
            // Don't drain the iterator — we'll re-scan in parseDiagramFolder
        } catch {
            isDirectory = false;
        }
        if (!isDirectory) continue;

        const diagram = await parseDiagramFolder(
            diagramName,
            diagramPath,
            [],
            new Set<string>([flowsRoot]),
            rootExternals,
            rootStoreBodyByKindName,
            clusters,
            globalErrors,
            indexFileName,
        );
        diagrams.push(diagram);
    }

    // Build the full root external registry list — used by the validator's global
    // namespace checks (unknown_external, ambiguous_endpoint) so they can see ALL
    // defined externals regardless of which ones each diagram references.
    const rootExternalsList: FlowExternal[] = [];
    for (const [name, def] of rootExternals) {
        rootExternalsList.push({
            id: name,
            label: def.label,
            kind: def.kind,
            body: def.body,
            bodyHtml: def.bodyHtml,
            flowId: '',
            ...(def.description !== undefined ? { description: def.description } : {}),
        });
    }

    const rawFlowModel: FlowModel = { diagrams, modelDir, externals: rootExternalsList, clusters: clustersList };
    const flowModel = deriveLevels(rawFlowModel);

    return {
        flowModel,
        globalErrors,
    };
}
