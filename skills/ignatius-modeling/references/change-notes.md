## Change notes

`ignatius serve` diffs the model against a baseline the user last approved and marks every added, changed, and removed entity, column, relationship, example row, flow node, and data flow arrow. A change note tells the reviewer why those changes happened. The user reads the notes in the Changes panel and accepts the state with the panel's Approve button or `ignatius approve`, either for everything or for one entity, flow node, or arrow at a time. Approving rewrites the baseline and deletes the notes it resolved. The user can also reject an entity, node, or arrow and leave comments; those come back to you as feedback (see [Feedback from the reviewer](#feedback-from-the-reviewer)).

### When to write one

- One note per edit session: any `entity`, `flow`, or `discover` run that wrote or changed model files. One note covers every file the session touched.
- Write it last, after the verification loop is clean, so it describes the final files.
- If the user asks for more edits in the same session, update this session's note rather than adding a second.
- A `model` bootstrap writes no note: it creates the model from nothing, so there is nothing to diff against.
- A session that bootstraps and then keeps writing (`discover`, or `flow` with no model yet) runs `ignatius approve <model-root>` after the bootstrap files are written and before its first entity or flow write. Its note then covers only what came after the bootstrap.

### Before the first write

Check `<model>/.ignatius/` before the session's first write to an existing model:

| `baseline.json` | `changes/` | Do |
|-----------------|------------|----|
| present and valid (JSON with `version: 1`, a `model` object, and a `flows` array) | any | nothing; edit as usual |
| absent, or not valid | empty or absent | run `ignatius approve <model-root>`, then edit |
| absent, or not valid | holds files | stop; do not write |

With no baseline and no notes, nothing is pending, so `approve` accepts nothing; it records the untouched files as the starting point the diff measures from.

When notes exist without a baseline, `approve` would delete notes the user has not reviewed. Tell the user, and ask them either to read the notes and run `ignatius approve` themselves, or to restore `baseline.json`. Continue once one of them is done.

Never run `ignatius approve` after editing: that accepts your edits, which is the user's act.

**Why:** without a baseline, the first `serve` takes the edited files as the starting point, so the session's changes never show for review.

### Feedback from the reviewer

Right after the baseline check, and before the first write to an existing model, run:

```bash
ignatius feedback <model-root>
```

It lists the user's open feedback from `.ignatius/feedback/`, rejections first, then comments, oldest first. Each item is one line, then its text indented below:

```
c3f9a0c1  reject  Invoice  2026-11-26T14:02:11.000Z
    Totals must stay on the statement; keep line_total out of Invoice.
```

The target reads `Entity`, `Entity.column`, `Entity examples`, `diagram`, `diagram/node`, or `diagram/<from> -> <to>` for an arrow. `ignatius feedback <model-root> --json` prints the same items as JSON. With nothing open it prints `No open feedback.`.

- Handle every rejection first, then the comments. A rejection means the user did not accept the change on that entity, node, or arrow; read the reason, then rework or revert it. A comment is a question or a request about the target; answer it in the model, or in the note body when no file needs to change.
- Put the id of each item you acted on under `addresses:` in this session's note. The panel then shows "addressed in <note title>" beside the item.
- A session that only answers feedback and changes no file still writes a note: `title`, `addresses`, and a body saying what you did.
- Never delete or edit a file in `.ignatius/feedback/`. The user resolves feedback with the Resolve button; until then it stays open, and a rejected entity, node, or arrow stays held back from "approve all".
- Never run `ignatius approve` to accept rework; the only approve you run is the no-baseline step above. Accepting the rework is the user's act.

**Why:** the user decided something in the viewer that no file records. Reading feedback first keeps you from rewriting over a rejection, and `addresses:` lets the user see which of their points you acted on without reading the diff.

### What not to touch

- Never edit or delete `.ignatius/baseline.json` or `.ignatius/seen.json`; ignatius writes both.
- Never delete or rewrite a note from an earlier session. `ignatius approve` deletes notes; that is the user's act.
- Never create, edit, or delete a file in `.ignatius/feedback/`.
- Never write anything else into `.ignatius/`.

### Where it goes

