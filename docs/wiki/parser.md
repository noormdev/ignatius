---
type: Domain
description: Parses an ignatius model root into a typed Model, derives classification/cardinality by structure, builds lookup indices, and diffs the model against an approved baseline for change review, with per-item reasons, first-seen times, per-target approval, and viewer feedback.
tags: [model, markdown, mermaid, derivation, change-review]
---

# parser

## What it does

[`src/model/parse.ts`](../../src/model/parse.ts) is the trust boundary between hand-authored model files and everything the app renders: it is the only place in the codebase that reads model source files off disk, and the only place that derives `classification`, edge `identifying`, and `cardinality` from structure rather than trusting whatever a hand-written frontmatter field claims. Without it, the CLI's validator, the live viewer, and the static export would each have to re-derive those fields themselves, or trust stale hand-written values that silently drift from the data.

`parseModels(dir)` turns a model root (`ignatius.yml` plus `data/`, `groups/`) into that trusted `Model`: entity nodes, edges, groups, subtype clusters, theme, and branding, plus each entity's markdown body (including `[[wiki-links]]`) rendered to HTML. It returns `ParseResult = { model, globalErrors }` only; a caller that needs O(1) lookups over the result calls `buildModelIndex(model)` ([`src/model/model-index.ts`](../../src/model/model-index.ts)) separately to get a `ModelIndex` — nodes, edges, keys, and clusters by id instead of scanning arrays.

Every consumer in the repo (`cli`, `server`, `validate`, `frontend`, `flows`, `generators`) sits downstream of this one function.

The same directory also holds the change-review files. [`src/model/change-store.ts`](../../src/model/change-store.ts) keeps a snapshot of the parsed model and flows at the last approval (the baseline) in `<model>/.ignatius/baseline.json`. [`src/model/change-review.ts`](../../src/model/change-review.ts) diffs the current parse against that baseline and checks the difference against hand-written change notes in `.ignatius/changes/*.md`. A note can give a reason per entity, column, diagram, and node. `.ignatius/seen.json` records when each pending item first appeared and which targets were approved piecemeal; `.ignatius/feedback/*.md` holds the reviewer's rejections and comments, which the review carries and `ignatius feedback` prints. [`src/model/baseline-patch.ts`](../../src/model/baseline-patch.ts) builds the baseline for a per-target approval. A reviewer sees what changed from the diff and why from the notes, and each source exposes what the other omitted: an unexplained change, or a note that names something that did not change. Without the baseline, "changed since approved" has no reference point, and a version-control diff cannot supply one for a model folder outside a repository.

## How it works

**`parseModels` runs its derivation stages in a fixed order; classification and body rendering share one stage because neither depends on the other.**

```mermaid
flowchart TD
    Config["read ignatius.yml → theme, branding, _meta"] --> Groups["scan groups/*.md → GroupConfig map"]
    Groups --> Scan["scan data/**/*.md → RawNode + RawEdge"]
    Scan --> Identify["derive edge.identifying (FK cols ⊆ child pk)"]
    Identify --> ClassifyRender["per node: deriveClassification + render bodyHtml/bodyLinks"]
    ClassifyRender --> Cardinality["deriveCardinality per edge, needs classification + AKs"]
    Cardinality --> ModelOut["assemble Model"]
```

