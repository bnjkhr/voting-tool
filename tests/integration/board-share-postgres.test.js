'use strict';

// Teilen-Link (RL-033) gegen echtes Postgres: Rechte, Isolation zwischen
// Workspaces, Token-Auflösung und die feste Feldliste der öffentlichen Antwort.
// Alle Daten sind erfunden; die Marker prüfen, dass nichts Internes mitwandert.

const test = require('node:test');
const assert = require('node:assert/strict');
const { hasDatabase } = require('./helpers');

const suite = hasDatabase ? test : test.skip;

const MARKER = 'GEHEIM-MARKER';
const ADMIN_PASSWORD = 'test-admin-passwort-nur-fuer-diesen-lauf';
const USERS = { owner: 'test_teilen_owner', viewer: 'test_teilen_viewer' };
const SESSIONS = { owner: 'teilen-session-owner', viewer: 'teilen-session-viewer' };
const TENANTS = ['test_teilen_intern', 'test_teilen_fremd', 'test_teilen_offen'];
const SLUG = { intern: 'test-teilen-intern', fremd: 'test-teilen-fremd', offen: 'test-teilen-offen' };
const BOARD = 'test_teilen_intern_a1';
const BOARD2 = 'test_teilen_intern_a2';
const FOREIGN_BOARD = 'test_teilen_fremd_a1';
const PUBLIC_BOARD = 'test_teilen_offen_a1';

const asOwner = { 'x-user-session': SESSIONS.owner };
const asViewer = { 'x-user-session': SESSIONS.viewer };
const share = (slug, appId) => `/api/admin/tenants/${slug}/apps/${appId}/share-link`;

async function cleanup() {
  const { query } = require('../../db/pool');
  await query('delete from activity where tenant_id = any($1)', [TENANTS]);
  await query('delete from tenants where id = any($1)', [TENANTS]);
  await query('delete from users where id = any($1)', [Object.values(USERS)]);
}

function bootApp() {
  const databaseUrl = process.env.DATABASE_URL;
  const fake = require('../fake-app');
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, DATA_BACKEND: 'postgres', BILLING_ENFORCED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_WEBHOOK_SECRET: '', ADMIN_PASSWORD,
  });
  return fake.startApp();
}

async function seed() {
  const { query } = require('../../db/pool');
  const { buildInviteTokenHash } = require('../../api/team-utils');
  for (const [role, id] of Object.entries(USERS)) {
    await query('insert into users (id, email, display_name) values ($1, $2, $3)', [id, `${id}@example.test`, role]);
    await query(
      `insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '1 day')`,
      [`${id}_sess`, id, buildInviteTokenHash(SESSIONS[role])]
    );
  }
  const tenants = [['intern', 'private'], ['fremd', 'private'], ['offen', 'active']];
  for (const [key, status] of tenants) {
    const id = `test_teilen_${key}`;
    await query(
      `insert into tenants (id, name, display_name, slug, status, plan) values ($1, $2, $2, $3, $4, 'pro')`,
      [id, `Beispiel ${key}`, SLUG[key], status]
    );
    await query(`insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'owner')`, [`${id}_mo`, id, USERS.owner]);
    if (key === 'intern') {
      await query(`insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'viewer')`, [`${id}_mv`, id, USERS.viewer]);
    }
  }
  const apps = [[BOARD, 'test_teilen_intern', 'Beispiel-Board', 'a1'], [BOARD2, 'test_teilen_intern', 'Zweites Board', 'a2'],
    [FOREIGN_BOARD, 'test_teilen_fremd', 'Fremdes Board', 'a1'], [PUBLIC_BOARD, 'test_teilen_offen', 'Offenes Board', 'a1']];
  for (const [id, tenant, name, slug] of apps) {
    await query(`insert into apps (id, tenant_id, name, slug, ticket_prefix) values ($1, $2, $3, $4, 'BSP')`, [id, tenant, name, slug]);
  }
  // Release des zweiten Boards: darf im ersten nie auftauchen.
  await query(`insert into releases (id, tenant_id, app_id, version, title) values ('test_teilen_r1', 'test_teilen_intern', $1, '1', 'Release Eins')`, [BOARD]);
  await query(`insert into releases (id, tenant_id, app_id, version, title) values ('test_teilen_r2', 'test_teilen_intern', $1, '2', $2)`, [BOARD2, `${MARKER} anderes Board`]);

  const t = (id, app, over = {}) => ({
    id, app, tenant: 'test_teilen_intern', type: 'ticket', title: `Titel ${id}`, description: `Text ${id}`,
    status: 'offen', priority: 'hoch', approved: true, release: null, labels: [], fp: null, mail: null, ...over,
  });
  const tickets = [
    t('test_teilen_s1', BOARD, { title: '<img src=x onerror=alert(1)> & "Titel"', description: '<script>alert(1)</script>', release: 'test_teilen_r1', labels: [`${MARKER}-label`], fp: `${MARKER}-fp`, mail: `${MARKER}@example.test` }),
    t('test_teilen_s2', BOARD, { status: 'gelöst' }),
    t('test_teilen_s3', BOARD, { title: `${MARKER} unfreigegeben`, approved: false }),
    t('test_teilen_s4', BOARD, { title: `${MARKER} geschlossen`, status: 'geschlossen' }),
    t('test_teilen_s5', BOARD, { title: `${MARKER} nicht umgesetzt`, status: 'wird nicht umgesetzt' }),
    t('test_teilen_s6', BOARD, { title: 'Ticket mit Release eines anderen Boards', release: 'test_teilen_r2' }),
    t('test_teilen_s7', BOARD2, { title: `${MARKER} anderes Board` }),
  ];
  for (const x of tickets) {
    await query(
      `insert into suggestions (id, tenant_id, app_id, type, title, description, status, priority, approved, approved_at,
                                release_id, labels, user_fingerprint, notification_email, ticket_number)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10, $11, $12, $13, $14)`,
      [x.id, x.tenant, x.app, x.type, x.title, x.description, x.status, x.priority, x.approved, x.release, x.labels, x.fp, x.mail, `BSP-${x.id.slice(-1).padStart(3, '0')}`]
    );
  }
  await query(
    `insert into comments (id, tenant_id, suggestion_id, text, author_type, approval_status)
     values ('test_teilen_c1', 'test_teilen_intern', 'test_teilen_s1', $1, 'user', 'approved')`,
    [`${MARKER} Kommentar`]
  );
}

