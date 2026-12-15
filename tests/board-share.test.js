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
    'createdAt', 'description', 'priority', 'release', 'status', 'tagUpdatedAt', 'ticketNumber', 'title', 'type',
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
  const html = read('t.html');
  for (const text of ['Dieser Link ist nicht mehr gültig.', 'Bitte den Absender um einen neuen Link.', 'Erneut versuchen', 'Geteilt mit Roadlight']) {
    assert.ok(html.includes(text), text);
  }
});

test('shared.js und board-model.js: Zähler, Singular, Stand', () => {
  globalThis.BoardModel = require('../public/board-model');
  const shared = require('../public/shared');
  const model = globalThis.BoardModel;
  const ticket = (status, n) => ({ ticketNumber: `X-${n}`, type: 'ticket', title: `T${n}`, description: '', status, priority: 'mittel', release: null, createdAt: '2026-01-01T00:00:00.000Z' });
  const board = (statuses) => model.buildBoard(shared.toItems(statuses.map((status, i) => ticket(status, i))));
  const at = new Date(2026, 11, 15, 10, 5);

  assert.equal(shared.subtitle(shared.openCount(board(['offen'])), true, at, at), '1 offene Aufgabe. Nur zum Lesen, Stand 10:05 Uhr.');
  assert.equal(shared.subtitle(shared.openCount(board(['offen', 'wartend', 'im Test', 'in Bearbeitung'])), true, at, at), '4 offene Aufgaben. Nur zum Lesen, Stand 10:05 Uhr.');
  // Fertig und zurückgestellt zählen nicht mit; ein Feature wird nach seinem Status einsortiert.
  assert.equal(shared.openCount(board(['offen', 'gelöst', 'zurückgestellt', 'später'])), 1);
  assert.equal(shared.subtitle(0, true, at, at), 'Keine offenen Aufgaben. Nur zum Lesen, Stand 10:05 Uhr.');
  assert.equal(shared.subtitle(0, false, at, at), 'Nur zum Lesen, Stand 10:05 Uhr.');
  // Stand von einem früheren Tag nennt das Datum.
  assert.equal(shared.standLabel(new Date(2026, 11, 14, 9, 3), at), '14.12. 09:03 Uhr');
  assert.equal(shared.standLabel(new Date(2025, 11, 15, 9, 3), at), '15.12. 09:03 Uhr');
  assert.equal(/immer auf aktuellem Stand/.test(read('shared.js') + read('t.html')), false);

  // Kanban: alle Schritte immer, „Zurückgestellt“ nur, wenn dort etwas liegt.
  const keys = (statuses) => shared.visibleColumns(model.columnsFor(true), board(statuses), model.DEFERRED_COLUMN).map(({ key }) => key);
  assert.deepEqual(keys(['offen']), ['offen', 'arbeit', 'test', 'wartet', 'fertig']);
  assert.deepEqual(keys(['offen', 'zurückgestellt']), ['offen', 'arbeit', 'test', 'wartet', 'fertig', 'zurueck']);
});

test('Slug „shared“ bleibt frei: nur die Hülle „t“ belegt einen Namen', () => {
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 'shared.html')), false);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 't.html')), true);
  assert.equal(shouldServeAppShell('GET', '/shared/board'), true);
  assert.equal(shouldServeAppShell('GET', '/t/abc'), false);
});

test('429 trägt dieselben Schutz-Header wie die Antwort mit Daten', async () => {
  const headers = { 'x-forwarded-for': '203.0.113.77' };
  let last;
  for (let i = 0; i < 61; i += 1) last = await server.request(`/api/shared/${buildInviteToken()}`, { headers });
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('cache-control'), 'no-store');
  assert.match(last.headers.get('x-robots-tag'), /noindex/);
  assert.equal(last.headers.get('referrer-policy'), 'no-referrer');
});

test('Seite: 429 hat einen eigenen Text', () => {
  const js = read('shared.js');
  assert.match(js, /status === 429/);
  assert.match(js, /Warte kurz und versuche es dann erneut/);
  assert.match(read('t.html'), /id="shareErrorTitle"/);
});

