const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { submitterReplyTo } = require('../api/reply-to');

const apiSource = fs.readFileSync(path.join(__dirname, '..', 'api/index.js'), 'utf8');

test('hinterlegte Adresse wird zur Antwortadresse', () => {
  assert.equal(submitterReplyTo({ notificationEnabled: true, notificationEmail: ' eltern@example.com ' }), 'eltern@example.com');
});

test('ohne Einwilligung oder ohne Adresse gibt es keine Antwortadresse', () => {
  assert.equal(submitterReplyTo({ notificationEnabled: false, notificationEmail: 'eltern@example.com' }), null);
  assert.equal(submitterReplyTo({ notificationEnabled: true, notificationEmail: null }), null);
  assert.equal(submitterReplyTo(null), null);
});

test('mehrere oder präparierte Adressen werden verworfen', () => {
  for (const notificationEmail of [
    'a@example.com,b@example.com',
    'a,b@example.com',
    'Ben <a@example.com>',
    'a@example.com\r\nBcc: b@example.com',
  ]) {
    assert.equal(submitterReplyTo({ notificationEnabled: true, notificationEmail }), null, notificationEmail);
  }
});

test('jeder Versand zu einem neuen Eintrag übergibt die Antwortadresse', () => {
  const calls = apiSource.match(/await sendAdminNotificationEmail\([\s\S]*?\n {6}\);/g) || [];
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.includes('replyTo: submitterReplyTo(suggestion)'));
  const start = apiSource.indexOf('async function sendAdminNotificationEmail');
  const body = apiSource.slice(start, apiSource.indexOf('async function sendAdminCommentNotificationEmail'));
  assert.ok(body.includes('...(reportMeta.replyTo ? { replyTo: reportMeta.replyTo } : {}),'));
});