`identifying` must exist before classification runs (the Associative/Dependent rules count identifying parents per node), and classification must exist before cardinality (the Subtype special case). Body rendering has no data dependency on classification, only on every node id being known so `[[…]]` targets can resolve; both are computed in the same per-node pass (parse.ts:487-504). Both the `groups/*.md` scan and the `data/**/*.md` scan skip a file whose basename equals `_meta.indexFile` (default `index.md`, overridable via `ignatius.yml`'s `index_file:` key, which must be a bare `.md` filename with no path separators or the parser raises `config.index_file_ext` / `config.index_file_path`): the groups scan skips it silently, the data scan additionally re-parses its frontmatter and raises `config.index_file_entity` if that reserved file declares an `entity:` field.

### Two-pass body rendering

**Body markdown renders only after every entity id is known, so a `[[Target]]` link can be told apart from a typo.**

```mermaid
flowchart LR
    Pass1["pass 1: scan data/**/*.md → RawNode.body (raw), collect all entity ids"] --> KnownIds["knownIds: entity ids + flow node file names"]
    KnownIds --> Pass2["pass 2: md.render(rawNode.body, env) per node"]
    Pass2 --> Known{"canonicalTarget(target, knownIds)?"}
    Known -->|id| Link["a.entity-link href=#entity-Id"]
    Known -->|null| Missing["span.entity-link--missing"]
    Pass2 --> BodyLinks["env.links minus flow-node hits → ModelNode.bodyLinks; column desc → descHtml"]
```

`wikiLinkPlugin` ([`src/model/wikilink.ts`](../../src/model/wikilink.ts)) is a markdown-it inline rule registered before the `link` rule, so `[[…]]` is recognized ahead of standard link syntax. It never raises an error itself: an unresolved target renders as a non-navigating span, and is reported separately by `validate.ts`'s `body.unknown_link` rule.

### Mermaid fences

`mermaidFencePlugin` ([`src/model/markdown-mermaid.ts`](../../src/model/markdown-mermaid.ts)) wraps the markdown-it `fence` renderer. A fence whose info string starts with the word `mermaid` renders as `<div class="mermaid-diagram">` holding the HTML-escaped source; every other fence goes to the previous `fence` rule, so shiki highlighting is unchanged. The parser never runs Mermaid: the browser renders the placeholders ([`src/app/hooks/useMermaid.ts`](../../src/app/hooks/useMermaid.ts)). `parse.ts` registers it with `md.use(mermaidFencePlugin)` after `wikiLinkPlugin`, and [`src/flows/flow-markdown.ts`](../../src/flows/flow-markdown.ts) registers it on its own `MarkdownIt` instance too, so flow bodies render mermaid fences the same way.

### Baseline lifecycle

**The baseline file is created from the current parse when absent or unreadable, and afterward only an approval (full or per target), or a rebuild after an unreadable file, rewrites it.**

```mermaid
stateDiagram-v2
    %% source: docs/design/model-change-review.md (Lifecycle), src/model/change-store.ts
    [*] --> NoBaseline
    NoBaseline --> Stored: ensureBaseline writes current snapshot
    NoBaseline --> Stored: approve writes current snapshot
    Stored --> NoBaseline: readBaseline finds unparseable or wrong-shape file
    Stored --> Stored: approve writes current snapshot, deletes notes
    Stored --> Stored: approveTargets patches the named targets in
```

`readBaseline` returns `null` for a missing file, invalid JSON, or a value that fails `isSnapshot` (`version === 1`, an object `model`, an array `flows`); `ensureBaseline` then rebuilds it. `writeBaseline` creates `.ignatius/`, calls `ensureGitignore`, and writes through a temp file plus `rename`. `ensureGitignore` appends `.ignatius/` to `<model>/.gitignore` unless a line already matches. Concurrent `ensureBaseline` calls for one model directory share a single in-flight promise (`pendingBaselines`), so the server's startup call and the first `/api/model` request do not both append to that ignore file.

`approve` also deletes `seen.json`. `approveTargets` instead writes `patchBaseline(baseline, current, targets, held)`: a copy of the baseline in which only the named entities (with the relationships and subtype clusters they take part in), flow nodes, arrows, and diagrams take their current form. A node target leaves the arrows into and out of it pending; an arrow target (`{ diagramPath, dataflow }`) swaps every baseline edge whose `dataflowName` matches. It throws `ApproveError` and writes nothing unless exactly the items on those targets leave the diff; `held` holds rejected entity ids, so relationships that touch a rejected entity stay pending; `approveAll` keeps arrows that touch a rejected node pending because their items carry `rejected` and it leaves them out of the targets. It then records the approved targets in `seen.json`, so notes naming them raise no claims, and deletes each note whose names are all resolved. `pruneApproved` drops a recorded target once no surviving note names it, on every review build and after each approve; a flow node is kept while a note names its diagram (the last path segment). `approveAll` is `approve` when nothing is rejected, and otherwise approves everything except the rejected targets through the same path.

### Diff and cross-check

**`buildReview` parses once, diffs against the baseline, then lets the notes cover or contradict each item.**

```mermaid
flowchart TD
    %% source: docs/design/model-change-review.md (Approach), src/model/change-store.ts, src/model/change-review.ts
    Cur["currentSnapshot()"] --> Base["ensureBaseline()"]
    Base --> Diff["diffSnapshots()"]
    Cur --> Diff
    Notes["loadNotes →<br/>parseChangeNote"] --> Cross["crossCheck()"]
    Diff --> Cross
    Cross --> Review["ChangeReview"]
```

`diffSnapshots` compares entities, columns, relationships, and flow diagrams with keyed maps and returns `ChangeItem`s with scope `entity`, `column`, `relationship`, `doc`, or `flow` and kind `added`, `removed`, or `changed`. It compares derived fields with object keys sorted (`canonical`) and set-like lists sorted, so YAML key order or list order never reads as a change. A body-only edit yields a `doc` item, compared through `linkStateNeutral`. Derived context and L1 flow diagrams (`SYNTHETIC_DIAGRAM_IDS`) are skipped; sub-DFDs are keyed by `diagramPath`.

`crossCheck` marks each item `explained` (with the covering note files) or `unexplained`, and emits a `ChangeClaim` for each entity, column, diagram, or node a note names that has no matching item, unless the entity or diagram itself was added or removed. Coverage is by scope:

| Item scope | Covered when a note lists |
|---|---|
| `entity`, `doc` | the entity under `entities:` |
| `column` | the entity with that column name under `entities:` |
| `relationship` | the source or the target entity under `entities:` |
| `flow` | the diagram id under `flows:`, with the node name when the item has one |

A note with bad frontmatter becomes a `ChangeNoteError` value and the review continues. `removedNodes` and `removedEdges` come from the baseline model, since the current model no longer holds them.

A note's `entities` and `flows` values take three forms (a mapping with `why` and `columns` or `nodes`, a string, or a list of names); `parseChangeNote` reduces them to `entities`, `flows`, and `reasons` (`NoteReasons`), and the form never changes what a note covers. Each `ReviewedItem` carries `reasons`, the most specific reason each covering note gives (a column's, else its entity's; a node's, else its diagram's). `crossCheck` also takes a `ReviewContext`: `seenAt` stamps each item with when it first appeared, `rejected` marks the items an open rejection targets, and `approved` stops notes from claiming targets already approved. `loadFeedback` reads `.ignatius/feedback/*.md` into `ChangeReview.feedback`, oldest first, each with the note files whose `addresses:` lists its id (`addressedBy`); unreadable files go to `feedbackErrors`.

### Classification derivation

**Classification is derived by a fixed rule order, first match wins; the frontmatter `classification:` field is only a fallback signal for the first rule.**

```mermaid
flowchart TD
    Start(["deriveClassification(node)"]) --> R1{"reference:true OR legacyClassification=='Classifier'?"}
    R1 -->|yes| Classifier["Classifier"]
    R1 -->|no| R2{"node.id in any subtypeCluster.members?"}
    R2 -->|yes| Subtype["Subtype"]
    R2 -->|no| R3{"≥2 distinct identifying parents?"}
    R3 -->|yes| Associative["Associative"]
    R3 -->|no| R4{"≥1 identifying parent?"}
    R4 -->|yes| Dependent["Dependent"]
    R4 -->|no| Independent["Independent"]
```

The frontmatter `relationships[].identifying` field is accepted for backward compat but is never read to compute an edge's `identifying` value; the Identify stage (the `derivedEdges` map, parse.ts:434-443) derives it from FK/PK column overlap before classification or cardinality run. `deriveCardinality` only consumes the already-computed `edge.identifying` as a parameter (parse.ts:155-180).

### Cardinality derivation

**Cardinality branches first on whether the edge is identifying, then on child classification, key overlap, and nullability.**

```mermaid
flowchart TD
    Start(["deriveCardinality(edge, childNode, childAks)"]) --> Ident{"edge.identifying?"}
    Ident -->|yes| SubtypeChk{"childNode.classification == 'Subtype'?"}
    SubtypeChk -->|yes| SubtypeCard["parent:1, child:0..1"]
    SubtypeChk -->|no| PkMatch{"fkChildCols == childNode.pk?"}
    PkMatch -->|yes| OneOne["parent:1, child:1"]
    PkMatch -->|no| OneMany["parent:1, child:many"]
    Ident -->|no| Nullable{"any FK col nullable?"}
    Nullable -->|yes| NullAkChk{"FK cols form an alternate key?"}
    NullAkChk -->|yes| ZeroOneOne["parent:0..1, child:1"]
    NullAkChk -->|no| ZeroOneMany["parent:0..1, child:many"]
    Nullable -->|no| AkChk{"FK cols form an alternate key?"}
    AkChk -->|yes| OneOneB["parent:1, child:1"]
    AkChk -->|no| OneManyB["parent:1, child:many"]
```

A dangling edge (unknown target, or an FK column absent from the child's PK) is carried through as `identifying: false` rather than raised in `parse.ts`; the parser reports only what stops it producing a `Model`, and `validate.ts` owns `edge.unknown_target` / `edge.dangling_fk_column` diagnostics. Raising it in both layers would report the same defect twice.

## Where it lives

| Path | Exports | Role |
|------|---------|------|
| [`src/model/parse.ts`](../../src/model/parse.ts) | `parseModels(dir): Promise<ParseResult>`, `normalizePredicate()`, `ModelNode`, `ModelEdge`, `Model`, `ParseResult`, `ModelMeta`, `Predicate`, `ColumnDef`, `SubtypeCluster`, `GroupConfig`, `Cardinality`, `ThemeConfig`, `Branding`, `HarnessMode` | Reads `ignatius.yml` (`_meta`, `theme:`, `branding:`) and `data/**/*.md` + `groups/*.md`; owns all derivation logic and the shared `MarkdownIt` instance |
| [`src/model/wikilink.ts`](../../src/model/wikilink.ts) | `WikiLinkEnv`, `splitWikiTarget()`, `targetCandidates()`, `canonicalTarget()`, `wikiLinkPlugin(md)`, `linkStateNeutral()` | markdown-it inline rule for `[[Target]]` / `[[Target\|label]]`; a target resolves to itself or, failing that, to itself with spaces as hyphens (`canonicalTarget`); `linkStateNeutral(html)` rewrites every link as a live anchor on its hyphenated target so two renders of one body compare equal whichever targets exist; registered onto `parse.ts`'s `md` via `md.use(wikiLinkPlugin)`. Types markdown-it's state/instance via minimal local interfaces (`InlineToken`, `InlineState`, `MarkdownItLike`) rather than casting to `any`, because markdown-it 14 ships no types in this repo. |
| [`src/model/markdown-mermaid.ts`](../../src/model/markdown-mermaid.ts) | `mermaidFencePlugin(md)` | markdown-it plugin turning `mermaid` fences into `.mermaid-diagram` placeholders; types markdown-it through minimal local interfaces (`FenceToken`, `MarkdownItLike`) |
| [`src/model/model-index.ts`](../../src/model/model-index.ts) | `buildModelIndex(model): ModelIndex`, `endpointKey(source, target)`, `ModelIndex` | Pure, no Bun/Node/DOM imports; browser-safe. Builds `nodeById`, `edgesBySource`/`edgesByTarget`/`edgeByEndpointPair`, `pkByNode`/`columnsByNode`, `akColumnsByNode`/`fkColumnsByNode`, subtype-cluster maps, `nodesByGroup` |
| [`src/model/change-review.ts`](../../src/model/change-review.ts) | `diffSnapshots()`, `parseChangeNote()`, `crossCheck()`, `itemKey()`, `itemOnTarget()`, `touchesEntity()`, `canonical()`, `displayDiagramPath()`, `resolveDiagramPath()`, `flattenDiagrams()`, `lastSegment()`, `ModelSnapshot`, `ChangeKind`, `FlowNodeKind`, `ChangeItem`, `ChangeNote`, `NoteReasons`, `ChangeNoteError`, `ItemReason`, `ReviewedItem`, `Feedback`, `FeedbackTarget`, `ApprovedTargets`, `ReviewContext`, `ChangeClaim`, `ChangeReview` | Diff of two `ModelSnapshot`s, the note cross-check, and the types shared by feedback and per-target approval. Items are scoped `entity`, `column`, `relationship`, `doc`, `example` (one per example row, keyed by PK values or position), `flow` (diagram or node), and `dataflow` (one per arrow, named `<from> -> <to>` by `dataflowName`; a process's `inputs`/`outputs` are arrows, not process fields; a process's example rows are `flow` items on its node carrying `example: { block, row, index? }`, matched by position within the table `processExampleBlocks` names; a changed or removed arrow carries the baseline `data` and `label` as `before`). Notes take `examples` under an entity and `dataflows` under a diagram. Imports `md` and `parseFrontmatter` from [`src/flows/flow-markdown.ts`](../../src/flows/flow-markdown.ts) at runtime |
| [`src/model/change-store.ts`](../../src/model/change-store.ts) | `baselinePath()`, `ensureBaseline()`, `buildReview()`, `readReview()`, `openFeedback()`, `createFeedback()`, `approve()`, `approveTargets()`, `approveAll()`, `ensureGitignore()`, and re-exports from the two files below | Filesystem side of change review: reads and writes `.ignatius/baseline.json` and `seen.json`, reads `.ignatius/changes/*.md`, calls `parseModels` and `parseFlows` for the current snapshot |
| [`src/model/baseline-patch.ts`](../../src/model/baseline-patch.ts) | `parseApproveTargets()`, `patchBaseline()`, `withRemovedDescendants()`, `ApproveError`, `ApproveTargets`, `ApproveNode` | Reads a `POST /api/approve` body (`entities`, `nodes`, `diagrams`, `dataflows`) into targets and builds the baseline for a per-target approval: a copy with only the named entities, flow nodes, arrows, and diagrams brought to their current form |
| [`src/model/feedback-store.ts`](../../src/model/feedback-store.ts) | `parseFeedbackInput()`, `feedbackProblem()`, `writeFeedback()`, `loadFeedback()`, `removeFeedback()`, `isFeedbackId()`, `isMissing()`, `targetLabel()`, `FeedbackInput`, `FeedbackInputError` | Reads and writes `.ignatius/feedback/<id>.md`, one file per comment or rejection, named by an 8-hex-character id. Targets are an entity, a column, an entity's examples (`{ entity, examples: true }`, comment only), a diagram, a node, or an arrow (`{ diagram, dataflow }`) |

`ModelMeta.indexFile` and `ModelMeta.harness` are populated from `ignatius.yml`'s top-level `index_file:` and `harness:` keys (`harness` is validated against `'auto' | 'claude' | 'agents' | 'both'` and dropped if it does not match). `ModelMeta.flowRules` and `ModelMeta.flowView` are populated the same way from the top-level `flow_rules:` and `flow_view:` blocks (parse.ts:204-221): `flowRules.process_to_process` is copied from the YAML `process_to_process` boolean, and `flowView.adjacencyStacks` is copied from the YAML `adjacency_stacks` boolean nested under `flow_view:`; either field is omitted from its object when the source YAML key is absent or not a boolean, and `_meta` itself stays `undefined` only when every one of `name`/`version`/`description`/`updated`/`flowRules`/`flowView`/`indexFile`/`harness` is absent. `ModelNode.sourcePath` is set for every parsed entity to its path relative to the model root (e.g. `data/catalog/Product.md`) and is optional only for hand-built test fixtures. Both entity and group frontmatter accept a top-level `description:` string, copied onto `ModelNode.description` / `GroupConfig.description` verbatim (distinct from `GroupConfig.desc`, which is the group's body rendered to HTML).

## Constraints

- `ModelIndex` maps do not survive JSON serialization: `JSON.stringify` turns a `Map` into `{}`, so a deserialized index has every lookup map emptied rather than absent. `buildModelIndex()` must be called fresh wherever a `Model` enters a consumer (after `parseModels`, after an SSE `model-changed` event, after reading a static global), never attached to a serialized payload; a lookup against the emptied maps returns `undefined` silently instead of throwing.
- `akColumnsByNode` and `fkColumnsByNode` are absent (not an empty `Set`) for nodes with no alternate keys / no outgoing edges. Callers must check for map-key presence, not just `Set` size; calling `.size` on the result of a missing `.get()` throws a `TypeError` (exact message is JS-engine-dependent).
- `subtypeMemberToCluster` is first-wins for a member appearing in multiple clusters; a caller reading only `subtypeMemberToCluster` for a multi-cluster member silently gets one cluster and misses the rest. `clustersByMemberId` is the array form that captures all of them.
- `identifying` and `cardinality` are always derived from structure on every parse; a caller that reads frontmatter `classification` or `relationships[].identifying` directly instead of the derived `ModelNode.classification` / `ModelEdge.identifying` gets values that go stale the moment the underlying data changes, since only the derived fields are recomputed on the next parse.
- `index_file:` must be a bare filename ending in `.md` with no `/`, `\`, or `..` segments; a violation is a `config.index_file_ext` / `config.index_file_path` global error rather than a thrown exception, but the invalid value is still written into `_meta.indexFile` and used as `indexFileName` (parse.ts:222-237, :264) — parsing does not fall back to `index.md`, so the reserved-file skip silently never matches any real file.
- Adding a `Map`/`Set` field to `Model` or `FlowDiagram` makes it serialize to `{}` in `baseline.json`, so the field is never diffed and a change to it reports nothing. A baseline whose `version` is not `1` is treated as absent and silently replaced on the next `ensureBaseline`.
- `approve` deletes every file in `.ignatius/changes/`, not only `.md` notes, rewrites the baseline, and deletes `seen.json`; `approveTargets` instead deletes only the notes whose names are all resolved. No approval touches `.ignatius/feedback/`; only `removeFeedback` deletes feedback. The returned `notes` count includes only `.md` files, and `items` is `0` when no baseline existed.
- `change-review.ts` imports `flow-markdown` at runtime, which pulls shiki. Browser code imports its types only (`import type`); a value import would put shiki in the frontend bundle.
- Relationship items key on source plus target. When a source+target pair has more than one edge on either side, the key also includes the canonical FK mapping (`edge.on`) so dual-FK and self-referential edges do not overwrite each other.

## Coupling

- `validate` — two-way type coupling: `parse.ts` imports `GlobalError` from [`src/model/validate.ts`](../../src/model/validate.ts), and `validate.ts` imports `Model`/`ModelNode`/`ModelEdge`/`SubtypeCluster` from `parse.ts`. `model-index.ts` mirrors `validate.ts`'s `checkAlternateKeys` (AK column union) and `checkEdgeDanglingFkColumn` (FK column derivation from `edge.on` keys) logic; a change to either derivation must be kept in sync in both files.
- `flows` — [`src/flows/flow-validate.ts`](../../src/flows/flow-validate.ts) imports `Model` from `parse.ts` only for `entityModel` parameters (node/column lookups); flow-rule silencing comes through a separate `config: FlowRulesConfig` parameter to `validateFlows(flowModel, entityModel, config)` (flow-validate.ts:822-824), checked directly (e.g. `if (config.process_to_process === false) return [];` at flow-validate.ts:382) — `flow-validate.ts` never reads `_meta` itself. [`src/flows/flow-markdown.ts`](../../src/flows/flow-markdown.ts) imports `wikiLinkPlugin` from `wikilink.ts` directly into its own `MarkdownIt` instance (separate from the one in `parse.ts`); [`src/flows/flow-parse.ts`](../../src/flows/flow-parse.ts) imports that instance's `md` export rather than registering its own. Both instances pass the same `highlight` callback, so entity and flow bodies highlight identically. [`src/model/change-review.ts`](../../src/model/change-review.ts) imports types from `flow-parse.ts`, `SYNTHETIC_DIAGRAM_IDS` from [`src/flows/flow-derive-levels.ts`](../../src/flows/flow-derive-levels.ts), and `md`/`parseFrontmatter`/`isRecord` from `flow-markdown.ts`; `change-store.ts` calls `parseFlows` for the current snapshot.
- [`src/model/markdown-highlight.ts`](../../src/model/markdown-highlight.ts) — shiki with precompiled grammars for json, sql, javascript, typescript, python, and bash behind `createJavaScriptRawEngine()`, exported as `highlightCodeFence(code, lang)` and wired into both `MarkdownIt` constructors as the `highlight` option. Server-side only: app code imports `parse.ts` for types alone, so neither markdown-it nor these grammars reach the browser bundle.
- `frontend` ([`src/app/`](../../src/app)) — modules under [`src/app/logic/`](../../src/app/logic), [`src/app/hooks/`](../../src/app/hooks), [`src/app/components/entity/`](../../src/app/components/entity), and view files import `Model`, `ModelNode`, `ModelEdge`, `Predicate`, `ThemeConfig`, or `SubtypeCluster` as types from `parse.ts`; `App.tsx`, `spotlight.ts`, `spotlight-inherited.ts`, `DictionaryView.tsx`, and `GraphView.tsx` import `ModelIndex` from `model-index.ts`. `GroupConfig` is imported from `parse.ts` by `App.tsx`, `FabMenu.tsx`, and [`src/app/views/graph/styles.ts`](../../src/app/views/graph/styles.ts). [`src/app/views/flow/FlowsView.tsx`](../../src/app/views/flow/FlowsView.tsx) reads `resolvedEntityModel?._meta?.flowView?.adjacencyStacks` and passes it through as the `adjacencyStacks` layout option. `ChangesPanel.tsx`, `ChangeBadge.tsx`, `FeedbackControls.tsx`, `review-actions.tsx`, `review-targets.ts`, `change-marks.ts`, `useModelData.ts`, `GraphView.tsx`, `DictionaryView.tsx`, and `FlowsView.tsx` import `ChangeReview`-family types from `change-review.ts`.
- `server` ([`src/server/server.ts`](../../src/server/server.ts)) and `cli` ([`src/cli/cli.ts`](../../src/cli/cli.ts)) both call `parseModels()` directly to produce the `Model` they serve or output, and both read `model._meta?.flowRules` themselves (`server.ts:93`; `cli.ts:135, 217, 329`) to build the `FlowRulesConfig` they pass into `flow-validate.ts`'s `validateFlows`.
- `generators` ([`src/generators/app.ts`](../../src/generators/app.ts)) imports the `Model` type from `parse.ts`.
- `server` and `cli` call into change review: `server.ts` calls `buildReview(modelsDir, model)` inside `/api/model` (a failure logs and returns `diff: null`), `ensureBaseline(modelsDir)` at startup, and `approveAll`/`approveTargets` from the same-origin `POST /api/approve`, and `createFeedback`/`removeFeedback` from `/api/feedback`; `cli.ts` imports `approveAll`, `approveTargets`, and `openFeedback` from `change-store.ts` for its `approve` and `feedback` commands. Design: [`docs/design/model-change-review.md`](../design/model-change-review.md).
- Changing the `Model`, `ModelNode`, `ModelEdge`, or `ModelIndex` shapes forces updates across all of the above; changing `ignatius.yml` top-level key handling in `parseModels` forces updates to `theme` and `branding` default-merge logic in [`src/theme/`](../../src/theme).
