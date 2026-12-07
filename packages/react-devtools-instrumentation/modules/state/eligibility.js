//===================
// Import
//===================
import { eventBus, events } from '../../utils/eventBus.js';
import { filter } from 'rxjs/operators.js';
import { log, isPlainObject, recordMetric, metricKeys } from '../../utils/utils.js';
import { sendToBridge } from '../../utils/clientToBridge.js';
import { config } from '../../config.js';



//===================
// Class
//===================
/**
 * Eligibility gate.
 *
 * Decides whether the app under test is even worth analysing before any analysis runs. It watches
 * the React state graphs as they are captured (STATE_UPDATE) and looks at *siblings* — instances of
 * the same component rendered side by side (eg. the rows of a list). When two siblings carry props
 * that differ on a key the HuggingFace model considers authorization-relevant (eg. `isPremium`,
 * `locked`, `role`), that is the signature of client-side feature gating with no guaranteed
 * server-side check — exactly the shape RAPIDOR hunts for. The app is then flagged eligible:
 * `isEligible: true` is saved to the DB and logged.
 *
 * It keeps analysing captured states until it flags eligibility, and stops as soon as it does (the
 * flag only ever flips once per run). While the flag is false, downstream computation (the whole
 * analysis pipeline, see AnalysisManager) stays blocked: there is no point testing an app that
 * shows no client-side authorization surface to begin with.
 *
 * It reuses the same classification path as the response evaluator — the CLASSIFY_KEYS bridge
 * action backed by the HuggingFace feature-extraction model (see the offscreen pipeline).
 */
export class EligibilityGate {
  constructor(stateManager) {
    this.stateManager = stateManager;
    this.eligible = false;
    this.subscription = null;
    this.checked = new Set(); // fingerprints of state graphs already analysed, to avoid re-work
  }



  async init() {
    // The DB is shared across tabs and survives reloads: a previous run (or another tab) on the same
    // app may already have flagged it. Honour that instead of re-discovering it.
    try {
      this.eligible = await this.stateManager.getEligibility();
    } catch {
      this.eligible = false;
    }

    if (this.eligible) {
      log({ module: 'eligibility', msg: 'App already flagged eligible (persisted): gate open, no further state analysis' });
      return;
    }

    this.subscribe();
    log({ module: 'eligibility', msg: 'Watching React states for authorization-relevant sibling differences' });
  }



  // Synchronous gate read for downstream modules (AnalysisManager): true once the app is eligible.
  isEligible() {
    return this.eligible;
  }



  // Re-arms the gate for a fresh run. Called from window.__RAPIDOR__reset() (after the DB is cleared)
  // so a crawler driving a new target on a persistent profile does not inherit the previous verdict.
  reset() {
    this.eligible = false;
    this.checked.clear();
    this.subscribe();
    log({ module: 'eligibility', msg: 'Gate reset: watching React states again' });
  }



  subscribe() {
    if (this.subscription) { return; }
    // Deliberately NOT tracked by analysisActivity: this is a meta-decision taken before the per-page
    // analysis the crawler's waitForAnalysis() handshake waits on, not a stage of it.
    this.subscription = eventBus
      .pipe(filter(e => e.type === events.STATE_UPDATE))
      .subscribe(e => { this.handleState({ graph: e.payload }).catch(() => {}); });
  }



  async handleState({ graph }) {
    if (this.eligible) { return; } // flag already set: stop analysing further React states
    if (!graph || !graph.nodes || !graph.relations) { return; }

    // Skip a graph whose exact shape we have already classified (snapshots repeat as the crawler
    // backtracks). Fingerprint is per-shape, so this avoids re-running the model on the same tree.
    if (graph.fingerprint) {
      if (this.checked.has(graph.fingerprint)) { return; }
      this.checked.add(graph.fingerprint);
    }

    const tokens = this.collectSiblingDiffTokens({ graph });
    if (!tokens.length) { return; }

    let results;
    try {
      ({ results } = await sendToBridge({ action: 'CLASSIFY_KEYS', payload: tokens }));
    } catch (err) {
      log({ module: 'eligibility', type: 'error', msg: `Key classification failed: ${err?.message ?? err}` });
      return;
    }

    const sensitiveKeys = (results ?? [])
      .filter(result => result?.isAuthZRelevant)
      .map(result => result.key);

    if (!sensitiveKeys.length) { return; }

    await this.flagEligible({ keys: [...new Set(sensitiveKeys)] });
  }



