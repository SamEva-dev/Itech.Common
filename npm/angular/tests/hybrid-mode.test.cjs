const {test} = require('node:test');
const assert = require('node:assert/strict');
const {resolveAuthGateHybridSession: resolve} = require('../.test-dist/authgate-hybrid-mode.js');

const anonymous = {status: 'anonymous'};
const conflict = {status: 'conflict'};
const legacy = {status: 'authenticated', mode: 'legacy'};
const oidc = {status: 'authenticated', mode: 'oidc'};

// Exhaustive combinations of valid local session evidence and explicit mode.
for (const [selectedMode, expected] of [
  [undefined, [anonymous, oidc, legacy, conflict]],
  [null, [anonymous, oidc, legacy, conflict]],
  ['legacy', [anonymous, anonymous, legacy, conflict]],
  ['oidc', [anonymous, oidc, anonymous, conflict]],
]) {
  for (const [index, [legacyAuthenticated, oidcAuthenticated]] of
      [[false, false], [false, true], [true, false], [true, true]].entries()) {
    test(`hybrid: mode=${selectedMode}, legacy=${legacyAuthenticated}, oidc=${oidcAuthenticated}`, () => {
      const evidence = Object.freeze({selectedMode, legacyAuthenticated, oidcAuthenticated});
      assert.deepEqual(resolve(evidence), expected[index]);
    });
  }
}

test('hybrid: an invalid mode or non-boolean evidence cannot select a credential', () => {
  assert.deepEqual(resolve({selectedMode: 'automatic', legacyAuthenticated: false, oidcAuthenticated: true}), conflict);
  assert.deepEqual(resolve({selectedMode: 'legacy', legacyAuthenticated: 'true', oidcAuthenticated: false}), conflict);
  assert.deepEqual(resolve({selectedMode: 'oidc', legacyAuthenticated: false, oidcAuthenticated: 1}), conflict);
});

test('hybrid: loss of an explicitly selected session never falls back to another identity', () => {
  assert.deepEqual(resolve({selectedMode: 'legacy', legacyAuthenticated: true, oidcAuthenticated: false}), legacy);
  assert.deepEqual(resolve({selectedMode: 'legacy', legacyAuthenticated: false, oidcAuthenticated: true}), anonymous);
  assert.deepEqual(resolve({selectedMode: 'oidc', legacyAuthenticated: false, oidcAuthenticated: true}), oidc);
  assert.deepEqual(resolve({selectedMode: 'oidc', legacyAuthenticated: true, oidcAuthenticated: false}), anonymous);
});
