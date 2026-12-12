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
});
