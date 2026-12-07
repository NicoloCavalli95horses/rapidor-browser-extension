//===================
// Import
//===================
import { EligibilityGate } from '../modules/state/eligibility.js';
import { metrics, metricKeys } from '../utils/utils.js';
import assert from 'node:assert';

//===================
// Test suite
//===================
// The gate decides whether the app under test is worth analysing: it flags eligibility when two
// sibling React components (instances of the same component) carry props that differ on an
// authZ-relevant key. These cover the pure, side-effect-free parts — sibling token extraction, the
// identifier filter — and flagEligible()'s persistence/idempotency. handleState()/init() depend on
// the bridge (window.postMessage, the HuggingFace classifier) and the rxjs event bus, which belong
// in integration tests.

// Builds a minimal state graph of a parent with two sibling children (instances of the same
// component by default), wiring the sibling relation the way Bridge/Graph do.
function graphWithSiblings({ propsA, propsB, componentIdA = 1, componentIdB = 1 } = {}) {
  return {
    fingerprint: `fp-${Math.random()}`,
    nodes: {
      a: { id: 'a', componentId: componentIdA, props: propsA },
      b: { id: 'b', componentId: componentIdB, props: propsB },
    },
    relations: {
      a: { nextSibling: 'b', siblingMeta: { relativeIdx: 0 } },
      b: { prevSibling: 'a' },
    },
  };
}

describe('EligibilityGate', function () {
  describe('collectSiblingDiffTokens', function () {
    const gate = new EligibilityGate(null);

    it('collects the differing key name and differing string values of same-component siblings', function () {
      const graph = graphWithSiblings({
        propsA: { title: 'Doc', isPremium: false, badge: 'free' },
        propsB: { title: 'Doc', isPremium: true, badge: 'premium' },
      });

      const tokens = gate.collectSiblingDiffTokens({ graph });

      // isPremium differs (key), badge differs (key + both string values)
      assert.ok(tokens.includes('isPremium'), 'includes the differing key isPremium');
      assert.ok(tokens.includes('badge'), 'includes the differing key badge');
      assert.ok(tokens.includes('free'), 'includes the differing value "free"');
      assert.ok(tokens.includes('premium'), 'includes the differing value "premium"');
      // unchanged key must not surface
      assert.ok(!tokens.includes('title'), 'does not include unchanged key title');
    });

    it('returns nothing for identical siblings', function () {
      const props = { title: 'Doc', isPremium: true };
      const tokens = gate.collectSiblingDiffTokens({
        graph: graphWithSiblings({ propsA: { ...props }, propsB: { ...props } }),
      });
      assert.deepEqual(tokens, []);
    });

    it('skips siblings that are instances of different components', function () {
      const tokens = gate.collectSiblingDiffTokens({
        graph: graphWithSiblings({
          propsA: { role: 'admin' },
          propsB: { role: 'guest' },
          componentIdA: 1,
          componentIdB: 2,
        }),
      });
      assert.deepEqual(tokens, [], 'different componentId pairs are not compared');
    });

    it('detects a key present on one sibling and absent on the other', function () {
      const tokens = gate.collectSiblingDiffTokens({
        graph: graphWithSiblings({
          propsA: { locked: true },
          propsB: {},
        }),
      });
      assert.ok(tokens.includes('locked'), 'presence difference surfaces the key');
    });
  });

  describe('isValidToken', function () {
    const gate = new EligibilityGate(null);

    it('accepts short identifier-like tokens', function () {
      assert.equal(gate.isValidToken('isPremium'), true);
      assert.equal(gate.isValidToken('role'), true);
    });

    it('rejects spaces, pure numbers, symbols and over-long strings', function () {
      assert.equal(gate.isValidToken('free trial'), false);
      assert.equal(gate.isValidToken('12345'), false);
      assert.equal(gate.isValidToken('a-b'), false);
      assert.equal(gate.isValidToken('x'.repeat(51)), false);
      assert.equal(gate.isValidToken(42), false);
    });
  });

  describe('flagEligible', function () {
    it('flips the flag, persists the verdict and records the keys', async function () {
      const saved = [];
      const gate = new EligibilityGate({
        setEligibility: async (payload) => { saved.push(payload); return { key: 'eligibility' }; },
      });

      assert.equal(gate.isEligible(), false);

      await gate.flagEligible({ keys: ['isPremium', 'role'] });

      assert.equal(gate.isEligible(), true);
      assert.equal(saved.length, 1, 'persisted exactly once');
      assert.equal(saved[0].isEligible, true);
      assert.deepEqual(saved[0].keys, ['isPremium', 'role']);
      assert.equal(metrics[metricKeys.APP_ELIGIBLE], 1);
      assert.ok(metrics[metricKeys.ELIGIBILITY_KEYS] instanceof Set);
      assert.ok(metrics[metricKeys.ELIGIBILITY_KEYS].has('isPremium'));
    });

    it('is idempotent: a second call does not persist again', async function () {
      const saved = [];
      const gate = new EligibilityGate({
        setEligibility: async (payload) => { saved.push(payload); return { key: 'eligibility' }; },
      });

      await gate.flagEligible({ keys: ['role'] });
      await gate.flagEligible({ keys: ['role'] });

      assert.equal(saved.length, 1, 'only the first call writes');
    });
  });
});
