import index from '../app/index.html';
import { parseModels } from '../model/parse';
import { validateModel } from '../model/validate';
import { layoutFingerprint } from '../model/layout-fingerprint';
import { parseFlows } from '../flows/flow-parse';
import { validateFlows } from '../flows/flow-validate';
import { buildFlowLayoutKeys } from '../flows/flow-fingerprint';
import { isRecord } from '../flows/flow-markdown';
import {
  ApproveError,
  approveAll,
  approveTargets,
  baselinePath,
  buildReview,
  createFeedback,
  ensureBaseline,
  FeedbackInputError,
  isFeedbackId,
  parseApproveTargets,
  parseFeedbackInput,
  removeFeedback,
} from '../model/change-store';
import { exportModel } from '../generators/export-model';
import type { ViewState } from '../generators/app';
import { slugify } from '../router/agents';
import { resolve, normalize, isAbsolute, join } from 'path';
import { watch, watchFile, unwatchFile, existsSync, type Stats } from 'fs';

const encoder = new TextEncoder();

// `.yml` matters as much as `.yaml`: the model marker is `ignatius.yml`, so
// without it an edit to name, theme, branding or flow_rules never reloaded.
const WATCHED_EXTENSIONS: Record<string, true> = { '.md': true, '.yaml': true, '.yml': true };

function hasWatchedExtension(filename: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return false;
  return WATCHED_EXTENSIONS[filename.slice(dot)] === true;
}

// A DNS-rebound page reaches the server under its own domain name, where every
// request looks same-origin; only a name that cannot be rebound proves locality.
function isLocalHost(req: Request): boolean {
  const host = req.headers.get('host');
  if (host === null) return false;
  try {
    const { hostname } = new URL(`http://${host}`);
    return hostname === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith('[');
  } catch {
    return false;
  }
}

// The server listens on every interface and a bodyless POST is a CORS simple
// request, so any page the user visits could otherwise trigger a state change.
function isSameOrigin(req: Request): boolean {
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') return false;
  const origin = req.headers.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).host === req.headers.get('host');
  } catch {
    return false;
  }
}

const MAX_EXPORT_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REVIEW_BODY_BYTES = 256 * 1024;

