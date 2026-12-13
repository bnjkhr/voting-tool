const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
const rootVars = (css) => {
  const block = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')));
  return Object.fromEntries([...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+):([^;]+);/g)]
    .map(([, name, value]) => [name, value.replace(/\s+/g, ' ').trim()]));
};

test('Landing nutzt dieselben Glaswerte wie das Board', () => {
  const board = rootVars(read('style.css'));
  const landing = rootVars(read('landing.css'));
  for (const name of ['--accent-strong', '--hairline', '--glass', '--glass-solid', '--glass-filter', '--glass-edge',
    '--glass-shadow', '--tab-active', '--tab-shadow', '--panel', '--panel-edge', '--panel-shadow', '--card-shadow',
    '--badge', '--backdrop']) {
    assert.ok(board[name], `${name} fehlt in style.css`);
    assert.equal(landing[name], board[name], name);
  }
  assert.equal(landing['--bg'], board['--background']);
  assert.equal(landing['--secondary'], board['--text-secondary']);
  assert.equal(landing['--muted'], board['--text-muted']);
  assert.equal(landing['--accent'], 'var(--accent-strong)');
});

test('Landing bleibt ohne Glas lesbar (Kopfzeile und erster Bildschirm sind flach, ohne Glas und Verlauf)', () => {
  const css = read('landing.css');
  assert.doesNotMatch(css, /\.nav \.nav-inner \{[^}]*backdrop-filter/);
  assert.doesNotMatch(css, /body::before/);
  assert.match(css, /@supports not \([^{]*backdrop-filter[^{]*\{\s*:root \{ --glass: var\(--glass-solid\); \}/);
  assert.match(css, /prefers-reduced-transparency: reduce\) \{\s*:root \{\s*--glass: var\(--glass-solid\);\s*--glass-filter: none;\s*--backdrop: none;/);
});