test('Hinweis in der Konsole nennt genau die ausgelieferten Felder', () => {
  const source = read('tenant-admin.js');
  const hint = source.match(/static SHARE_HINT = '([^']+)'/)[1];
  const label = {
    ticketNumber: 'Nummer', type: 'Art', title: 'Titel', description: 'Beschreibung', status: 'Status',
    priority: 'Priorität', release: 'Release', createdAt: 'Datum', tagUpdatedAt: 'Datum',
  };
  const delivered = Object.keys(buildSharedBoard({
    name: 'B', tickets: [{ title: 't', type: 'ticket', status: 'offen', createdAt: new Date() }],
  }).tickets[0]);

  for (const key of delivered) assert.ok(label[key], `Feld ${key} braucht einen Namen im Hinweis`);
  const named = hint.match(/sieht (.+?) der Tickets/)[1].split(/, | und /);
  assert.deepEqual([...new Set(delivered.map((key) => label[key]))].sort(), [...named].sort());
  assert.match(hint, /Geschlossene, abgelehnte und nicht freigegebene Tickets bleiben ausgeblendet/);
  assert.match(hint, /Kommentare, Labels und Bilder bleiben intern/);
  // Der Hinweis steht vor dem Klick beim Knopf, nicht noch einmal danach.
  assert.equal(source.split('SHARE_HINT').length - 1, 2, 'Definition und eine Verwendung');
});

// Die Konsole ohne Browser: Klasse laden, Zustände von renderShare prüfen.
function shareConsole() {
  const vm = require('node:vm');
  const noop = () => {};
  const element = new Proxy({}, { get: () => noop });
  const context = {
    console, setTimeout, localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { getElementById: () => element, querySelectorAll: () => [], addEventListener: noop },
    window: { location: { search: '?tenant=intern', hash: '', host: 'localhost', protocol: 'http:', pathname: '/' }, matchMedia: () => ({ matches: true, addEventListener: noop }) },
    navigator: {},
  };
  vm.createContext(context);
  vm.runInContext(`${read('tenant-admin.js').replace('const tenantAdmin = new TenantAdminApp();', '')}\nthis.App = TenantAdminApp;`, context);
  const app = Object.create(context.App.prototype);
  Object.assign(app, {
    shareLinks: new Map(), shareLoaded: true, shareLoadFailed: false, shareReveals: new Map(),
    shareConfirm: null, shareBusy: new Set(), shareNotes: new Map(), shareFocus: null,
  });
  app.escapeHtml = (value) => String(value);
  app.formatShareDate = () => '15.12.2026';
  return app;
}

test('Konsole: Hinweis vor dem Klick, „Teilen beenden“ auch im Zustand „bereit“, ein Link je Board', () => {
  const app = shareConsole();
  const a = { id: 'a1' };
  const b = { id: 'b1' };

  const idle = app.renderShare(a, true);
  assert.match(idle, /Wer den Link hat, sieht Nummer, Titel/);
  assert.match(idle, /Teilen-Link erstellen/);

  app.shareReveals.set('a1', { url: 'http://x/t/AAA', sharedSince: 'jetzt' });
  app.shareLinks.set('a1', 'jetzt');
  app.shareReveals.set('b1', { url: 'http://x/t/BBB', sharedSince: 'jetzt' });
  app.shareLinks.set('b1', 'jetzt');
  const ready = app.renderShare(a, true);
  assert.match(ready, /Link ist bereit/);
  assert.match(ready, /http:\/\/x\/t\/AAA/);
  assert.match(ready, /data-action="share-end"/);
  assert.equal(/Wer den Link hat/.test(ready), false, 'Hinweis nicht doppelt');
  assert.match(app.renderShare(b, true), /http:\/\/x\/t\/BBB/, 'zweiter Link blendet den ersten nicht aus');
  assert.match(app.renderShare(a, true), /http:\/\/x\/t\/AAA/);

  app.shareConfirm = { appId: 'a1', kind: 'end' };
  const confirm = app.renderShare(a, true);
  assert.match(confirm, /Danach kann niemand das Board mehr über den Link öffnen/);
  assert.match(confirm, /data-action="share-confirm"/);
  assert.equal(/data-action="share-end"/.test(confirm), false);
});
