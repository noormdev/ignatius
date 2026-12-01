# Change review


`ignatius serve` shows what changed in a model since you last approved it. When an agent (or a person) edits entity or flow files, the app marks every added, changed, and removed entity, column, relationship, example row, flow node, and data flow arrow. A Changes panel lists each change next to the note that explains it. Each note gives a reason per changed column, node, and arrow, and each change shows when it first appeared. When the changes look right, approve everything, or approve one entity, flow node, or arrow at a time, and the highlights clear. If a change is wrong, reject it or leave a comment; the agent reads both on its next session. Review happens in `ignatius serve`, where the buttons work. An exported HTML file carries the same review read-only, with no buttons; export only when you want a file to keep or send.

```bash
$ ignatius serve models/billing
# ...an agent adds Invoice.line_total and writes .ignatius/changes/split-invoice-lines.md
# the open tab marks Invoice changed and line_total added; the Changes panel shows the note
$ ignatius approve models/billing
Approved 1 change(s), cleared 1 note(s).
```

Reach for it when a model is edited by someone else, most often the [modeling skill](modeling-skill.md), and you want to read the edit as a diff instead of re-reading every file.


## How it works


ignatius keeps a baseline: a snapshot of the parsed model and flows, written to `.ignatius/baseline.json` inside the model folder. On every load and every live reload it parses the current files, diffs them against the baseline, and checks the diff against the change notes in `.ignatius/changes/`. The diff is semantic: reordering YAML keys, columns, or key members produces no change.

Once written, the baseline only moves when you approve or when it is unreadable, so every edit made between two approvals stays highlighted, however many sessions it took:

```mermaid
sequenceDiagram
    participant User
    participant Agent
    participant Folder as model folder
    participant Serve as ignatius serve
    User->>Serve: ignatius serve
    Serve->>Folder: write .ignatius/baseline.json when absent
    Agent->>Folder: edit entity and flow files
    Agent->>Folder: write .ignatius/changes/slug.md
    Folder-->>Serve: file watcher fires
    Serve-->>User: highlights and Changes panel
    User->>Serve: Approve, or ignatius approve
    Serve->>Folder: rewrite baseline, delete notes
    Serve-->>User: highlights clear
```

The first `serve` of a model writes the baseline from the files as they are, so a model opened for the first time shows no changes. An edit made before that first `serve` would land in the baseline and never show. To prevent that, run `ignatius approve` before editing a model that has no `.ignatius/baseline.json`: with nothing pending it accepts nothing and records the untouched files as the baseline. If `.ignatius/changes/` already holds notes, read them first, because `approve` deletes them. The [modeling skill](modeling-skill.md) runs `approve` before its first write when there is no valid baseline and no note, and asks you when notes exist without a baseline.


## What the app shows


Green marks an addition, yellow a change, red a removal. On the Graph and Flows views the mark is a pulsing glow; a change no note explains alternates its glow between its color and red. A changed arrow has no glow: its line, arrowhead, and label border shift between gray and the change color. With reduced motion turned on in your operating system, or on a view too large to animate, the glows and arrows hold steady and an unexplained one stays tinted red.

Tags and badges are icons, with the word in the tooltip:

| Icon | Means |
| --- | --- |
| green square with a plus | added |
| yellow square with a dot | changed |
| red square with a minus | removed |
| red circle with a slash | rejected |
| red circle with a question mark | no note covers this change |

Comment buttons and comment counts are teal, so they never read as a change.

Rejecting an entity or a process holds every change under it, so its own badge and each of its column and example-row tags also show the rejected icon, and their popovers say which entity or process is rejected and why. Withdraw the rejection from any of them to clear it.

| Where | Added | Changed | Removed |
|-------|-------|---------|---------|
| Graph | green glow around the entity or along the relationship | yellow glow; a column-only or body-only change marks the entity | entity drawn as a dashed, faded ghost node with a muted glow and a red ✕ badge on its corner; relationship drawn as a dashed edge |
| Dictionary | glowing green dot after the entity's or column's name, green marker on a new column row | glowing yellow dot, yellow marker on a changed column row | struck-through column rows with a red marker and a red dot; removed entities, with a red dot, in a Removed section at the end |
| Flows | green glow behind the process, external, or store; an arrow's line pulses green; on a new diagram, every node glows | yellow glow; an arrow's line pulses yellow | listed in the Changes panel only; the diagram does not draw them |
| Flow index | green glow on the row of a new process or diagram, and on every row inside a new diagram | yellow glow on the row; the side pane names the changed fields | no row; listed in the Changes panel only |
| Level menus | pulsing green dot after the diagram's name | pulsing yellow dot | no row; listed in the Changes panel only |
| Changes panel | green bar | yellow bar | a solid red bar, the removed icon before the name, and `removed` in red |

