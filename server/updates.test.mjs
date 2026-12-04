import assert from 'node:assert/strict';
import test from 'node:test';
import { validRoot, quote } from './updates.js';

test('deployment roots reject traversal and shell injection', () => {
  assert.equal(validRoot('/data/v6/out/apps-1'), true);
  for (const root of ['/', '/data/../etc', '/data/./app', '/data;id', '/data/$(id)', 'relative', '/data\n/etc']) {
    assert.equal(validRoot(root), false, root);
  }
});
test('shell values are literal single quoted arguments', () => {
  assert.equal(quote("a'b"), "'a'\\''b'");
  assert.equal(quote('$(id)'), "'$(id)'");
});
