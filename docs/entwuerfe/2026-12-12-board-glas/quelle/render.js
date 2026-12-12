// Rendert den Entwurf: echte Konsolenseite, erfundene Daten, darüber glas.css.
// Passt zum Stand vor dem Einbau (Commit cd7649e), danach stehen Leiste und Optik in public/tenant-admin.html.
// Aufruf: PLAYWRIGHT=<pfad zu playwright-core> node render.js  (public/ liegt auf Port 8099)
const fs = require('fs'), path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT);
const out = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(__dirname, 'glas.css'), 'utf8');
const apps = ['Bergfreund', 'Kochkiste', 'Lesezeichen', 'Website'].map((name, i) => ({
  id: `a${i}`, name, slug: name.toLowerCase(), createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
const pre = ['BF', 'KK', 'LZ', 'WEB'];
let n = 10;
const t = (app, title, status, priority = 'mittel', labels = []) => ({
  id: `t${++n}`, ticketNumber: `${pre[app]}-${String(n).padStart(3, '0')}`, type: 'ticket', title, status, priority, labels,
  description: 'Beispielbeschreibung für den Entwurf.', approved: true, appId: `a${app}`, app: apps[app],
  userFingerprint: 'api:x', createdAt: `2026-12-0${1 + n % 9}T10:00:00Z` });
const suggestions = [
  t(0, 'Absturz beim Öffnen einer Tour ohne Höhendaten', 'offen', 'kritisch', ['iOS']),
  t(3, 'Kontaktformular meldet keinen Fehler', 'offen', 'hoch'),
  t(1, 'Einkaufsliste nach Regal sortieren', 'offen', 'mittel', ['Idee']),
  t(2, 'Suche findet Umlaute nicht', 'offen'), t(0, 'Offline-Karten in der Größe begrenzen', 'offen', 'mittel', ['iOS']),
  t(1, 'Portionen auf halbe Werte stellen', 'offen'), t(3, 'Bilder auf der Startseite verkleinern', 'offen', 'niedrig'),
  t(0, 'Wetterwarnung auf der Tourenseite', 'in Bearbeitung', 'hoch', ['Android']),
  t(1, 'Rezepte per Link teilen', 'in Bearbeitung'), t(2, 'Ordner verschachteln', 'in Bearbeitung', 'mittel', ['Web']),
  t(3, 'Neue Preisseite', 'in Bearbeitung'),
  t(1, 'Zeitangaben in Schritten antippen und Timer starten', 'im Test', 'hoch', ['iOS']),
  t(2, 'Lesezeichen aus dem Browser übernehmen', 'im Test'), t(0, 'Tour als GPX exportieren', 'im Test'),
  t(3, 'Text für die Über-Seite freigeben', 'wartend', 'mittel', ['Freigabe']),
  t(0, 'Kartenanbieter: Angebot vergleichen', 'wartend', 'hoch', ['Freigabe']),
  t(2, 'Symbol in drei Varianten auswählen', 'wartend'),
  t(1, 'Zutaten zusammenfassen', 'gelöst'), t(3, 'Umlaute im Seitentitel', 'gelöst'), t(0, 'Höhenprofil ruckelt', 'gelöst', 'mittel', ['iOS']),
  t(2, 'Leere Ordner ausblenden', 'gelöst'), t(1, 'Schrift größer stellen', 'gelöst'),
  t(0, 'Tourenbuch als Jahresheft', 'zurückgestellt', 'niedrig'), t(2, 'Gemeinsame Sammlungen', 'zurückgestellt'),
];
const links = [{ suggestionId: 't18', entryId: 'x', pushEnabled: true, publicSeenAt: '2026-12-01', publicApproved: true,
  publicStatus: 'wird geprüft', url: 'https://example.com/', pendingStatus: 'wird umgesetzt' }];
const api = { apps, suggestions, stats: {}, releases: [], members: { members: [], invites: [] }, 'api-keys': [], billing: {},
  settings: { tenant: { slug: 'beispiel', name: 'Beispiel', status: 'private' }, defaultBoard: { slug: 'bergfreund' } },
  feedback: { enabled: true, sources: [{ appId: 'a0', boardName: 'Bergfreund', unapprovedCount: 2 }], links },
  };
api['feedback/fetch'] = { sources: [{ sourceId: 's0', result: 'fetched', created: [] }], state: api.feedback };

const measure = () => Object.fromEntries(['.tenant-admin-header', '#tenantTabs', '.console-bar', '#boardAppFilter', '#boardLabelFilter', '#refreshBtn', '#boardSwitcher', '#boardColumns']
  .map(s => [s, document.querySelector(s)]).filter(([, e]) => e && e.offsetWidth)
  .map(([s, e]) => { const r = e.getBoundingClientRect(); return [s, [r.left, r.right, r.height].map(Math.round).join(' ')]; })
  .concat([['scrollWidth', document.documentElement.scrollWidth]]));

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  const shot = async (name, width, height, { glass = true, tab = 'board', scroll = 0, full = false, act, media } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 900 ? 3 : 2, hasTouch: width < 900, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log(name, 'PAGEERROR', e.message));
    await page.addInitScript(() => localStorage.setItem('userSessionToken', 'entwurf'));
    await page.route('**/api/**', r => {
      const p = new URL(r.request().url()).pathname;
      const body = p === '/api/auth/session'
        ? { user: { email: 'mail@example.com' }, memberships: [{ tenantSlug: 'beispiel', role: 'owner' }] }
        : api[p.split('/beispiel/')[1]];
      r.fulfill({ status: body ? 200 : 404, contentType: 'application/json', body: JSON.stringify(body || {}) });
    });
    if (media) { const c = await ctx.newCDPSession(page); await c.send('Emulation.setEmulatedMedia', { features: [media] }); }
    await page.goto(`http://localhost:8099/tenant-admin.html?tenant=beispiel#${tab}`);
    await page.waitForSelector('.board-card', { state: 'attached' });
    if (glass) {
      await page.addStyleTag({ content: css });
      await page.evaluate(tab => {
        const bar = document.createElement('div'); bar.className = 'console-bar';
        const nav = document.getElementById('tenantTabs'); nav.before(bar); bar.append(nav);
        if (tab === 'board') bar.append(document.querySelector('[data-view="board"].tenant-view > .tenant-admin-panel'));
      }, tab);
    }
    if (act) await act(page);
    await page.evaluate(() => document.getElementById('toast').remove());
    await page.evaluate(y => scrollTo(0, y), scroll);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, name + '.png'), fullPage: full });
    console.log(name, JSON.stringify(await page.evaluate(measure)));
    await ctx.close();
  };
  await shot('0-vorher-1440', 1440, 900, { glass: false });
  await shot('1-rechner-1440', 1440, 900);
  await shot('2-rechner-1920', 1920, 1080);
  await shot('3-rechner-1440-gescrollt', 1440, 900, { scroll: 330 });
  await shot('4-handy-375', 375, 812);
  await shot('5-handy-375-gescrollt', 375, 812, { scroll: 720 });
  await shot('6-anderer-reiter-1440', 1440, 900, { tab: 'entries' });
  await shot('7-weniger-transparenz-1440', 1440, 900, { media: { name: 'prefers-reduced-transparency', value: 'reduce' } });
  await browser.close();
})();
