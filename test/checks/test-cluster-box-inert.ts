/**
 * test-cluster-box-inert.ts — the subtype compound box (`_cluster_*`) exists
 * only to keep a subtype family together in layout. It must never draw, take
 * hover, or start a drag: a spread-out family's box spans much of the canvas,
 * and hovering it used to fade every entity outside it.
 *
 * Skips (exit 0) when dist/static/index.js is absent — CI builds first.
 */

import { chromium } from 'playwright';
import { resolve, join } from 'path';
import { existsSync } from 'fs';
import { serveCommand } from '../../src/server/server';

const ROOT = resolve(import.meta.dir, '../..');
const MODEL = join(ROOT, 'models/key-inherited');
const BUNDLE = join(ROOT, 'dist/static/index.js');

if (!existsSync(BUNDLE)) {
  console.log('SKIP: dist/static/index.js not built (run `bun run build:bundle`).');
  process.exit(0);
}

const WATCHDOG_MS = 55_000;
const watchdog = setTimeout(() => {
  console.error(`FAIL: test-cluster-box-inert.ts exceeded its ${WATCHDOG_MS}ms watchdog`);
  process.exit(1);
}, WATCHDOG_MS);

let failures = 0;
function assert(cond: boolean, label: string, detail?: string): void {
  if (cond) console.log(`  PASS  ${label}`);
  else {
    console.error(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
    failures++;
  }
}

const PORT = 3349;
const handle = serveCommand(MODEL, { port: PORT });
await new Promise<void>(r => setTimeout(r, 400));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(30_000);

type Probe = { clusterId: string; x: number; y: number; members: Record<string, { x: number; y: number }> } | null;

try {
  await page.goto(`http://localhost:${PORT}/#view=graph`, { waitUntil: 'load' });
  await page.waitForSelector('.graph-panel canvas', { timeout: 20_000 });
  await page.waitForTimeout(1500);

  const styles = await page.evaluate(() => window.__IGNATIUS_CY__!.nodes('[cluster = "true"]').map(n => ({
    events: n.pstyle('events').strValue,
    border: n.pstyle('border-width').pfValue,
  })));
  assert(styles.length > 0, 'model has subtype cluster boxes', `got ${styles.length}`);
  assert(styles.every(s => s.events === 'no'), 'every cluster box ignores pointer events', JSON.stringify(styles));
  assert(styles.every(s => s.border === 0), 'every cluster box draws no border', JSON.stringify(styles));

  // An empty point inside a cluster's rendered box: on no other node and on no edge.
  const probe: Probe = await page.evaluate(() => {
    const cy = window.__IGNATIUS_CY__!;
    const container = cy.container()!.getBoundingClientRect();
    for (const cluster of cy.nodes('[cluster = "true"]')) {
      const box = cluster.renderedBoundingBox({});
      for (let fx = 0.1; fx < 0.95; fx += 0.05) {
        for (let fy = 0.1; fy < 0.95; fy += 0.05) {
          const x = box.x1 + (box.x2 - box.x1) * fx;
          const y = box.y1 + (box.y2 - box.y1) * fy;
          const onNode = cy.nodes().some(n => {
            if (n.same(cluster)) return false;
            const b = n.renderedBoundingBox({});
            return x >= b.x1 - 6 && x <= b.x2 + 6 && y >= b.y1 - 6 && y <= b.y2 + 6;
          });
          const onEdge = cy.edges().some(e => {
            const b = e.renderedBoundingBox({});
            return x >= b.x1 - 6 && x <= b.x2 + 6 && y >= b.y1 - 6 && y <= b.y2 + 6;
          });
          if (onNode || onEdge) continue;
          const members: Record<string, { x: number; y: number }> = {};
          cluster.children().forEach(c => { members[c.id()] = { ...c.position() }; });
          return { clusterId: cluster.id(), x: container.left + x, y: container.top + y, members };
        }
      }
    }
    return null;
  });
  assert(probe !== null, 'found an empty point inside a cluster box');

  if (probe) {
    await page.mouse.move(probe.x, probe.y);
    await page.waitForTimeout(400);
    const faded = await page.evaluate(() => window.__IGNATIUS_CY__!.elements('.faded').length);
    assert(faded === 0, 'hovering empty space inside the box fades nothing', `${faded} elements faded`);

    await page.mouse.down();
    await page.mouse.move(probe.x + 80, probe.y + 60, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const moved = await page.evaluate((members) => {
      const cy = window.__IGNATIUS_CY__!;
      return Object.entries(members).filter(([id, was]) => {
        const now = cy.getElementById(id).position();
        return Math.abs(now.x - was.x) > 0.5 || Math.abs(now.y - was.y) > 0.5;
      }).map(([id]) => id);
    }, probe.members);
    assert(moved.length === 0, 'dragging from inside the box moves no member', moved.join(', '));

    const memberId = Object.keys(probe.members)[0];
    const memberPoint = await page.evaluate((id) => {
      const cy = window.__IGNATIUS_CY__!;
      const container = cy.container()!.getBoundingClientRect();
      const p = cy.getElementById(id).renderedPosition();
      return { x: container.left + p.x, y: container.top + p.y };
    }, memberId);
    await page.mouse.move(memberPoint.x, memberPoint.y);
    await page.waitForTimeout(400);
    const memberFocused = await page.evaluate((id) => window.__IGNATIUS_CY__!.getElementById(id).hasClass('hover-focus'), memberId);
    assert(memberFocused, 'hovering a member still focuses that member', memberId);
  }
} finally {
  await browser.close();
  handle.server.stop(true);
  clearTimeout(watchdog);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll cluster-box checks passed');
// serveCommand's file watcher keeps the event loop alive.
process.exit(0);
