## Verification loop (CP-3)

After writing any files, run the validate-only quality gate:
```
ignatius validate <model-root>
```

`validate` parses and validates without generating any HTML — the fast gate for
authoring loops. It prints findings to stderr and a one-line summary to stdout,
and exits non-zero when global (Class B) errors are present.

Then run the router-staleness gate:
```
ignatius validate --index <model-root>
```
`--index` recomputes the digest of every generated router against the current files
and reports drift as `index.stale` — nothing is written. Run it whenever the model
has been indexed before (`ignatius index` has run at least once); a model that has
never been indexed has no routers to go stale. Fix a stale-router finding by running
`ignatius index <model-root>` to regenerate, then re-run `--index` to confirm clean.
`ignatius index --agents` additionally writes in-folder agent guidance (`AGENTS.md`,
a `CLAUDE.md` shim, `SKILL.md`) into the model root. Run it when the model is meant
to orient an agent that opens it; plain `ignatius index` is enough for the routers.

Parse stderr. Format: `<sev>  <ruleId>  <location>  <message>` (two spaces between fields).

**Rule reference table** (for reporting fix hints without grepping source):

| ruleId | Severity | Class | Title | Fix hint |
|--------|----------|-------|-------|----------|
| `parse.invalid_yaml` | error | B | Invalid YAML frontmatter | Fix YAML syntax — check indentation, unclosed brackets, invalid characters |
| `parse.missing_id` | error | B | Missing entity id | Add `entity: <EntityName>` to frontmatter |
| `parse.empty_frontmatter` | error | B | Empty frontmatter | Add at minimum `entity: <EntityName>` between the `---` fences |
| `entity.missing_pk` | warn | A | Missing primary key | Add `pk:` array with at least one column name |
| `entity.missing_columns` | warn | A | No columns defined | Add `columns:` map with at least the PK column types |
| `entity.invalid_field_type` | warn | A | Invalid field shape | `pk` must be an array of strings, `columns` must be a map — fix the field shape |
| `entity.unknown_group` | warn | A | Unknown group | Create `groups/<name>.md` or correct the `group:` value |
| `body.unknown_link` | warn | A | Body or column-description `[[wiki-link]]` names no entity, process, external, or store | Fix the id inside `[[…]]` or author the target (only `[[…]]` links are checked — author body links as wiki-links, never `[X](X.md)`) |
| `edge.unknown_target` | error | B | Edge target not in model | Add the missing entity file or correct the `target:` name |
| `edge.dangling_fk_column` | warn | A | FK column not on source entity | Add the column to the entity's `columns` map or fix the `on:` mapping |
| `cluster.missing_basetype` | error | B | Subtype cluster basetype not in model | Add the basetype entity file or fix the basetype name |
| `cluster.missing_member` | warn | A | Subtype cluster member not in model | Add the member entity file or remove it from `members:` |
| `cluster.no_discriminator` | warn | A | Exclusive subtype cluster has no discriminator | Convert `members:` from list form to map form with discriminator values |
| `entity.example_unknown_column` | warn | A | Example row contains unknown key | Remove or rename the key — every key in an `examples:` row must be in `pk ∪ columns`. **This rule is live-server-only: `ignatius validate` never prints it.** Self-check example keys manually when writing (Step E7b); the warning only appears in the running app |
| `config.index_file_ext` | error | B | `index_file` value doesn't end in `.md` | Change `index_file:` in `ignatius.yml` to a `.md` filename |
| `config.index_file_path` | error | B | `index_file` value is a path, not a bare filename | Use a bare filename (e.g. `index.md`), no `/` or `..` |
| `config.index_file_entity` | error | B | Entity file uses the reserved `index_file` name | Rename the entity file — that basename is reserved for the generated router (Step E1) |
| `config.mermaid_theme_invalid` | warn | A | A `theme.mermaid` value in `ignatius.yml` is unsafe, out of range or unknown, a block is not a mapping, or a `theme.dark`/`.light` diagram color (`background`, `surface`, `text`, `textMuted`) is unsafe | Under `theme.mermaid.dark` / `.light`, use a number or a plain color/size string (letters, digits, spaces, `# % ( ) , . ; - "`); keep `stroke_width` 0-8, `radius` 0-32, `shadow` true/false, `node_fills` 1-12 quoted `#rrggbb` colors; rename an unknown key to one of `stroke_width`, `radius`, `shadow`, `node_fills`, `dark`, `light`; write palette colors as plain hex or `rgb(...)` |
| `index.stale` | error | B | A router's digest doesn't match its current files (`validate --index` only) | Run `ignatius index <model-root>` to regenerate, then re-run `validate --index` |
| `index.orphaned` | warn | A | A router file left behind after `index_file` changed (`validate --index` only) | Delete the orphaned file, or restore the prior `index_file` value |
| `index.unreadable_target` | error | B | A file a router row points at could not be read, so its digest cannot be trusted (`validate --index` only) | Fix file access or remove the stale reference, then run `ignatius index <model-root>` |

