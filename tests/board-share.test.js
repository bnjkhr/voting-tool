'use strict';

// Teilen-Link (RL-033), Teil ohne Datenbank: Rechte vor allem anderen, Firestore
// kennt keine Teilen-Links, Antwortaufbau, Token-Format, reservierter Slug,
// Seite und ihre Header. Die Datenbank-Seite prüft
// tests/integration/board-share-postgres.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { records, reset, seed, startApp } = require('./fake-app');
const { buildInviteToken, buildInviteTokenHash } = require('../api/team-utils');
const { isShareToken, buildSharedBoard } = require('../lib/board-share');
const { buildTenantProvisionConfig } = require('../api/tenant-provisioning');
const { shouldServeAppShell } = require('../api/spa-fallback');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
const ADMIN = '/api/admin/tenants/intern';
const asOwner = { 'x-user-session': 'session-owner' };
const asViewer = { 'x-user-session': 'session-viewer' };

let server;
test.before(async () => { server = await startApp(); });
test.after(() => server.close());

test.beforeEach(() => {
  reset();
  for (const [id, email, session] of [['u-owner', 'owner@example.test', 'owner'], ['u-viewer', 'viewer@example.test', 'viewer']]) {
    seed('users', id, { email, status: 'active', displayName: id });
    seed('sessions', `sess-${id}`, {
      userId: id, status: 'active', tokenHash: buildInviteTokenHash(`session-${session}`),
      createdAt: new Date(), expiresAt: new Date(Date.now() + 86400000),
    });
  }
  seed('tenants', 't-intern', { slug: 'intern', status: 'private', name: 'Intern', plan: 'pro' });
  seed('memberships', 'm-owner', { tenantId: 't-intern', userId: 'u-owner', role: 'owner', status: 'active' });
  seed('memberships', 'm-viewer', { tenantId: 't-intern', userId: 'u-viewer', role: 'viewer', status: 'active' });
  seed('apps', 'app-1', { tenantId: 't-intern', slug: 'board', name: 'Board', ticketPrefix: 'IN' });
});

test('Teilen-Link verwalten: Unangemeldete und Viewer kommen nicht durch', async () => {
  const routes = [['PUT', `${ADMIN}/apps/app-1/share-link`], ['DELETE', `${ADMIN}/apps/app-1/share-link`]];
  for (const [method, url] of routes) {
    const anonymous = await server.request(url, { method });
    assert.equal(anonymous.status, 401, `${method} ohne Anmeldung: ${anonymous.text}`);
    const viewer = await server.request(url, { method, headers: asViewer });
    assert.equal(viewer.status, 403, `${method} als Viewer: ${viewer.text}`);
  }
  assert.equal((await server.request(`${ADMIN}/share-links`)).status, 401);
});

test('unter Firestore gibt es keine Teilen-Links', async () => {
  const put = await server.request(`${ADMIN}/apps/app-1/share-link`, { method: 'PUT', headers: asOwner });
  const del = await server.request(`${ADMIN}/apps/app-1/share-link`, { method: 'DELETE', headers: asOwner });
  const list = await server.request(`${ADMIN}/share-links`, { headers: asOwner });

  for (const res of [put, del, list]) assert.equal(res.status, 409, res.text);
  assert.equal(records('boardShareLinks').size, 0);
});

