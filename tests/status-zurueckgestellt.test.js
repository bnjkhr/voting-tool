'use strict';

// RL-021: „zurückgestellt“ gibt es nur in privaten Workspaces, über Konsole und
// v1-API. Der Wechsel mailt nicht an Einreichende. Firestore und Mailversand
// liegen im Speicher.
const test = require('node:test');
const assert = require('node:assert/strict');
const { records, reset, seed, sentMails, startApp } = require('./fake-app');
const { API_KEY_SCOPES, buildApiKeyData, generateApiKeyToken } = require('../api/api-key-utils');

const DEFERRED = 'zurückgestellt';
const LATER = 'später';
const asAdmin = { authorization: 'Bearer test-admin-password' };
const tokens = { intern: generateApiKeyToken(), offen: generateApiKeyToken() };
const asKey = (slug) => ({ authorization: `Bearer ${tokens[slug]}` });

let server;

test.before(async () => {
  server = await startApp();
});

test.after(() => server.close());

test.beforeEach(() => {
  reset();
  for (const [slug, status] of [['intern', 'private'], ['offen', 'active']]) {
    seed('tenants', `t-${slug}`, { slug, status, name: slug, plan: 'pro' });
    seed('apps', `app-${slug}`, { tenantId: `t-${slug}`, slug: 'board', name: 'Board', ticketPrefix: 'XX' });
    for (const type of ['ticket', 'bug', 'feature']) {
      // Mit Mailadresse: Ein anderer Statuswechsel würde hier mailen.
      seed('suggestions', `s-${slug}-${type}`, {
        tenantId: `t-${slug}`, appId: `app-${slug}`, type, title: 'Titel', status: 'neu', approved: true,
        notificationEnabled: true, notificationEmail: 'person@example.test',
      });
    }
    seed('apiKeys', `k-${slug}`, buildApiKeyData({
      tenantId: `t-${slug}`, name: 'Key', scopes: API_KEY_SCOPES, token: tokens[slug],
    }));
  }
});

const viaConsole = (slug, id, status) => server.request(`/api/admin/tenants/${slug}/suggestions/${id}/status`, {
  method: 'PUT', body: { status }, headers: asAdmin,
});
const viaApi = (slug, id, status) => server.request(`/api/v1/suggestions/${id}`, {
  method: 'PATCH', body: { status }, headers: asKey(slug),
});
const statusOf = (id) => records('suggestions').get(id).status;

for (const [route, call] of [['Konsole', viaConsole], ['v1-API', viaApi]]) {
  for (const type of ['ticket', 'bug', 'feature']) {
    test(`${route}: ${type} im privaten Workspace zurückstellen, ohne Mail`, async () => {
      const res = await call('intern', `s-intern-${type}`, DEFERRED);

      assert.equal(res.status, 200, res.text);
      assert.equal(statusOf(`s-intern-${type}`), DEFERRED);
      assert.equal(sentMails.length, 0);
    });

    test(`${route}: ${type} im öffentlichen Workspace: 400, nichts geändert`, async () => {
      const res = await call('offen', `s-offen-${type}`, DEFERRED);

      assert.equal(res.status, 400, res.text);
      assert.equal(statusOf(`s-offen-${type}`), 'neu');
      assert.equal(sentMails.length, 0);
    });
  }
}

for (const type of ['ticket', 'bug', 'feature']) {
  test(`RL-024: ${type} öffentlich auf „später“, nur dort`, async () => {
    for (const call of [viaConsole, viaApi]) {
      assert.equal((await call('intern', `s-intern-${type}`, LATER)).status, 400);
    }
    const res = await viaConsole('offen', `s-offen-${type}`, LATER);

    assert.equal(res.status, 200, res.text);
    assert.equal(statusOf(`s-offen-${type}`), LATER);
    assert.equal(sentMails.length, 1);
    // Fremder Workspace: neutraler Text, nicht von Ben unterschrieben.
    assert.ok(sentMails[0].subject.endsWith('– später'));
    assert.ok(sentMails[0].html.includes('bekommst du eine Nachricht'));
    assert.equal(/\bBen\b|\bich\b/i.test(sentMails[0].html.replace(/<[^>]*>/g, '')), false);
  });
}

test('RL-024: v1-API nimmt „später“ im öffentlichen Workspace an', async () => {
  assert.equal((await viaApi('offen', 's-offen-feature', LATER)).status, 200);
  assert.equal(statusOf('s-offen-feature'), LATER);
});

test('Konsole: Zurückholen mailt wie jeder andere Statuswechsel', async () => {
  assert.equal((await viaConsole('intern', 's-intern-ticket', DEFERRED)).status, 200);
  const res = await viaConsole('intern', 's-intern-ticket', 'offen');

  assert.equal(res.status, 200, res.text);
  assert.equal(statusOf('s-intern-ticket'), 'offen');
  assert.equal(sentMails.length, 1);
});
