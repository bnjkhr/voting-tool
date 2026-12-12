'use strict';

// RL-024: „später“ im alten Board: Statusroute, Mailtext, Anzeige.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { records, reset, seed, sentMails, startApp } = require('./fake-app');

let server;

test.before(async () => { server = await startApp(); });
test.after(() => server.close());
test.beforeEach(() => {
  reset();
  seed('apps', 'a1', { name: 'App & Co' });
  for (const type of ['feature', 'bug']) {
    seed('suggestions', `s-${type}`, {
      appId: 'a1', type, title: 'Titel <b>x</b>', status: 'neu', approved: true,
      notificationEnabled: true, notificationEmail: 'person@example.test',
    });
  }
});

const setStatus = (id, status) => server.request(`/api/admin/suggestions/${id}/status`, {
  method: 'PUT', body: { status }, headers: { authorization: 'Bearer test-admin-password' },
});

for (const [type, subject, heading] of [
  ['feature', 'Dein Vorschlag', 'Gute Idee, aber gerade nicht im Plan'],
  ['bug', 'Deine Meldung', 'Gerade nicht im Plan'],
]) {
  test(`${type} auf „später“: gespeichert, eine Mail mit eigenem Text`, async () => {
    const res = await setStatus(`s-${type}`, 'später');

    assert.equal(res.status, 200);
    assert.equal(records('suggestions').get(`s-${type}`).status, 'später');
    assert.equal(sentMails.length, 1);
    assert.equal(sentMails[0].subject, `${subject} „Titel <b>x</b>“ – später`);
    assert.ok(sentMails[0].html.includes(heading));
    assert.ok(sentMails[0].html.includes(`#suggestion-s-${type}`));
    assert.equal(sentMails[0].html.includes('<b>x</b>'), false);
    assert.equal(/\b(Ihr|Ihrem|Sie erhalten)\b/.test(sentMails[0].html), false);
  });
}

test('andere Status behalten die alte Mail', async () => {
  assert.equal((await setStatus('s-feature', 'wird umgesetzt')).status, 200);
  assert.equal(sentMails[0].subject, 'Ihr Vorschlag "Titel <b>x</b>" - Status aktualisiert');
});

test('Anzeige: Badge und Filter kennen „später“, nicht ausgegraut', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'script.js'), 'utf8');
  assert.equal(script.split("'später':").length - 1, 2);
  assert.equal(script.match(/RESOLVED_STATUSES = \[[^\]]*\]/)[0].includes('später'), false);
});