Hover an entity's name in the entity dialog or the Dictionary's Read lens, then click the change icon in its toolbar to see why. Processes, externals, and stores in the Dictionary carry the same badge for their flow changes. A scrollable popover has one row per change, with the reason the note gives for that change under it and how long ago it appeared. A change no note covers reads "no note covers this". When a note covers a change but gives no reason for it, the popover leaves the row bare, and the note's body is under **Full note** at the bottom.

Every table and column name has a toolbar that opens beside it when you hover, focus, or tap the name; it holds a copy button. On an entity's heading and in its column table, the toolbar also holds the name's change icon if it changed and a comment button (a speech-bubble icon); a removed column has no comment button. At rest, dots after the name stand for what the toolbar holds: one glowing in the change's color (red when no note covers the change), then a teal one when the name has comments or rejections. A column's change icon opens the same popover for that column alone: its reason, the note's title, and the fields that changed. The toolbar opens to the right of the name, or to its left in a table's last column.

An entity's example table tints an added or changed row and puts a tag in its first cell; the tag opens the row's change and the note's reason for the examples. The table opens by itself when a row changed. The examples tag and a comment button on the examples as a whole sit on the table's heading line; the tag's popover and the Changes panel also list removed rows. A process dialog's example tables tag their changed rows the same way.

On the Flows view, the dialog a process, external, or store opens carries its change tag and comment button. Click an arrow's label chip to open its contract dialog: one arrow puts its tag and comment button beside the route in the header; a stack edge puts them beside each store. A changed arrow's dialog marks the data it gained green and lists the data it dropped, struck out in red. A table store glows when its entity changed; open it to see which columns. A comment button shows a speech-bubble icon with the number of comments, and the rejected icon with the number of rejections. A stack's own dialog gives every member, tables and other stores alike, a tag and a comment button.

