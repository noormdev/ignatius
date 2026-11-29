import { defineCommand, runMain } from 'citty';
import { resolve } from 'path';
import { existsSync } from 'node:fs';
import { serveWithPortFallback } from './serve-port';
import { parseModels } from '../model/parse';
import { pickModel } from './resolve-model';
// Static on purpose: lazy-importing change-store or export-model, which server.ts imports
// statically, makes the compiled binary throw `__promiseAll is not defined` at startup.
import { ApproveError, approveAll, approveTargets, openFeedback, targetLabel, type ApproveTargets } from '../model/change-store';
import { normalizeDataflowName } from '../model/change-review';
import { exportModel } from '../generators/export-model';
import { VERSION } from './version';
import type { RouterFile } from '../router/build';

// ──────────────────────────────────────────────────────────────────────────────
// serve
// ──────────────────────────────────────────────────────────────────────────────

const serveCmd = defineCommand({
  meta: {
    name: 'serve',
    description: 'Start the interactive server and watch the model for changes',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    port: {
      type: 'string',
      alias: 'p',
      description: 'Port to listen on (default: 3000)',
      default: '3000',
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
    open: {
      type: 'boolean',
      alias: 'o',
      description: 'Open the server in the default browser after it starts',
      default: false,
    },
  },
  async run({ args }) {
    const base = args.path ? resolve(args.path) : process.cwd();
    const port = Number(args.port);
    if (isNaN(port) || port <= 0) {
      process.stderr.write('Error: --port requires a positive numeric value.\n');
      process.exit(1);
    }

    const dir = await pickModel(base, args.model);
    const boundPort = await serveWithPortFallback(dir, port);
    if (args.open) {
      const { openBrowser } = await import('./open-browser');
      openBrowser(`http://localhost:${boundPort}`);
    }
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// dict  (removed — stub prints a helpful pointer)
// ──────────────────────────────────────────────────────────────────────────────

const dictCmd = defineCommand({
  meta: {
    name: 'dict',
    description: 'Removed — use: ignatius export -o model.html',
  },
  run() {
    process.stderr.write('dict was removed — use: ignatius export -o model.html\n');
    process.exit(1);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// graph  (removed — stub prints a helpful pointer)
// ──────────────────────────────────────────────────────────────────────────────

const graphCmd = defineCommand({
  meta: {
    name: 'graph',
    description: 'Removed — use: ignatius export -o model.html',
  },
  run() {
    process.stderr.write('graph was removed — use: ignatius export -o model.html\n');
    process.exit(1);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// validate
// ──────────────────────────────────────────────────────────────────────────────

const validateCmd = defineCommand({
  meta: {
    name: 'validate',
    description: 'Validate a model and report findings without generating any output',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
    index: {
      type: 'boolean',
      description: 'Recompute router digests and report drift (index.stale / index.orphaned) without writing anything',
      default: false,
    },
  },
  async run({ args }) {
    const base = args.path ? resolve(args.path) : process.cwd();
    const dir = await pickModel(base, args.model);
    const { model, globalErrors: parseGlobalErrors } = await parseModels(dir);
    const { validateModel, formatFindingsForStderr, RULES } = await import('../model/validate');
    const validation = validateModel(model);

    const allGlobalErrors = [...parseGlobalErrors, ...validation.globalErrors];

    // Flow integration: run flow validation when a flows/ directory exists.
    // Guard with existsSync so models without flows/ are unaffected (no latency).
    let flowErrors: import('../flows/flow-validate').FlowError[] = [];
    let hasClassBFlowErrors = false;
    let flowModel: import('../flows/flow-parse').FlowModel | null = null;
    const flowsDir = `${dir}/flows`;
    if (existsSync(flowsDir)) {
      const { parseFlows } = await import('../flows/flow-parse');
      const { validateFlows } = await import('../flows/flow-validate');
      const parsed = await parseFlows(dir);
      flowModel = parsed.flowModel;
      allGlobalErrors.push(...parsed.globalErrors);
      const flowConfig = model._meta?.flowRules;
      const flowValidation = validateFlows(flowModel, model, flowConfig);
      flowErrors = flowValidation.flowErrors;
      // Class B is the authoritative signal for a hard exit — derived from the rule
      // registry, not from the severity field, so the two can't silently diverge.
      hasClassBFlowErrors = flowErrors.some(e => RULES[e.ruleId].class === 'B');
    }

    // --index is what triggers hashing at all — a plain `validate` never reads
    // router targets, so it stays cheap and never reports index.stale/orphaned.
    if (args.index) {
      const { parseFlows } = await import('../flows/flow-parse');
      const { validateIndex } = await import('../model/validate');
      const resolvedFlowModel = flowModel ?? (await parseFlows(dir)).flowModel;
      const indexResult = await validateIndex(dir, model, resolvedFlowModel);
      allGlobalErrors.push(...indexResult.globalErrors);
      validation.entityErrors.push(...indexResult.entityErrors);
    }

    const stderrLines = formatFindingsForStderr(allGlobalErrors, validation.entityErrors, flowErrors);
    for (const line of stderrLines) {
      process.stderr.write(line + '\n');
    }

    const entityCount = Object.keys(model.nodes).length;
    const noun = entityCount === 1 ? 'entity' : 'entities';
    // Include flow findings in the summary counts so the stdout line reflects all findings.
    const errorCount = allGlobalErrors.length + flowErrors.filter(e => RULES[e.ruleId].class === 'B').length;
    const warningCount = validation.entityErrors.length + flowErrors.filter(e => RULES[e.ruleId].class === 'A').length;

    if (errorCount > 0 || hasClassBFlowErrors) {
      console.log(`✗ ${dir}: ${errorCount} error(s), ${warningCount} warning(s) across ${entityCount} ${noun}.`);
    } else if (warningCount > 0 || flowErrors.length > 0) {
      console.log(`✓ ${dir}: valid with ${warningCount} warning(s) across ${entityCount} ${noun}.`);
    } else {
      console.log(`✓ ${dir}: valid — ${entityCount} ${noun}, no findings.`);
    }

    process.exit(errorCount > 0 || hasClassBFlowErrors ? 1 : 0);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// index — router build + write
// ──────────────────────────────────────────────────────────────────────────────

const indexCmd = defineCommand({
  meta: {
    name: 'index',
    description: 'Generate navigable index.md routers into every organizing folder of a model root',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
    agents: {
      type: 'boolean',
      description: 'Also write in-folder agent guidance (AGENTS.md / CLAUDE.md / SKILL.md)',
      default: false,
    },
  },
  async run({ args }) {
    const base = args.path ? resolve(args.path) : process.cwd();
    const dir = await pickModel(base, args.model);

    // Findings are reported, not fatal: routers still get written, and the
    // exit code reflects Class B findings, matching `export`'s posture.
    const { model, globalErrors: parseGlobalErrors } = await parseModels(dir);
    const { validateModel, formatFindingsForStderr, RULES } = await import('../model/validate');
    const validation = validateModel(model);
    const allGlobalErrors = [...parseGlobalErrors, ...validation.globalErrors];

    const { parseFlows } = await import('../flows/flow-parse');
    const { flowModel, globalErrors: flowParseErrors } = await parseFlows(dir);
    allGlobalErrors.push(...flowParseErrors);
    const { validateFlows } = await import('../flows/flow-validate');
    const flowConfig = model._meta?.flowRules;
    const flowValidation = validateFlows(flowModel, model, flowConfig);
    const flowErrors = flowValidation.flowErrors;
    const hasClassBFlowErrors = flowErrors.some(e => RULES[e.ruleId].class === 'B');

    const stderrLines = formatFindingsForStderr(allGlobalErrors, validation.entityErrors, flowErrors);
    for (const line of stderrLines) process.stderr.write(line + '\n');

    const { buildRouters } = await import('../router/build');
    const { writeRouters } = await import('../router/write');
    let routers: RouterFile[];
    let writeClaude = false;
    try {
      routers = await buildRouters(dir, model, flowModel);
      await writeRouters(dir, routers);

      if (args.agents) {
        const { resolveHarness } = await import('../router/detect');
        const { writeGuidance } = await import('../router/agents');
        const indexFile = model._meta?.indexFile ?? 'index.md';
        const rootFile = routers.find(f => f.relPath === indexFile);
        writeClaude = resolveHarness(dir, model._meta?.harness);
        await writeGuidance(dir, model, rootFile?.digest ?? '', writeClaude);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${msg}\n`);
      process.exit(1);
    }

    console.log(`Wrote ${routers.length} router(s) into ${dir}`);
    if (args.agents) {
      console.log(`Wrote agent guidance (AGENTS.md, SKILL.md${writeClaude ? ', CLAUDE.md' : ''}) into ${dir}`);
    }

    process.exit(allGlobalErrors.length > 0 || hasClassBFlowErrors ? 1 : 0);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// flow  (removed — stub prints a helpful pointer)
// ──────────────────────────────────────────────────────────────────────────────

const flowCmd = defineCommand({
  meta: {
    name: 'flow',
    description: 'Removed — use: ignatius export -o model.html',
  },
  run() {
    process.stderr.write('flow was removed — use: ignatius export -o model.html\n');
    process.exit(1);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// export  — unified single-file export (graph + dict + flows in one HTML)
// ──────────────────────────────────────────────────────────────────────────────

const exportCmd = defineCommand({
  meta: {
    name: 'export',
    description: 'Export a self-contained HTML file with all three views (Graph, Dictionary, Flows)',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    out: {
      type: 'string',
      alias: 'o',
      description: 'Output file path (required)',
    },
    theme: {
      type: 'string',
      description: 'Color theme: light or dark (default: dark)',
      default: 'dark',
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
  },
  async run({ args }) {
    const outputPath = args.out;
    if (!outputPath) {
      process.stderr.write('Error: -o <output.html> is required for the export subcommand.\n');
      process.exit(1);
    }

    const base = args.path ? resolve(args.path) : process.cwd();
    const dir = await pickModel(base, args.model);
    const mode = args.theme === 'light' ? 'light' : 'dark';

    // Load the embedded React bundle.
    let bundle: import('../generators/embedded-bundle').BundleContent;
    try {
      const { loadEmbeddedBundle } = await import('../generators/embedded-bundle');
      bundle = await loadEmbeddedBundle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        'Error: could not load the embedded React bundle.\n' +
        'Run: bun run build:bundle  (or: bun run build:cli)\n' +
        `\nUnderlying: ${msg}\n`,
      );
      process.exit(1);
    }

    const { html, globalErrors, entityErrors, flowErrors } = await exportModel(dir, bundle, { themeMode: mode });
    const { formatFindingsForStderr, RULES } = await import('../model/validate');
    for (const line of formatFindingsForStderr(globalErrors, entityErrors, flowErrors)) {
      process.stderr.write(line + '\n');
    }
    // Class B is the authoritative exit signal — derived from the rule registry,
    // not from the severity field, so the two cannot silently diverge.
    const hasClassBFlowErrors = flowErrors.some(e => RULES[e.ruleId].class === 'B');
    await Bun.write(outputPath, html);
    console.log(`Wrote export to ${outputPath}`);

    // Exit 1 when any entity global/Class-B OR flow Class-B errors are present.
    process.exit(globalErrors.length > 0 || hasClassBFlowErrors ? 1 : 0);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// approve
// ──────────────────────────────────────────────────────────────────────────────

const approveCmd = defineCommand({
  meta: {
    name: 'approve',
    description: 'Accept the current model as the change-review baseline and clear change notes',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
    entity: {
      type: 'string',
      description: 'Approve only this entity and everything that touches it; repeatable',
    },
    node: {
      type: 'string',
      description: 'Approve only this flow node, as <diagramPath>/<node>; repeatable',
    },
    dataflow: {
      type: 'string',
      description: 'Approve only the arrows from one node to another, as "<diagramPath>/<from> -> <to>"; repeatable',
    },
  },
  async run({ args, rawArgs }) {
    const base = args.path ? resolve(args.path) : process.cwd();
    const dir = await pickModel(base, args.model);
    const entities = flagValues(rawArgs, 'entity');
    const nodeArgs = flagValues(rawArgs, 'node');
    const nodes: ApproveTargets['nodes'] = [];
    for (const arg of nodeArgs) {
      const slash = arg.lastIndexOf('/');
      if (slash <= 0 || slash === arg.length - 1) {
        process.stderr.write(`Error: --node needs <diagramPath>/<node>, got "${arg}".\n`);
        process.exit(1);
      }
      nodes.push({ diagramPath: arg.slice(0, slash), node: arg.slice(slash + 1) });
    }
    const dataflows: ApproveTargets['dataflows'] = [];
    for (const arg of flagValues(rawArgs, 'dataflow')) {
      const arrow = arg.indexOf('->');
      const slash = arrow < 0 ? -1 : arg.lastIndexOf('/', arrow);
      const dataflow = slash <= 0 ? null : normalizeDataflowName(arg.slice(slash + 1));
      if (dataflow === null) {
        process.stderr.write(`Error: --dataflow needs "<diagramPath>/<from> -> <to>", got "${arg}".\n`);
        process.exit(1);
      }
      dataflows.push({ diagramPath: arg.slice(0, slash), dataflow });
    }

    try {
      if (entities.length === 0 && nodes.length === 0 && dataflows.length === 0) {
        const { items, notes, skipped } = await approveAll(dir);
        console.log(`Approved ${items} change(s), cleared ${notes} note(s).`);
        if (skipped.length > 0) console.log(`Skipped: ${skipped.join(', ')}`);
        return;
      }
      const { items, notes } = await approveTargets(dir, { entities, nodes, diagrams: [], dataflows });
      console.log(`Approved ${items} change(s), cleared ${notes} note(s).`);
    } catch (err) {
      if (!(err instanceof ApproveError)) throw err;
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// feedback
// ──────────────────────────────────────────────────────────────────────────────

const feedbackCmd = defineCommand({
  meta: {
    name: 'feedback',
    description: 'List open viewer feedback: rejections first, then comments, oldest first',
  },
  args: {
    path: {
      type: 'positional',
      description: 'Path to search for a model root (default: cwd)',
      required: false,
    },
    model: {
      type: 'string',
      description: 'Model key to use when multiple models are found',
    },
    json: {
      type: 'boolean',
      description: 'Print the feedback as JSON',
      default: false,
    },
  },
  async run({ args }) {
    const base = args.path ? resolve(args.path) : process.cwd();
    const dir = await pickModel(base, args.model);
    const { feedback, feedbackErrors } = await openFeedback(dir);
    for (const { file, error } of feedbackErrors) process.stderr.write(`Unreadable feedback ${file}: ${error}\n`);
    const ordered = [...feedback.filter(f => f.kind === 'reject'), ...feedback.filter(f => f.kind === 'comment')];
    if (args.json) {
      console.log(JSON.stringify(ordered, null, 2));
      return;
    }
    if (ordered.length === 0) {
      console.log('No open feedback.');
      return;
    }
    for (const f of ordered) {
      console.log(`${f.id}  ${f.kind}  ${targetLabel(f.target)}  ${f.created}`);
      if (f.body !== '') console.log(f.body.split('\n').map(line => `    ${line}`).join('\n'));
    }
  },
});

/** Every value of a repeatable flag; citty keeps only the last one. */
function flagValues(rawArgs: string[], name: string): string[] {
  const values: string[] = [];
  rawArgs.forEach((arg, index) => {
    if (arg === `--${name}`) {
      const next = rawArgs[index + 1];
      if (next !== undefined && !next.startsWith('--')) values.push(next);
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(name.length + 3));
    }
  });
  return values;
}

// ──────────────────────────────────────────────────────────────────────────────
// version
// ──────────────────────────────────────────────────────────────────────────────

const versionCmd = defineCommand({
  meta: {
    name: 'version',
    description: 'Print the installed ignatius version',
  },
  run() {
    console.log(VERSION);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// update
// ──────────────────────────────────────────────────────────────────────────────

const updateCmd = defineCommand({
  meta: {
    name: 'update',
    description: 'Check for a newer ignatius release and install it',
  },
  args: {
    check: {
      type: 'boolean',
      description: 'Only check whether an update is available; do not install',
      default: false,
    },
    yes: {
      type: 'boolean',
      alias: 'y',
      description: 'Install without the confirmation prompt',
      default: false,
    },
  },
  async run({ args }) {
    const { runUpdateCommand } = await import('./update');
    const code = await runUpdateCommand({ check: args.check, yes: args.yes });
    process.exit(code);
  },
});

// ──────────────────────────────────────────────────────────────────────────────
// main
// ──────────────────────────────────────────────────────────────────────────────

const main = defineCommand({
  meta: {
    name: 'ignatius',
    version: VERSION,
    description: 'DB model viewer — generate data dictionaries and graph diagrams from markdown ERDs',
  },
  subCommands: {
    serve: serveCmd,
    server: serveCmd, // alias — `serve` is easy to mistype
    dict: dictCmd,
    graph: graphCmd,
    validate: validateCmd,
    index: indexCmd,
    flow: flowCmd,
    export: exportCmd,
    approve: approveCmd,
    feedback: feedbackCmd,
    version: versionCmd,
    update: updateCmd,
  },
});

runMain(main);
