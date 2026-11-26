# Design: Model change review


## Problem


An AI agent edits a model by writing entity and flow markdown files directly. When the user opens `ignatius serve` afterwards, the graph renders the new state with nothing marking what the agent added, removed, or changed. The user has no way to review the edit visually before accepting it.


## Concepts


| Term | Meaning |
|------|---------|
| Baseline | The parsed model and flows at the last approval, stored as `.ignatius/baseline.json` next to `ignatius.yml`. |
| Change item | One semantic difference between the baseline and the current parse: an entity, column, relationship, body, or flow node that was added, removed, or changed. |
| Change note | A markdown file the agent writes to `.ignatius/changes/`. Frontmatter names the entities, columns, diagrams, and flow nodes it touched; the body explains why. |
| Approve | Moves the baseline to the current state and deletes the change notes. It can cover everything or one entity, flow node, or diagram. |
| Reason | A sentence in a note's frontmatter that explains one entity, column, diagram, or node. |
| Feedback | A comment or rejection the reviewer leaves on a target; stored one file per item in `.ignatius/feedback/`. |


## Approach


Hybrid: ignatius computes the diff deterministically, and the agent's change notes explain it. Each source checks the other.

```mermaid
flowchart TD
    B[baseline.json] --> D[diffSnapshots]
    C[current parse] --> D
    D --> X[crossCheck]
    N[changes/*.md] --> X
    X --> R["/api/model diff"]
    R --> G[Graph / Dictionary / Flow highlights]
    R --> P[Changes panel]
```

Cross-check outcomes:

| Diff | Note | Result |
|------|------|--------|
| changed | names it | highlighted, explanation shown |
| changed | silent | highlighted, flagged unexplained |
| unchanged | names it | flagged claimed but unchanged |

The diff alone shows what changed but never why. Notes alone are only as accurate as the agent that wrote them: an entity the agent forgot to list would never highlight. The two together surface both failure modes during approval.


## Business rules


- The baseline is a snapshot ignatius writes, not a git ref, so review works for a model folder outside any repository.
- `.ignatius/` is review state, never committed. A `.gitignore` next to `ignatius.yml` lists it. The modeling skill writes that file for every model it generates; ignatius adds the line when it creates `.ignatius/` and the line is missing.
- The diff runs on the parsed model, not file text. Reordering YAML keys or reformatting produces no change item.
- A body-only edit is its own kind (`doc`), so prose edits do not read as structural changes.
- `ignatius export` reads the baseline and never writes one, so exporting cannot approve unreviewed edits. An exported file carries the review read-only. The modeling skill does not hand one over; review happens in `ignatius serve`, where Approve and feedback work.
- Column granularity is required: a note covers a column change only when it names the column.
- Serve creates the baseline from the current state when none exists, so a first run highlights nothing. The modeling skill runs `approve` before its first write to a model with no baseline, so an agent's edits to a never-served model still show.


## Lifecycle


```mermaid
stateDiagram-v2
    [*] --> Clean: serve creates baseline
    [*] --> Clean: skill runs approve before first write
    Clean --> Pending: agent edits files and writes notes
    Pending --> Pending: more edits (live via SSE)
    Pending --> Clean: ignatius approve / Approve button
    Pending --> Claimed: user reverts files, note kept
    Claimed --> Clean: user deletes or edits the note
    Pending --> Clean: user reverts files (no note, or note deleted)
```


## Rejected approaches


- **Git diff against HEAD.** Fails for model folders outside a repository, and conflates "committed" with "approved".
- **Change notes only.** Cheaper, but the highlight trusts the agent; an omission is invisible.
- **Diff only.** Shows what changed but carries no explanation for the approval decision.
- **Committing notes.** They exist for one review cycle; git history already records what landed.


## Decisions added 2026-11-26


Reviewing a real edit showed three gaps: a note body explained the session, not each change; approval was all-or-nothing; and the reviewer had no way to answer the agent. These decisions close them. The contract is in [the spec](../spec/model-change-review.md).


### Reasons live beside the name they explain


A note's frontmatter takes a mapping form (`why` plus a reason per column or node), a string form (an entity-level reason), and the old list form. Coverage is unchanged, so every existing note stays valid. The body remains session-wide context, and the viewer falls back to it only when no targeted reason covers an item.

Alternative rejected: a reason block per item in the body. It would need a second way to name a column or node, and the cross-check could not tie a sentence to what it explains.


### Timestamps are recorded by ignatius


Each item's first-seen time lives in `.ignatius/seen.json`, written by serve, not by the agent.

- An agent-written time would be a claim like the note's names, with no check, and agents guess times badly.
- A new item takes the mtime of the file it changed in, so an edit made while `serve` was closed shows when it was made, not when the tab opened. Items with no single source file (flow nodes, diagrams) take the time serve first saw them.
- The key includes the item's changed fields, so a later edit that touches more fields stamps again.
- Export never writes the file; an unstamped item reads as seen now.


### Approval is per entity, flow node, or diagram


The unit is the thing a reviewer names when they object: an entity, a node, a whole diagram.

- Not per column: a column change is part of its entity's change, so approving it alone leaves the entity half-accepted and the reasons on the rest of it orphaned.
- Not per note: a note spans a session and its names overlap other notes, so approving by note cannot say which changes it accepted.

Approving patches the stored baseline for that target only, then re-diffs; if anything outside the target moved, nothing is written. Approving an entity accepts its relationships, since an edge belongs to both ends.

A note is deleted when nothing it names is pending. Names approved piecemeal are recorded in `seen.json` so the remaining notes do not report them as named but unchanged. A name is dropped from the record once no surviving note names it, so a later note that names it without changing it is still reported. A full approve clears the record.

A rejected target is held back by approve-all, so one "approve everything" click cannot accept what the reviewer already refused. Relationships touching a rejected entity stay pending with it.


### Feedback is one file per item, read by the agent


- One file per comment or rejection, with a random 8-character hex id and a stored `created` time. Ids are never dates: two items written in the same second must not collide, and the name must not imply an order that the `created` field already carries.
- The agent reads feedback with `ignatius feedback` before its first write, rejections first. Reading is a command, not a path convention, so the agent does not depend on the folder layout.
- The agent lists the ids it handled under `addresses:` in its note, so the panel can say "addressed in <note>" without parsing prose.
- Only the user resolves feedback. If the agent could delete it, an agent could close its own rejections. Resolving deletes the file.
- The agent never runs approve, before or after rework: accepting the rework is the reviewer's act.


### Derived diagram levels are hidden from people


The context and system levels are derived diagrams no note can name. The CLI and feedback targets drop them (`order-to-cash/Issue-Invoice`, not `__context__/...`); the stored path keeps them and a typed path resolves when it matches exactly one stored diagram.