**Flow rule reference table** (`flow.*` findings appear when the model has a `flows/` directory; each maps back to a DFD authoring step in `references/dfd-authoring.md`):

| ruleId | Severity | Class | Title | Fix hint |
|--------|----------|-------|-------|----------|
| `flow.unknown_store` | error | B | `db:` store not an entity | The `db:<Entity>` name must match an existing entity id — fix the name or author the entity first (Step F4) |
| `flow.unknown_external` | error | B | `ext:` not defined | Add `externals/<Name>.md` at the model root or correct the `ext:<Name>` token (Step F3) |
| `flow.unknown_process` | error | B | `proc:` target not found | The referenced process has no file in this diagram — fix the name or author the process (Step F2) |
| `flow.illegal_connection` | error | B | Neither endpoint is a process | Every flow connects through a process — re-route the data via the process that moves it (see "How the pieces connect") |
| `flow.unknown_attribute` | warn | A | `db:` flow column not on entity | Each name in a `db:` flow's `data:` list, or in a member's list inside a `cluster:` entry's `data:` map, must be in that entity's `pk ∪ columns` — fix the column name or add it to the entity (Step F5) |
| `flow.ambiguous_endpoint` | warn | A | Bare endpoint name in 2+ namespaces | Qualify the token with its prefix (`ext:`, `db:`, `proc:`, …) |
| `flow.process_to_process` | warn | A | Direct process-to-process flow | Pass the data through a store between the two processes (or silence with `flow_rules.process_to_process: false`) |
| `flow.process_no_input` | warn | A | Process has no input flows | Add at least one `inputs:` entry — every process takes data in (Step F5) |
| `flow.process_no_output` | warn | A | Process has no output flows | Add at least one `outputs:` entry — every process produces data (Step F5) |
| `flow.duplicate_number` | warn | A | Two processes share a `number:` | Renumber so each process id is unique within its diagram (Step F2) |
| `flow.unbalanced_decomposition` | warn | A | Sub-DFD boundary ≠ parent flows | Thread the same data through both levels — the child diagram's boundary flows must match the parent process's `inputs:`/`outputs:` (Step F8) |
| `flow.unknown_cluster` | error | B | `cluster:` names no cluster file | Add `clusters/<slug>.md` at the model root or correct the slug (Step F4a) |
| `flow.cluster_member_unknown` | error | B | Cluster entry maps an unknown member | Add the entity to the cluster's `entities:` or correct the member key in the `data:` map (Step F4a) |
| `flow.cluster_no_members` | warn | A | Cluster entry has no mapped members | Add member columns to the `data:` map or remove the entry (Step F4a) |
| `flow.cluster_entity_unknown` | warn | A | Cluster file lists an unknown entity | Add the entity file or correct the name in the cluster file's `entities:` (Step F4a) |
| `flow.cluster_overlap` | warn | A | Entity claimed by more than one cluster | Remove the entity from all but one `clusters/*.md` file (Step F4a) |

**Loop behavior:**

- Findings present → reflect before acting. Read each finding, map it to the Q&A step that produced it, and re-ask only those steps (prior answers prefilled) rather than regenerating the whole file. Report each as: `[<sev>] <ruleId> @ <location>: <message>` + fix hint from table above.
  - Ask: "Revise the file(s) to fix these findings? (y/n)"
  - If yes: rewrite, re-run.
  - If no: leave as-is, surface findings to user, exit.