  // Walks the graph's sibling relations and, for each pair of adjacent siblings that are instances of
  // the same component, collects the identifier-like tokens (key names and string values) on which
  // their props differ. Adjacent pairs along the nextSibling chain are enough: any key that varies
  // anywhere across a sibling group differs between some two consecutive members of it.
  collectSiblingDiffTokens({ graph }) {
    const tokens = new Set();

    for (const [id, relation] of Object.entries(graph.relations)) {
      const siblingId = relation?.nextSibling;
      if (!siblingId) { continue; }

      const node = graph.nodes[id];
      const sibling = graph.nodes[siblingId];
      if (!node || !sibling) { continue; }

      // Compare instances of the same component only: props of two different component types are not
      // comparable, and nearly every key would "differ" (present on one, absent on the other).
      if (node.componentId == null || node.componentId !== sibling.componentId) { continue; }

      this.collectPairTokens({ a: node.props, b: sibling.props, tokens });
    }

    return [...tokens].filter(this.isValidToken);
  }



  // Deep-diffs two prop trees, adding to `tokens` the key name of every leaf that differs (by value,
  // type, or presence) plus any differing string values. Mirrors the token set the response
  // evaluator feeds to the same classifier, so both stages judge keys the same way.
  collectPairTokens({ a, b, tokens }) {
    const visited = new WeakSet();

    const walk = (left, right, key) => {
      if (left === right) { return; }

      if (isPlainObject(left) && isPlainObject(right)) {
        // guard against shared/circular references reached from both sides
        if (visited.has(left) || visited.has(right)) { return; }
        visited.add(left);
        visited.add(right);

        const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
        for (const childKey of keys) {
          walk(left[childKey], right[childKey], childKey);
        }
        return;
      }

      // leaf difference
      if (key != null) { tokens.add(String(key)); }
      if (typeof left === 'string') { tokens.add(left); }
      if (typeof right === 'string') { tokens.add(right); }
    };

    walk(a, b, null);
  }



  // Same identifier-like filter the response evaluator applies before classification: short, single
  // token, not purely numeric. Keeps noise (free text, ids, flags-as-numbers) out of the model.
  isValidToken(value) {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 50 &&
      !value.includes(' ') &&
      !/^\d+$/.test(value) &&
      /^[a-zA-Z0-9_]+$/.test(value)
    );
  }



  async flagEligible({ keys }) {
    if (this.eligible) { return; } // another in-flight classification won the race
    this.eligible = true;

    // Stop watching: the flag only flips once, and no further React states are analysed.
    this.subscription?.unsubscribe();
    this.subscription = null;

    recordMetric({ key: metricKeys.APP_ELIGIBLE, value: 1, mode: 'set' });
    for (const key of keys) {
      recordMetric({ key: metricKeys.ELIGIBILITY_KEYS, value: key, mode: 'unique' });
    }

    try {
      await this.stateManager.setEligibility({
        isEligible: true,
        keys,
        sessionID: config.sessionID,
        timestamp: Date.now(),
      });
    } catch (err) {
      log({ module: 'eligibility', type: 'error', msg: `Failed to persist eligibility: ${err?.message ?? err}` });
    }

    log({
      module: 'eligibility',
      type: 'warning',
      msg: `App flagged ELIGIBLE for analysis — authorization-relevant sibling prop differences on: ${keys.join(', ')}`,
    });
  }
}