`<model>/.ignatius/changes/<slug>.md`, where `<model>` is the folder holding `ignatius.yml`. The slug is a short kebab-case summary (`split-invoice-lines.md`). If that file already exists, pick another slug.

### Format

```markdown
---
title: <one line, what changed>
entities:
  <EntityId>:
    why: <why this entity changed>
    columns:
      <column>: <why this column changed>
    examples: <why the example rows changed>
  <OtherEntity>: <why it changed>
flows:
  <diagram-id>:
    why: <why this diagram changed>
    nodes:
      <node-id>: <why this node changed>
    dataflows:
      <from> -> <to>: <why this arrow changed>
addresses: ["<feedback-id>"]
---

<Context for the whole session, written for the reviewer.>
```

`title` is required. `entities`, `flows`, and `addresses` are optional; omit what the session did not touch. Frontmatter that fails to parse turns the note into a note error: the panel shows the error and the note covers nothing.

Each entity and each diagram takes one of three value forms. The coverage rules are the same for all three: a name in any form covers exactly what it covers in the list form.

| Form | Writes | Reason it gives |
|------|--------|-----------------|
| Mapping | `why:`, `columns:`, and `examples:` (entities), or `why:`, `nodes:`, and `dataflows:` (diagrams) | `why` explains the entity or diagram; each column, node, or arrow under it can carry its own reason, and `examples` explains the example rows |
| String | `InvoiceLine: <reason>` | an entity-level reason, no columns |
| List | `Order: [status]` | none; names only |

`columns`, `nodes`, and `dataflows` take either a list of names (no reasons) or a mapping of name to reason; `examples` takes one reason string. Every key inside the mapping form is optional, and no other key is allowed. An arrow name must read `<from> -> <to>`. A reason must be a string; `addresses` must be a list of strings. Anything else is a note error.

**Always give a targeted reason.** For each changed column, node, and arrow, write the reason under its own name. The reviewer sees that sentence under that row in the popover and the Changes panel. The body is session-wide context and shows only when no targeted reason covers the item, so a reviewer who must scroll a paragraph to find why one column changed has not been told.

Where each reason shows:

| Item | Reason used |
|------|-------------|
| Column | the column's reason; else the entity's `why` |
| Entity, body-only change | the entity's `why` or string reason |
| Relationship | the source entity's reason; else the target entity's |
| Example row | the entity's `examples` reason; else its `why` |
| Flow node | the node's reason; else the diagram's `why` |
| Arrow | the arrow's reason; else its `from` node's; else its `to` node's; else the diagram's `why` |
| Diagram added or removed | the diagram's `why` |

An empty reason string counts as none. A name with no reason still covers its change.

Use the names the files already use:

| Thing | Name to write |
|-------|---------------|
| Entity | its `entity:` id |
| Column | the key under `columns:` (or the `pk` member) |
| Diagram | its folder name under `flows/`; a sub-DFD's id is the owning process's id (its folder name) |
| Process | its file name without `.md` |
| External | the name after `ext:` (the `externals/<Name>.md` file name) |
| Store | the name after the prefix: the entity id for `db:Invoice`, the slug for `queue:invoice-events` |
| Arrow | `<from> -> <to>`, the node names of its two ends: `Issue-Invoice -> Invoice`, `Customer -> Place-Order`. An output to a `cluster:` is one arrow per member store, named by that store |

### What a note must list

A note covers a change when it names it as below. Name everything the session changed, and only that.