test('öffentliche Route: jeder Token ist unter Firestore dieselbe 404, mit Schutz-Headern', async () => {
  const fresh = buildInviteToken();
  const answers = [];
  for (const token of [fresh, 'kurz', 'x'.repeat(44), `${'a'.repeat(42)}!`, 'a%20b']) {
    const res = await server.request(`/api/shared/${token}`);
    assert.equal(res.status, 404, token);
    answers.push(res.text);
  }
  assert.equal(new Set(answers).size, 1);
  const res = await server.request(`/api/shared/${fresh}`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
});

test('Token: 43 Zeichen aus base64url, alles andere ist keiner', () => {
  assert.ok(isShareToken(buildInviteToken()));
  for (const value of ['', 'abc', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}=`, `${'a'.repeat(42)}/`, null, undefined, 42, ['a'.repeat(43)]]) {
    assert.equal(isShareToken(value), false, String(value));
  }
});

test('Antwort: feste Feldliste, nichts wandert unbemerkt mit', () => {
  const dirty = {
    name: 'Board',
    tenantId: 'GEHEIM', appId: 'GEHEIM', tokenHash: 'GEHEIM',
    tickets: [{
      ticketNumber: 'IN-001', type: 'ticket', title: 'T', description: 'D', status: 'offen',
      priority: 'hoch', release: 'R', createdAt: new Date('2026-01-02T03:04:05Z'),
      id: 'GEHEIM', tenantId: 'GEHEIM', labels: ['GEHEIM'], userFingerprint: 'GEHEIM',
      notificationEmail: 'GEHEIM', approved: true,
    }],
  };
  const out = buildSharedBoard(dirty);

  assert.deepEqual(Object.keys(out).sort(), ['board', 'tickets']);
  assert.deepEqual(out.board, { name: 'Board' });
  assert.deepEqual(Object.keys(out.tickets[0]).sort(), [
    'createdAt', 'description', 'priority', 'release', 'status', 'ticketNumber', 'title', 'type',
  ]);
  assert.equal(JSON.stringify(out).includes('GEHEIM'), false);
  assert.equal(out.tickets[0].createdAt, '2026-01-02T03:04:05.000Z');
});

test('Slug „t“ ist reserviert: Anlage und SPA-Fallback', () => {
  assert.throws(() => buildTenantProvisionConfig({ tenantName: 'T' }), /reserved/);
  assert.throws(() => buildTenantProvisionConfig({ tenantName: 'Irgendwas', tenantSlug: 't' }), /reserved/);
  assert.doesNotThrow(() => buildTenantProvisionConfig({ tenantName: 'Tee' }));
  for (const url of ['/t', '/t/abc', '/t/abc/roadmap']) assert.equal(shouldServeAppShell('GET', url), false, url);
});

test('Einstellungen: Umbenennen auf den Slug „t“ wird abgelehnt', async () => {
  const res = await server.request(`${ADMIN}/settings`, {
    method: 'PUT', headers: asOwner,
    body: { workspaceName: 'Intern', workspaceSlug: 't', boardName: 'Board', ticketPrefix: 'IN' },
  });

  assert.equal(res.status, 400, res.text);
  assert.match(res.text, /reserved/);
  assert.equal(records('tenants').get('t-intern').slug, 'intern');
});

test('Seite /t/:token: Hülle mit Schutz-Headern, ohne fremde Quellen', async () => {
  const token = buildInviteToken();
  const response = await fetch(`${server.base}/t/${token}`);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('x-robots-tag'), /noindex/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(html, /<meta name="robots" content="noindex/);
  assert.match(html, /<meta name="referrer" content="no-referrer"/);
  assert.equal(/https?:\/\//.test(html), false, 'keine fremde Adresse');
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, 'kein Inline-Skript');
  assert.equal(/<style|style="|\son\w+=/.test(html), false, 'kein Inline-Stil, kein Handler');
});

test('shared.js gibt Nutzertexte nie als HTML aus', () => {
  const js = read('shared.js');

  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(js), false);
  assert.ok(js.includes('textContent') || js.includes("el('"));
});

test('Konsole und Seite nennen die verabredeten Texte', () => {
  const html = read('shared.html');
  for (const text of ['Dieser Link ist nicht mehr gültig.', 'Bitte den Absender um einen neuen Link.', 'Erneut versuchen', 'Geteilt mit Roadlight']) {
    assert.ok(html.includes(text), text);
  }
});

test('shared.js und board-model.js: Zähler, Singular, Layout für 1 bis 6 Spalten', () => {
  globalThis.BoardModel = require('../public/board-model');
  const shared = require('../public/shared');
  const model = globalThis.BoardModel;
  const ticket = (status, n) => ({ ticketNumber: `X-${n}`, type: 'ticket', title: `T${n}`, description: '', status, priority: 'mittel', release: null, createdAt: '2026-01-01T00:00:00.000Z' });
  const board = (statuses) => model.buildBoard(shared.toItems(statuses.map((status, i) => ticket(status, i))));

  assert.equal(shared.subtitle(shared.openCount(board(['offen']))), '1 offene Aufgabe. Nur zum Lesen, immer auf aktuellem Stand.');
  assert.equal(shared.subtitle(shared.openCount(board(['offen', 'wartend', 'im Test', 'in Bearbeitung']))), '4 offene Aufgaben. Nur zum Lesen, immer auf aktuellem Stand.');
  // Fertig und zurückgestellt zählen nicht mit; ein Feature wird nach seinem Status einsortiert.
  assert.equal(shared.openCount(board(['offen', 'gelöst', 'zurückgestellt', 'später'])), 1);
  assert.equal(shared.subtitle(0), 'Keine offenen Aufgaben. Nur zum Lesen, immer auf aktuellem Stand.');

  for (let columns = 1; columns <= 6; columns += 1) {
    const layout = shared.layoutFor(Array(columns).fill(16));
    assert.equal(layout.units.length, columns);
    assert.ok(layout.units.every((unit) => unit >= 1 && unit <= 3));
    assert.ok(layout.total <= Math.max(6, 2 * columns), `${columns} Spalten: Summe ${layout.total}`);
  }
  assert.deepEqual(shared.layoutFor([16, 5]).units, [3, 1]);
});