// Counts bytes as they arrive, so a chunked body with no content-length cannot be buffered past the cap.
async function readTextCapped(req: Request, maxBytes: number): Promise<string | null> {
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

// The body comes from the page's localStorage, so anything outside the viewer's own keys is dropped.
function parseViewState(body: unknown): ViewState | null {
  if (!isRecord(body) || !isRecord(body.storage)) return null;
  const entries = Object.entries(body.storage).filter(
    (entry): entry is [string, string] => entry[0].startsWith('ignatius-') && typeof entry[1] === 'string',
  );
  return { storage: Object.fromEntries(entries), hash: typeof body.hash === 'string' ? body.hash : '' };
}

export type ServeHandle = {
  server: ReturnType<typeof Bun.serve>;
  stop: (force?: boolean) => void;
};

export function serveCommand(modelsDir: string, opts: { port?: number } = {}): ServeHandle {
  const port = opts.port !== undefined ? opts.port : (Number(process.env.PORT) || 3000);

  /** Active SSE client controllers. One set per server instance. */
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();

  /** Broadcast a named SSE event to all connected clients. */
  function broadcast(event: string, data: string = '{}') {
    const chunk = encoder.encode(`event: ${event}\ndata: ${data}\n\n`);
    // Set deletion during iteration is spec-safe per ECMAScript.
    for (const ctrl of sseClients) {
      try {
        ctrl.enqueue(chunk);
      } catch {
        // Controller closed — remove it
        sseClients.delete(ctrl);
      }
    }
  }

  // Debounce: one timer per server instance — all changes within 200ms coalesce into one event
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const baselineFile = baselinePath(modelsDir);

  function scheduleModelChanged() {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      broadcast('model-changed');
    }, 200);
  }

  const fsWatcher = watch(
    modelsDir,
    { recursive: true },
    (_eventType: string, filename: string | null) => {
      if (!filename) return;
      // Ignore directory-only events (no extension) and non-watched extensions
      if (!hasWatchedExtension(filename)) return;
      scheduleModelChanged();
    }
  );

  const server = Bun.serve({
    port,
    routes: {
      '/': index,
      '/dict': () => Response.redirect('/#view=dict', 302),
      '/api/model': async () => {
        const { model, globalErrors: parseGlobalErrors } = await parseModels(modelsDir);
        const validation = validateModel(model);
        const layoutKey = layoutFingerprint(model);
        const diff = await buildReview(modelsDir, model).catch((err: unknown) => {
          console.error(`ignatius: could not build the change review: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        return Response.json({ model, parseGlobalErrors, validation, layoutKey, diff });
      },
      '/api/approve': async (req: Request) => {
        if (req.method !== 'POST') {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
        }
        if (!isSameOrigin(req) || !isLocalHost(req)) return new Response('Forbidden', { status: 403 });
        const text = await readTextCapped(req, MAX_REVIEW_BODY_BYTES);
        if (text === null) return new Response('Approve request over 256 KB', { status: 413 });
        let body: unknown = {};
        if (text.trim() !== '') {
          try {
            body = JSON.parse(text);
          } catch {
            return new Response('Approve request is not valid JSON', { status: 400 });
          }
        }
        const targets = parseApproveTargets(body);
        if (targets === null) return new Response('Approve request needs { entities?, nodes?, diagrams?, dataflows? }', { status: 400 });
        try {
          const counts = targets === 'all' ? await approveAll(modelsDir) : await approveTargets(modelsDir, targets);
          broadcast('model-changed');
          return Response.json(counts);
        } catch (err) {
          if (err instanceof ApproveError) return new Response(err.message, { status: 400 });
          throw err;
        }
      },
      '/api/feedback': async (req: Request) => {
        if (req.method !== 'POST') {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
        }
        if (!isSameOrigin(req) || !isLocalHost(req)) return new Response('Forbidden', { status: 403 });
        const text = await readTextCapped(req, MAX_REVIEW_BODY_BYTES);
        if (text === null) return new Response('Feedback request over 256 KB', { status: 413 });
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return new Response('Feedback request is not valid JSON', { status: 400 });
        }
        const input = parseFeedbackInput(body);
        if (input === null) return new Response('Feedback request needs { kind: comment | reject, target, body }', { status: 400 });
        try {
          const id = await createFeedback(modelsDir, input);
          broadcast('model-changed');
          return Response.json({ id }, { status: 201 });
        } catch (err) {
          if (err instanceof FeedbackInputError) return new Response(err.message, { status: 400 });
          throw err;
        }
      },
      '/api/feedback/:id': async (req: Request & { params: { id: string } }) => {
        if (req.method !== 'DELETE') {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'DELETE' } });
        }
        if (!isSameOrigin(req) || !isLocalHost(req)) return new Response('Forbidden', { status: 403 });
        if (!isFeedbackId(req.params.id)) return new Response('Feedback ids are 8 lowercase hex characters', { status: 400 });
        if (!(await removeFeedback(modelsDir, req.params.id))) return new Response('Not found', { status: 404 });
        broadcast('model-changed');
        return new Response(null, { status: 204 });
      },
      '/api/export': async (req: Request) => {
        if (req.method !== 'POST') {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
        }
        if (!isSameOrigin(req) || !isLocalHost(req)) return new Response('Forbidden', { status: 403 });
        const text = await readTextCapped(req, MAX_EXPORT_BODY_BYTES);
        if (text === null) return new Response('Export request over 5 MB', { status: 413 });
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return new Response('Export request is not valid JSON', { status: 400 });
        }
        const viewState = parseViewState(body);
        if (viewState === null) return new Response('Export request needs { storage, hash }', { status: 400 });

        let bundle: import('../generators/embedded-bundle').BundleContent;
        try {
          const { loadEmbeddedBundle } = await import('../generators/embedded-bundle');
          bundle = await loadEmbeddedBundle();
        } catch {
          return new Response('Export bundle not built: run bun run build:bundle', { status: 500 });
        }
        const themeMode = viewState.storage['ignatius-theme'] === 'light' ? 'light' : 'dark';
        try {
          const { html, model } = await exportModel(modelsDir, bundle, { themeMode, viewState });
          return new Response(html, {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Disposition': `attachment; filename="${slugify(model._meta?.name ?? '')}.html"`,
            },
          });
        } catch (err) {
          return new Response(`Export failed: ${err instanceof Error ? err.message : String(err)}`, { status: 500 });
        }
      },
      '/flow': () => Response.redirect('/#view=flow', 302),
      '/api/flow': async () => {
        // Guard: if no flows/ directory, return an empty-state payload (200), not 500.
        const flowsDir = join(modelsDir, 'flows');
        const hasFlows = existsSync(flowsDir);
        if (!hasFlows) {
          // entityModel is present here too — the empty state must not be a
          // different SHAPE from the populated one, or a consumer that reads
          // `entityModel` breaks only on models that happen to have no flows.
          const { model: entityModel } = await parseModels(modelsDir);
          return Response.json({ diagrams: [], entityModel, validation: { flowErrors: [], globalErrors: [], cleanedFlowModel: { diagrams: [], modelDir: modelsDir } }, flowLayoutKeys: {}, clusters: [] });
        }

        const { model } = await parseModels(modelsDir);
        const { flowModel } = await parseFlows(modelsDir);
        const flowRulesConfig = model._meta?.flowRules ?? {};
        const validation = validateFlows(flowModel, model, flowRulesConfig);
        const flowLayoutKeys = buildFlowLayoutKeys(flowModel);
        // entityModel travels with the payload so the flow viewer's doc dialog can
        // resolve `db:` store docs to their ERD entity narrative (and hot-reload
        // them on edit). Static mode injects window.__MODEL__ instead.
        return Response.json({ diagrams: flowModel.diagrams, entityModel: model, validation, flowLayoutKeys, clusters: flowModel.clusters });
      },
      '/flow-dict': () => {
        // CP5: the process dictionary is now fused into the SPA Dictionary view.
        // Redirect to the unified app at /#view=dict.
        return new Response(null, {
          status: 302,
          headers: { Location: '/#view=dict' },
        });
      },
      '/static/mermaid.js': async () => {
        // Imported on demand so the server still starts from source before dist/static is built.
        try {
          const { mermaidJsPath } = await import('../generators/embedded-bundle');
          return new Response(Bun.file(mermaidJsPath), { headers: { 'Content-Type': 'text/javascript' } });
        } catch {
          return new Response('mermaid.js not built: run bun run build:bundle', { status: 404 });
        }
      },
      '/api/asset': async (req) => {
        const url = new URL(req.url);
        const rawPath = url.searchParams.get('path');
        if (!rawPath) {
          return new Response('Missing path query parameter', { status: 400 });
        }
        // Reject absolute paths and traversal segments
        if (isAbsolute(rawPath) || normalize(rawPath).startsWith('..')) {
          return new Response('Path not allowed', { status: 400 });
        }
        const resolved = resolve(modelsDir, rawPath);
        const file = Bun.file(resolved);
        if (!(await file.exists())) {
          return new Response('Not found', { status: 404 });
        }
        return new Response(file, { status: 200 });
      },
      '/events': (req, server) => {
        // Disable the 10s idle timeout so the SSE stream stays open indefinitely
        server.timeout(req, 0);

        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;

        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
            sseClients.add(ctrl);
            // Flush headers to the client immediately
            ctrl.enqueue(encoder.encode(': connected\n\n'));
          },
          cancel() {
            if (!ctrl) return;
            sseClients.delete(ctrl);
          },
        });

        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      },
    },
    development: {
      hmr: true,
      console: true,
    },
  });

  console.log(`ignatius serving at http://localhost:${server.port}`);

  let stopped = false;
  const onBaselineStat = (current: Stats, previous: Stats) => {
    if (current.mtimeMs !== previous.mtimeMs) scheduleModelChanged();
  };

  ensureBaseline(modelsDir).catch((err: unknown) => {
    console.error(`ignatius: could not prepare the change-review baseline: ${err instanceof Error ? err.message : String(err)}`);
  }).finally(() => {
    // A CLI approve that clears no notes writes only the baseline, which the recursive watcher ignores (model
    // extensions only; matching it there proved unreliable on macOS). Polling starts after serve's first write.
    if (!stopped) watchFile(baselineFile, { interval: 500 }, onBaselineStat);
  });

  function stop(force?: boolean) {
    stopped = true;
    unwatchFile(baselineFile, onBaselineStat);
    fsWatcher.close();
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    sseClients.clear();
    server.stop(force);
  }

  return { server, stop };
}

// When invoked directly (bun src/server/server.ts), default to ./models.
// WHY import.meta.main and not import.meta.path === Bun.main: in a compiled
// Bun binary all bundled modules share the same $bunfs path, making the path
// comparison always true. import.meta.main is only true for the entry module.
if (import.meta.main) {
  const defaultModelsDir = resolve(import.meta.dir, '../../models');
  // Destructure — we only need the server handle; stop is available if tests call it
  const { server } = serveCommand(defaultModelsDir);
  void server; // satisfy linter — server stays alive via event loop
}
