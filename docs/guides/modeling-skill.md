# The modeling skill


`/ignatius-modeling` is a Claude Code skill that guides you through authoring a model via Q&A — one entity, a data flow diagram, a fresh model skeleton, or a full Socratic discovery session that works the model out from how your business runs — then verifies the result with `ignatius validate`.

**Prerequisites:** Claude Code with skill support, and the `ignatius` binary on your `$PATH` or built locally (`bun run build:cli` produces `dist/ignatius`).


## Install


Install the skill into the current project with the [`skills`](https://www.npmjs.com/package/skills) CLI:

```bash
npx skills add https://github.com/noormdev/ignatius --skill ignatius-modeling
```

This adds `ignatius-modeling` to the project's `.claude/skills/`. Add `-g` to install it globally so it is available in every project on the machine. Reload skills in Claude Code and `/ignatius-modeling` becomes available.


## Modes


| Invocation | What it does |
|---|---|
| `/ignatius-modeling entity` | Interactive Q&A to author one entity `.md` file |
| `/ignatius-modeling model` | Bootstrap a new model skeleton (`ignatius.yml`, group files, directories) |
| `/ignatius-modeling flow` | Interactive Q&A to author a [data flow diagram](flows.md) — for when you already know your processes |
| `/ignatius-modeling discover` | Socratic interview that works out the model from how your business runs, generating both entities and flows |
| `/ignatius-modeling` (no arg) | Prompts you to choose a mode |

```bash
# Add a new entity to an existing model
/ignatius-modeling entity

# Start a new model from scratch
/ignatius-modeling model

# Author a DFD for processes you already know
/ignatius-modeling flow

# Work out the model from a business description
/ignatius-modeling discover
```


## flow vs discover


`flow` and `discover` are two doors into the same artifacts. Pick `flow` when you can already name your processes — it walks the structure step by step: processes as verbs, externals, the `db:`-or-`kind:` store decision, which stores travel together as a cluster, the data each flow carries and the label the diagram shows for it, sample rows, the business narrative, and an optional `## Logic` Mermaid diagram for a process with branches, multi-step writes, or failure paths. Pick `discover` when you know what the business does but have not decomposed it yet — the skill interviews you in plain language, derives the entities your processes require, writes those first, then writes the flows that reference them. When a real system already exists (a database, a schema dump, a codebase, an API), `discover` reads it instead of interviewing, then walks you through the judgment calls.

Both modes always produce example data — every entity gets sample rows and every process gets in/out example tables — because concrete instances expose wrong rules that pass every structural check.


## Authoring convention axis


The skill detects which key convention a model uses from the shape of its existing entities, rather than asking you to pick a mode — and a model can mix both styles per entity.

| Convention | PK shape | FK placement |
|---|---|---|
| `key-inherited` | Composite: parent PK columns + local discriminator | FK columns live inside the child PK |
| `orm-oriented` | Single surrogate `id` (a plain column, typically integer or uuid) | FK columns sit outside the PK as plain columns |

You never set `classification` or `identifying` manually. The parser derives both from the key shape you describe. See [What gets derived](derivation.md).


## Verification loop


After writing each file the skill runs `ignatius validate <model-root>` and parses the lint findings from stderr. Findings are reported with fix hints, and you can ask the skill to revise and re-run (up to five attempts). A clean run with no findings confirms the file is valid. See [Validation and findings](validation.md) for the rules it checks against.

When the model carries generated routers, the loop also runs `ignatius validate --index`, which reports them as `index.stale` after any authoring change, and then `ignatius index` to regenerate them. Every file the skill writes gets a one-line `description:`, since that field is what the routers show a reader deciding whether to open the file.


## Change notes


Every session that changes a model ends with one change note in `.ignatius/changes/`, naming the entities, columns, diagrams, nodes, and arrows it touched with a short reason beside each column, node, and arrow, and context for the whole session in the body. The skill reuses an `ignatius serve` already running for the model, or starts one, and gives you the URL. The edit shows there as highlighted changes beside the note. Accept it with the **Approve** button (for everything, or one entity, node, or arrow at a time) or `ignatius approve`. The skill does not hand you an exported HTML file unless you ask for one. A model the skill bootstraps gets a `.gitignore` that keeps `.ignatius/` out of version control. See [Change review](change-review.md).

Before its first write to a model with no valid `.ignatius/baseline.json`, the skill runs `ignatius approve` to record the untouched files as the baseline. Its edits then show as changes even when you never opened the model in `serve`. If `.ignatius/changes/` already holds notes, it stops instead, because `approve` would delete notes you have not read. It asks you to approve them yourself or to restore the baseline. A session that bootstraps a model and keeps writing runs `approve` once after the bootstrap. The skill never runs `approve` after editing: accepting the edit is your step.

If you rejected or commented on something in the viewer, the skill picks it up next time. Before its first write to an existing model it runs `ignatius feedback`, handles rejections first and then comments, and lists the ids it acted on in its note, which the panel shows as "addressed in" that note. It never deletes feedback: you resolve it. See [Reject and comment](change-review.md#reject-and-comment).