- Max 5 attempts. On attempt 5 failure: "Max attempts reached. Remaining findings: <list>. Fix manually."
- Exit code 0, no stderr lines → structurally clean, but do not stop here. Run the final self-check below before declaring done.
- Warnings (Class A) keep exit 0 but are still real findings — drive them to zero too, do not stop at "exit 0" while warnings remain.

**Final self-check (runs after a clean `validate`):**

The linter validates structure; it cannot see whether the business story was captured. Before reporting success, confirm:

1. The entity body states its purpose, and any business rules, constraints, or lifecycle the user mentioned are written down with their source and justification (Step E9). If the user gave context that did not make it into the body, add it now.
2. Each predicate reads as a true sentence in both directions (`<Parent> <fwd> <Child>`, `<Child> <rev> <Parent>`) in domain language, not a generic "has many".
3. Read the `examples:` frontmatter rows back against the rules. Does a row violate exclusivity? Can a child exist with a null parent it shouldn't? Is every row key in `pk ∪ columns` (validate will NOT check this — see the rule table)? Sample instances surface wrong rules that pass every structural check — this is the check the linter cannot perform. (Older entities may carry a prose `## Sample rows` body table instead — verify those rows the same way.)

**Flow self-check (runs whenever the write included flow files — in addition to the entity items above when entities were written too, as in a `discover` batch):**

1. Every process, external, and non-`db` store has a business body — a process with no *why* is a box with no meaning (Step F7).
2. Every process carries an `examples:` block with both `in:` and `out:` entries whose rows match the flow's `data:` labels (Step F6).
3. Every flow label is a complete data contract — a `db:` flow lists real entity columns, an `ext:`/`kind:` flow names the full payload, never a one-word summary (Step F5).
4. For any sub-DFD: the child diagram's boundary flows carry the same data as the parent process's `inputs:`/`outputs:` (Step F8).
5. Every input and output entry carries a `label:`: a few words in the reader's language, no column names, no table names (Step F5). Validate does not check this; a missing label shows on the diagram as a column-list chip.
6. Cluster hygiene: every `clusters/*.md` has two or more members that all exist, no entity sits in two files, and every set of stores a process treats as one thing is either a cluster file referenced with the `cluster:` token or a subtype family (Step F4a). The five `flow.cluster_*` rules catch the file errors; only you can catch the set nobody named.
7. Legibility, per process and direction: count the rows the default view will draw (one per cluster or subtype family with two or more touched members, one per loose store). More than about five is a missing cluster or a process to decompose (Step F8). Then look: `ignatius serve <model-root>`, open `#view=flow&dfd=<diagram-id>` (the per-process view is the default), and confirm each process shows one read stack above and one write stack below with a label on every chip. Capture a screenshot when you have a tool that can; otherwise ask the user to look and say what they see.

**Change note (runs last, after the checks above hold):**

Write this session's `.ignatius/changes/<slug>.md`, or update it if the session already wrote one, following `references/change-notes.md`. List every entity, column, diagram, node, and arrow the session changed (and an `examples:` reason for changed example rows), and nothing else, each with a targeted reason in the mapping form. List the ids of any feedback the session handled under `addresses:`. Skip it when the session only bootstrapped a model. Then show the user the changes in the live viewer. If an `ignatius serve` for this model is already running, give its URL; it reloads on its own. Find one with `ps -ax -o pid,args | grep "[i]gnatius serve"` (the args show the model path) and read its port with `lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN`. Otherwise start `ignatius serve <model-root> --open` as a background process that outlives your turn (it walks to the next free port when 3000 is taken and prints the URL it bound) and give that URL. The Changes panel lists the note, anything unexplained, and anything named but unchanged; the user accepts with the panel's Approve button or `ignatius approve <model-root>`.

Never run `ignatius export` to show your work. An exported HTML file is static: it has no Approve button and goes stale on the next edit. Export only when the user asks for an HTML file by name, and then write the note first: an export made before the note shows every change as unexplained.

Only when structure is clean **and** these hold: report "Verified clean — 0 findings, business context captured, sample rows consistent, every flow labelled and stacked legibly, change note written."

---