| Change | Covered when the note |
|--------|-----------------------|
| Entity added or removed | names the entity (columns optional) |
| Entity field changed (`pk`, `ak`, `classification`, `group`, `description`, `singleton`, subtypes) | names the entity |
| Example row added, removed, or changed | names the entity |
| Column added, removed, or changed (`type`, `nullable`, `default`, `desc`) | names the entity and lists the column |
| Relationship added, removed, or changed | names the source or the target entity |
| Body text only | names the entity |
| Diagram added or removed | names the diagram |
| Process, external, or store added, removed, or changed | names the diagram and lists the node |
| Arrow added, removed, or changed (an `inputs`/`outputs` entry's `data`, `label`, or cluster) | names the diagram and lists the arrow under `dataflows:`, or lists either end under `nodes:` |

A rename is a removal plus an addition: list both names.

A process's `inputs` and `outputs` are arrows, not process fields. Editing one changes the arrow only; list the arrow under `dataflows:` with its own reason rather than naming the process for it. A process's own `examples:` rows are items on the process: name the process, and its reason covers them.

Externals and stores live once in `externals/<Name>.md` and `stores/<slug>.md`, but each diagram that references one shows it as its own node. Editing that file changes the node in every such diagram, so list the node under each of them. Adding a diagram's first reference to an external or store adds the node there; removing its last reference removes it.

When a relationship changes, name the child entity (the one holding the foreign key) even if the note already names the parent.

**Why:** a relationship change can re-derive the child's `classification`: adding a relationship whose foreign key is in the child's primary key turns an Independent entity into a Dependent one. That is a change to the child entity, and only the child's name covers it.

When a subtype cluster gains or loses a member, name that member even if the note already names the basetype.

**Why:** an entity listed in any basetype's `subtypes:` is classified as a Subtype, so adding or removing it re-derives its `classification`. That is a change to the member entity, and only the member's name covers it.

### What the user sees

| In the viewer | Meaning | You |
|---------------|---------|-----|
| Targeted reason under a row | the reason from the note's mapping or string form | write one per changed column, node, and arrow, and an `examples` reason for changed example rows |
| "No note covers this" / Unexplained | a change no note covers | add the entity, column, diagram, node, or arrow to the note |
| Named but unchanged | a name in the note with no matching change | remove it, or make the change it promised |
| Note errors | frontmatter that does not parse, a missing `title`, a non-string reason, an unknown key in the mapping form, an arrow name that is not `<from> -> <to>`, or `addresses` that is not a list of strings | fix the frontmatter |
| Rejected flag on an entity, node, or arrow | the user rejected it and left an optional reason | read it with `ignatius feedback`; rework or revert |
| Feedback section | open comments and rejections, each with "addressed in <note title>" once a note lists its id | list ids under `addresses:` |
| Approve on one entity, node, or arrow | the user accepted that target alone | nothing; a note is deleted once every name in it is approved or unchanged, so the body must make sense if the note outlives only part of its targets |

A name the user approved piecemeal is not reported as named but unchanged while a note that names it is still open. Once no open note names it, a later note that names it without changing it is reported.

Before finishing, check the note against the coverage table above: every change the session made is named, and every name matches a change. When `ignatius serve` is running, `curl -s localhost:<port>/api/model | jq .diff` returns the review: `items[].status` is `unexplained` for an uncovered change, `claims` lists names with no matching change, and `noteErrors` lists notes that failed to parse.

### The body

Write for the reviewer deciding whether to approve: the business reason, where the rule came from (who said it, which document), alternatives you rejected, and anything they should check. Do not list the files or columns; the panel already shows them.

### Example

The session added `line_total` to `Invoice` and to its example rows, created `InvoiceLine`, and changed the `Issue-Invoice` process to publish to a new `queue:invoice-events` store and to write `line_total` to `Invoice`. It also acted on a rejection (`c3f9a0c1`) the user left on `Invoice`.

```markdown
---
title: Split invoice lines out of Invoice
entities:
  Invoice:
    why: Invoice keeps only the statement total now that lines have their own table.
    columns:
      line_total: Sum of InvoiceLine.amount; the statement prints this figure.
    examples: The sample invoices now carry a line total.
  InvoiceLine: One row per charged item, so a partial credit can target a line.
flows:
  order-to-cash:
    nodes:
      Issue-Invoice: Publishes each line to invoice-events instead of the ledger polling.
      invoice-events: New queue the ledger reads to post lines.
    dataflows:
      Issue-Invoice -> Invoice: The process writes line_total with the invoice.
addresses: ["c3f9a0c1"]
---

Billing needs one row per charged item (the finance lead, in this session).
`InvoiceLine` inherits the invoice key. The earlier rejection asked to keep
the total on the statement, so `line_total` stays on `Invoice`.
```

### The model `.gitignore`

`.ignatius/` is local review state and is never committed. Every model folder carries a `.gitignore` next to `ignatius.yml` with this line:

```
.ignatius/
```

Create the file when it is absent; append the line when the file exists without it; never add it twice.