async function count(sql, params) {
  const { query } = require('../../db/pool');
  return Number((await query(sql, params)).rows[0].n);
}

suite('Teilen-Link gegen Postgres', async (t) => {
  let server;
  t.before(async () => { await cleanup(); await seed(); server = await bootApp(); });
  t.after(async () => { await server?.close(); await cleanup(); });

  const create = async (appId = BOARD, slug = SLUG.intern, headers = asOwner) => (
    server.request(share(slug, appId), { method: 'PUT', headers })
  );
  const read = (token) => server.request(`/api/shared/${token}`);
  const end = (appId = BOARD) => server.request(share(SLUG.intern, appId), { method: 'DELETE', headers: asOwner });

  await t.test('Rechte: Unangemeldete und Viewer können weder anlegen noch beenden', async () => {
    for (const method of ['PUT', 'DELETE']) {
      assert.equal((await server.request(share(SLUG.intern, BOARD), { method })).status, 401);
      assert.equal((await server.request(share(SLUG.intern, BOARD), { method, headers: asViewer })).status, 403);
    }
    assert.equal(await count('select count(*) n from board_share_links where tenant_id = any($1)', [TENANTS]), 0);
  });

  await t.test('Board eines fremden Workspaces lässt sich nicht teilen, auch nicht über die eigene Adresse', async () => {
    const own = await create(FOREIGN_BOARD, SLUG.intern);
    assert.equal(own.status, 404, own.text);
    const foreign = await create(FOREIGN_BOARD, SLUG.fremd); // Owner gehört auch hierzu, die Zeile stimmt aber nur zum eigenen Workspace
    assert.equal(foreign.status, 200, foreign.text);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1 and tenant_id = $2', [FOREIGN_BOARD, 'test_teilen_intern']), 0);
    assert.equal((await end(FOREIGN_BOARD)).status, 404);
    // Aufräumen für die folgenden Prüfungen.
    assert.equal((await server.request(share(SLUG.fremd, FOREIGN_BOARD), { method: 'DELETE', headers: asOwner })).status, 200);
  });

  await t.test('öffentlicher Workspace: kein Teilen-Link, 409', async () => {
    const res = await create(PUBLIC_BOARD, SLUG.offen);
    assert.equal(res.status, 409, res.text);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [PUBLIC_BOARD]), 0);
    assert.equal((await server.request(`/api/admin/tenants/${SLUG.offen}/share-links`, { headers: asOwner })).status, 409);
  });

  let token;
  await t.test('Anlegen: Token einmal im Klartext, in der Datenbank nur der Hash', async () => {
    const res = await create();
    assert.equal(res.status, 200, res.text);
    token = res.body.token;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(res.body.path, `/t/${token}`);
    assert.match(res.headers.get('cache-control'), /no-store/);

    const { query } = require('../../db/pool');
    const { buildInviteTokenHash } = require('../../api/team-utils');
    const { rows } = await query('select * from board_share_links where app_id = $1', [BOARD]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, buildInviteTokenHash(token));
    assert.notEqual(rows[0].token_hash, token);
    for (const value of Object.values(rows[0])) assert.notEqual(String(value), token);
    assert.equal(rows[0].created_by, USERS.owner);
  });

  await t.test('Status je Board: seit wann, nie Token oder Hash', async () => {
    const res = await server.request(`/api/admin/tenants/${SLUG.intern}/share-links`, { headers: asOwner });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.links.map((l) => Object.keys(l).sort()), [['appId', 'sharedSince']]);
    assert.equal(res.text.includes(token), false);
    const viewer = await server.request(`/api/admin/tenants/${SLUG.intern}/share-links`, { headers: asViewer });
    assert.equal(viewer.status, 200);
    assert.equal(viewer.text.includes('hash'), false);
  });

  await t.test('Lesen: genau die erlaubten Felder, nichts Internes, nichts von anderen Boards', async () => {
    const res = await read(token);
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.match(res.headers.get('x-robots-tag'), /noindex/);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');

    assert.deepEqual(Object.keys(res.body).sort(), ['board', 'tickets']);
    assert.deepEqual(res.body.board, { name: 'Beispiel-Board' });
    assert.equal(res.text.includes(MARKER), false, 'kein Marker aus Labels, Kommentaren, Mail, Fingerabdruck, fremden Boards, unfreigegebenen oder versteckten Tickets');
    assert.equal(res.body.tickets.length, 3, 'nur freigegebene, sichtbare Tickets dieses Boards');
    for (const ticket of res.body.tickets) {
      assert.deepEqual(Object.keys(ticket).sort(), ['createdAt', 'description', 'priority', 'release', 'status', 'tagUpdatedAt', 'ticketNumber', 'title', 'type']);
    }
    const first = res.body.tickets.find((x) => x.status === 'offen');
    assert.equal(first.release, 'Release Eins');
    assert.equal(first.title, '<img src=x onerror=alert(1)> & "Titel"', 'Text bleibt Text; die Seite setzt ihn nur als textContent');
  });

  await t.test('ein Ticket mit Release eines anderen Boards zeigt kein Release', async () => {
    const res = await read(token);
    const hit = res.body.tickets.find((x) => x.title === 'Ticket mit Release eines anderen Boards');
    assert.ok(hit);
    assert.equal(hit.release, null);
  });

  await t.test('falscher, falsch geformter oder fremder Token: überall dieselbe 404', async () => {
    const { buildInviteToken } = require('../../api/team-utils');
    const answers = [];
    for (const wrong of [buildInviteToken(), 'kurz', `${token.slice(0, 42)}!`, `${token}x`, token.toUpperCase() === token ? `${token}a` : token.toUpperCase()]) {
      const res = await read(wrong);
      assert.equal(res.status, 404, wrong);
      answers.push(res.text);
    }
    assert.equal(new Set(answers).size, 1);
    // Slug, App-ID und Workspace-ID sind keine Schlüssel.
    for (const key of [SLUG.intern, BOARD, 'test_teilen_intern']) assert.equal((await read(key)).status, 404);
  });

  await t.test('Schreibzugriffe auf die öffentlichen Pfade ändern nichts', async () => {
    const before = await count(`select count(*) n from suggestions where tenant_id = 'test_teilen_intern'`);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of [`/api/shared/${token}`, `/t/${token}`]) {
        const res = await server.request(path, { method, body: { title: 'geändert' } });
        assert.ok([404, 405].includes(res.status) || res.status >= 400, `${method} ${path}: ${res.status}`);
      }
    }
    assert.equal(await count(`select count(*) n from suggestions where tenant_id = 'test_teilen_intern'`), before);
    assert.equal(await count(`select count(*) n from suggestions where title = 'geändert'`), 0);
    assert.equal((await read(token)).status, 200, 'der Link gilt weiter');
  });

  await t.test('Ersetzen: der neue Link gilt, der alte nie wieder; es bleibt eine Zeile', async () => {
    const res = await create();
    assert.equal(res.status, 200);
    const fresh = res.body.token;
    assert.notEqual(fresh, token);
    assert.equal((await read(fresh)).status, 200);
    const old = await read(token);
    assert.equal(old.status, 404);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [BOARD]), 1);
    token = fresh;
  });

  await t.test('parallel ersetzen: eine Zeile, genau ein Token bleibt gültig', async () => {
    const results = await Promise.all([create(), create(), create()]);
    for (const r of results) assert.equal(r.status, 200, r.text);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [BOARD]), 1);
    const valid = [];
    for (const r of results) valid.push((await read(r.body.token)).status);
    assert.equal(valid.filter((s) => s === 200).length, 1);
    token = results[valid.indexOf(200)].body.token;
  });

  await t.test('zwei Boards haben getrennte Links', async () => {
    const second = await create(BOARD2);
    assert.equal(second.status, 200);
    const a = await read(token);
    const b = await read(second.body.token);
    assert.equal(a.body.board.name, 'Beispiel-Board');
    assert.equal(b.body.board.name, 'Zweites Board');
    assert.equal(a.text.includes('anderes Board'), false);
    assert.equal((await end(BOARD2)).status, 200);
    assert.equal((await read(second.body.token)).status, 404);
    assert.equal((await read(token)).status, 200);
  });

  await t.test('gesperrter Workspace: der Link gibt nichts mehr her', async () => {
    const { query } = require('../../db/pool');
    await query(`update tenants set status = 'suspended' where id = 'test_teilen_intern'`);
    try {
      const res = await read(token);
      assert.equal(res.status, 404);
      assert.equal(res.text.includes('Beispiel'), false);
    } finally {
      await query(`update tenants set status = 'private' where id = 'test_teilen_intern'`);
    }
    assert.equal((await read(token)).status, 200);
  });

  await t.test('Beenden: der Link ist weg, erneutes Beenden und Viewer-Versuch ändern nichts', async () => {
    assert.equal((await server.request(share(SLUG.intern, BOARD), { method: 'DELETE', headers: asViewer })).status, 403);
    assert.equal((await read(token)).status, 200);
    assert.equal((await end()).status, 200);
    assert.equal((await read(token)).status, 404);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [BOARD]), 0);
    const again = await end();
    assert.ok([200, 404].includes(again.status));
  });

  await t.test('Board löschen entfernt den Link mit', async () => {
    const res = await create(BOARD2);
    assert.equal(res.status, 200);
    const { query } = require('../../db/pool');
    await query('delete from apps where id = $1', [BOARD2]);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [BOARD2]), 0);
    assert.equal((await read(res.body.token)).status, 404);
  });

  await t.test('Fertig: sortiert und kürzt nach dem Erledigt-Datum, nicht nach dem Anlegen', async () => {
    const { query } = require('../../db/pool');
    await query(`insert into apps (id, tenant_id, name, slug, ticket_prefix) values ('test_teilen_intern_a3', 'test_teilen_intern', 'Erledigt-Board', 'a3', 'ERL')`);
    // 21 erledigte Tickets: Nummer 1 ist am ältesten angelegt, aber zuletzt erledigt.
    for (let n = 1; n <= 21; n += 1) {
      await query(
        `insert into suggestions (id, tenant_id, app_id, type, title, status, priority, approved, approved_at, ticket_number, created_at, tag_updated_at)
         values ($1, 'test_teilen_intern', 'test_teilen_intern_a3', 'ticket', $2, 'gelöst', 'mittel', true, now(), $3,
                 now() - ($4 || ' days')::interval, now() - ($5 || ' hours')::interval)`,
        [`test_teilen_d${n}`, `Erledigt ${String(n).padStart(2, '0')}`, `ERL-${String(n).padStart(3, '0')}`, String(100 - n), String(n === 1 ? 0 : 50 + n)]
      );
    }
    const link = await create('test_teilen_intern_a3');
    assert.equal(link.status, 200);
    const res = await read(link.body.token);
    assert.equal(res.body.tickets.length, 21);

    globalThis.BoardModel = require('../../public/board-model');
    const items = res.body.tickets.map((x) => ({ ...x, approved: true, appId: '', labels: [] }));
    const fertig = globalThis.BoardModel.buildBoard(items).columns.fertig;
    assert.equal(fertig.total, 21);
    assert.equal(fertig.items.length, 20);
    assert.ok(fertig.items.some((x) => x.title === 'Erledigt 01'), 'das zuletzt erledigte, am ältesten angelegte Ticket ist sichtbar');
    assert.equal(fertig.items.some((x) => x.title === 'Erledigt 21'), false, 'das am längsten erledigte fällt heraus');
  });

  await t.test('Repository remove(): ein anderer Workspace löscht nichts', async () => {
    const repo = require('../../db/board-share-links');
    const { buildInviteToken, buildInviteTokenHash } = require('../../api/team-utils');
    const hash = buildInviteTokenHash(buildInviteToken());
    assert.ok(await repo.replace({ appId: FOREIGN_BOARD, tenantId: 'test_teilen_fremd', tokenHash: hash }));

    assert.equal(await repo.remove(FOREIGN_BOARD, 'test_teilen_intern'), false);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [FOREIGN_BOARD]), 1);
    // replace() mit falschem Workspace schreibt ebenfalls nichts.
    assert.equal(await repo.replace({ appId: FOREIGN_BOARD, tenantId: 'test_teilen_intern', tokenHash: buildInviteTokenHash('x'.repeat(43)) }), null);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1 and token_hash = $2', [FOREIGN_BOARD, hash]), 1);

    assert.equal(await repo.remove(FOREIGN_BOARD, 'test_teilen_fremd'), true);
    assert.equal(await count('select count(*) n from board_share_links where app_id = $1', [FOREIGN_BOARD]), 0);
  });
});
