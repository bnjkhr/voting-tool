const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

// Ohne Browser prüfbar: Die Umbruchregel gilt am body und damit vererbt für jeden Nutzertext,
// und nur die Rechtstexte heben sie auf. Die Breite selbst misst erst ein Browser.
test('lange Wörter in Nutzertexten brechen um, statt die Seite zu verbreitern', () => {
  const css = read('style.css');
  assert.match(css, /\nbody \{[^}]*\boverflow-wrap: anywhere;/);
  const ohneRechtstexte = css.replace(/\n\.legal-page \{[^}]*\}/, '');
  for (const [name, text] of [['style.css', ohneRechtstexte], ...['index.html', 'tenant-admin.html'].map((n) => [n, read(n)])]) {
    assert.doesNotMatch(text, /overflow-wrap:\s*(normal|break-word)|word-break:\s*(normal|keep-all)/, name);
  }
});

test('Board und Konsole laden die Datei mit der Umbruchregel', () => {
  for (const name of ['index.html', 'tenant-admin.html']) {
    assert.match(read(name), /<link[^>]+href="\/?style\.css/, name);
  }
});