In live mode the popover also has the buttons for acting on the entity, node, or arrow; see [Approve one thing](#approve-one-thing) and [Reject and comment](#reject-and-comment).

In the flow index (**☰ Process Flows**, or `i`) and the breadcrumb level menus, a row whose diagram holds changes further down shows a steady dot after its label: red if any of them is unexplained, yellow if any is a change or removal, green if all are additions.

The Changes panel appears in `serve`, and read-only in an export made from a model with an approved baseline, and only when there is something to review. It lists, in order:

1. Each note: its title, its body, and the changes it covers.
2. **Unexplained**: changes no note covers.
3. **Feedback (n)**: open comments and rejections; see [Reject and comment](#reject-and-comment).
4. **Named but unchanged**: names in a note with no matching change.
5. **File errors**: note or feedback files that did not parse.

Each change row shows its reason on one line (hover for the whole text) and a relative time such as `12 min ago`; hover the time for the exact one. A rejected change carries a `rejected` chip. The **Newest** and **Oldest** buttons at the top reorder notes, changes in every section, and feedback; the choice is kept in your browser.

Clicking an entity or example item opens it in the graph, ghost nodes included. Clicking a flow node or arrow item opens its diagram. The **Highlight changes** checkbox hides every marker and ghost without reloading. The **Approve** button accepts every change except rejected ones; while any target is rejected it reads **Approve all except rejected**. Entity, node, and arrow rows have their own **Approve** button; an example row's button names and approves its entity or process.

A change's time is when ignatius first saw it, not when the agent finished. A new change takes the modified time of the file it was made in, so an edit made while `serve` was closed shows when it happened. Changes to flow nodes, arrows, and diagrams show the time `serve` first noticed them.


## The .ignatius folder


```
models/billing/
    ignatius.yml
    .gitignore                 contains the line .ignatius/
    .ignatius/
        baseline.json          the last approved parse
        seen.json              when each pending change first appeared
        changes/
            split-invoice-lines.md
        feedback/
            c3f9a0c1.md        one file per comment or rejection
```

`.ignatius/` is local review state, never committed. Whenever ignatius writes the baseline (the first `serve`, or `approve`), it also makes sure the model's `.gitignore` lists `.ignatius/`: it creates the file when absent, appends the line when missing, and never adds it twice. ignatius never reads `.ignatius/` as model files. `seen.json` and `baseline.json` belong to ignatius; leave them alone. A feedback file is written when you reject or comment in the viewer, and deleted when you resolve it.


## Change notes


A change note is a markdown file in `.ignatius/changes/`, one per edit session. The [modeling skill](modeling-skill.md) writes one at the end of every session that changes the model; you can write one by hand the same way.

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
`InvoiceLine` inherits the invoice key.
```

| Key | Value |
|-----|-------|
| `title` | Required. Shown as the note's heading in the panel. |
| `entities` | Optional. Entity id to a value in one of the forms below. |
| `flows` | Optional. Diagram id (its folder name under `flows/`) to a value in one of the forms below. Node names are a process's file name, an external's name, or a store's name (`invoice-events` for `queue:invoice-events`). An arrow is named `<from> -> <to>` with the node names of its two ends (`Issue-Invoice -> Invoice`). |
| `addresses` | Optional. A list of feedback ids this session acted on. |

An entity or diagram takes one of three forms:

| Form | Example | Gives |
|------|---------|-------|
| Mapping | `why:` plus `columns:` and `examples:` (entities), or `why:` plus `nodes:` and `dataflows:` (diagrams) | a reason for the entity or diagram, one per column, node, or arrow, and one for the example rows |
| String | `InvoiceLine: <reason>` | a reason for the entity, no columns |
| List | `Order: [status]` | names only, no reasons |

`columns`, `nodes`, and `dataflows` take a list of names or a mapping of name to reason; `examples` takes one reason string. The mapping form allows no other keys. An arrow name that is not `<from> -> <to>` is a note error. A reason that is not a string, an unknown key, or an `addresses` that is not a list of strings makes the note a note error. Every form covers the same changes; the form only decides what reason shows.

Each change shows the most specific reason a covering note gives: a column's own reason, else its entity's `why`; a node's, else its diagram's `why`. A relationship uses its source entity's reason, then its target's. An example row uses the entity's `examples` reason, else its `why`. An arrow uses its own reason, then its `from` node's, then its `to` node's, then the diagram's `why`. When no note gives one, the popover shows the body.

The body is markdown, rendered in the panel. Use it for context that spans the session; put the reason for each column or node beside its name.


### What a note covers


| Change | Covered when the note |
|--------|-----------------------|
| Entity added, removed, or a field changed (`pk`, `ak`, `classification`, `group`, `description`, `singleton`, subtypes) | names the entity |
| Example row added, removed, or changed | names the entity |
| Column added, removed, or changed (`type`, `nullable`, `default`, `desc`) | names the entity and lists the column |
| Relationship added, removed, or changed | names the source or the target entity |
| Body text only | names the entity |
| Diagram added or removed | names the diagram |
| Process, external, or store added, removed, or changed | names the diagram and lists the node |
| Arrow added, removed, or changed (`data`, `label`, `cluster`) | names the diagram and lists the arrow under `dataflows:`, or lists either end under `nodes:` |

A name in any form covers the same changes as in the list form. The check runs both ways. A change no note covers is **unexplained**. A name in a note that matches no change is **named but unchanged**: an entity with no change, a column with no column change, a diagram with no flow change, a node with no change of its own and no changed arrow, or an arrow with no change. Both show in the panel so a note that misdescribes the edit is caught before you approve it.

Externals and stores are defined once, in `externals/<Name>.md` and `stores/<slug>.md`, and every diagram that references one draws it as a node of its own. An edit to that file changes the node in each of those diagrams, so the note lists it under every one. Adding a diagram's first reference to an external or store adds the node to that diagram; removing the last reference removes it.

A relationship change is covered by either end, but name the child entity, the one holding the foreign key. Adding or removing an identifying relationship re-derives the child's `classification`: a foreign key inside the child's primary key turns an Independent entity into a Dependent one, or back. Only the child's name covers that entity change.

When a subtype cluster gains or loses a member, name that member as well as the basetype. An entity listed in a basetype's `subtypes:` is classified as a Subtype, so adding or removing it re-derives the member's `classification`, and only the member's name covers that change.

A process's `inputs` and `outputs` are arrows, not process fields: changing one changes the arrow, not the process. A process's example rows are items on the process, one per row, matched by position within their table. Example rows match by primary key when every row on both sides has a full, unique one (`party_id=3`), else by position (`row 2`). An output to a `cluster:` draws one arrow per member store, each named by that store.

Flow changes are diffed on the diagrams you author. The derived context and Level 1 diagrams are never diffed, since no note could name them and their nodes repeat the leaves'.


## Approve


```bash
ignatius approve [path] [--model <key>]
```

`approve` resolves the model the same way the other commands do (see [Commands](commands.md#approve)). When nothing is rejected, it writes the current parse as the new baseline, deletes every file in `.ignatius/changes/`, and prints what it accepted. The panel's **Approve** button does the same and refreshes every open tab, and the app then shows no changes until the next edit.

Targets you rejected are skipped; see [Reject and comment](#reject-and-comment). The command accepts everything else and prints what it left as `Skipped: <targets>`. The button accepts everything else too; the rejected rows stay in the panel with their `rejected` chip.

The button only answers requests from the app's own page on `localhost` or an IP address, so another site open in the browser cannot approve on your behalf.


### Approve one thing


Approve one entity, flow node, arrow, or diagram and leave the rest under review. Use the **Approve** button on its row in the Changes panel, or in its popover. From the command line:

```bash
ignatius approve models/billing --entity Invoice
ignatius approve models/billing --node order-to-cash/Issue-Invoice
ignatius approve models/billing --dataflow "order-to-cash/Issue-Invoice -> Invoice"
```

The flags repeat. A node is `<diagram>/<node>`, with the diagram written as its folder name under `flows/` (for a sub-DFD, the path of folder names). Approving an entity accepts everything that touches it: its columns, its body, and every relationship it takes part in, because a relationship belongs to both ends. Approving a node accepts that process, external, or store in that diagram only, not the arrows into or out of it. Approving an arrow accepts every arrow from `<from>` to `<to>` in that diagram.

The unit is the entity, node, or arrow, not a column, not an example row, and not a note. An example row is part of its entity's change. A column change is part of its entity's change, and a note spans many targets.

A note is deleted once nothing it names is still pending. Notes that still name something pending stay, and so do notes that name nothing, until a full approve. A name you approved is not reported as named but unchanged while a note that names it is still open; once that note is gone, a new note that names it without changing it is reported. If ignatius cannot approve a target without also accepting something else, it writes nothing and says why.


## Reject and comment


In `serve`, the popover for an entity, flow node, or arrow has **Reject** and **Comment**. A column or the example rows cannot be rejected; comment on them from their row or table.

- **Comment** needs text. You can comment on anything in the current model: an entity, a column, the examples, a diagram, a node, an arrow. **⌘ Enter** (Ctrl+Enter elsewhere) sends it.
- **Reject** takes an optional reason and works on a target that has pending changes. A rejected target shows **Rejected** with your reason, and its **Approve** becomes **Withdraw rejection**. **Approve all except rejected** leaves it pending, along with the relationships touching a rejected entity and the arrows touching a rejected node.

Open feedback is listed in the Changes panel under **Feedback (n)**, newest or oldest first as the toggle says. Click a target to jump to it. When the agent's note lists a feedback id under `addresses:`, the row says "addressed in <note title>". **Resolve** deletes the feedback; only you resolve it, and approving does not.

The agent reads open feedback with:

```bash
ignatius feedback [path] [--model <key>] [--json]
```

```
c3f9a0c1  reject  Invoice  2026-11-26T14:02:11.000Z
    Totals must stay on the statement; keep line_total out of Invoice.
a81b02de  comment  Invoice.line_total  2026-11-26T14:05:40.000Z
    Is this net or gross of tax?
e5d20f74  comment  order-to-cash/Issue-Invoice -> Customer  2026-11-26T14:07:02.000Z
    Should the PDF be signed?
```

Rejections come first, then comments, oldest first. `--json` prints the same items as JSON. With nothing open it prints `No open feedback.`. The [modeling skill](modeling-skill.md) runs this before its first write to an existing model.

Feedback files live in `.ignatius/feedback/`, one per item, named by a random id. The static export carries the feedback, without buttons.


## What it does not do


| Not covered | Instead |
|-------------|---------|
| Git history | The baseline is a file ignatius writes; it does not read commits or branches. |
| `validate` | Does not diff. Review changes in `serve` or `export`. |
| Approving, rejecting, or commenting from an export | A static export shows the changes and feedback read-only. Use a served model, or `ignatius approve`. |
| `export` without a baseline | Carries no review. Export never creates a baseline; serve the model once, or run `ignatius approve`, to set one. |
| Removed flow nodes on the diagram | They are listed in the Changes panel; the DFD canvas draws only what exists now. |
| Layout | Highlights never move nodes or change saved positions. Ghost nodes are placed near their old neighbours and are not saved. |
| Reverting files | Rejecting tells the agent; it does not edit your files. To revert by hand, edit the files back: the diff empties once they match the baseline, but the note stays, and every name in it shows as named but unchanged until you delete it or edit it down. |
| Keeping notes | Approve deletes the notes it resolves. Copy anything worth keeping into the entity or flow body first. |


## When the review cannot be built


If ignatius cannot build the review, for example in a read-only model folder where it cannot write the baseline, `serve` still serves the model. `/api/model` returns `diff: null`, the app shows no highlights and no Changes panel, and `serve` prints the reason to stderr. At startup, when it cannot prepare the baseline:

```
ignatius: could not prepare the change-review baseline: <reason>
```

On each request for the model, when it cannot build the review (`export` prints the same line to stderr and writes the HTML without a review):

```
ignatius: could not build the change review: <reason>
```
