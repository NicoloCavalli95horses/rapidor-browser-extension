//===================
// Import
//===================
import { emit, events, eventBus } from '../../utils/eventBus.js';
import { debounceWithMaxTime, log, isSerializableValue, recordMetric, metricKeys } from '../../utils/utils.js';
import { Graph } from './graph.js';
import { config } from '../../config.js';
import { PreIndexing } from './preindexing.js';
import { analysisActivity } from '../analysis/activity.js';


//===================
// Class
//===================
export class Bridge {
  // `mode` defaults from the global config (production wiring, index.js) but is accepted as a
  // parameter so tests can exercise 'full' vs 'minimal' without mutating config.js's frozen
  // singleton (Object.freeze — reassigning config.mode would throw under ESM's strict mode anyway).
  constructor(stateManager, { mode = config.mode } = {}) {
    this.stateManager = stateManager; // needed to wait for the save pipeline to drain (waitToAction)
    this.mode = mode;
    this.nodeMap = new WeakMap();
    this.nodeId = 0;
    this.preindexing = new PreIndexing();

    this.componentIndex = new Map(); // componentId -> Set<nodeId>
    this.componentTypes = new WeakMap(); // componentType -> componentId
    this.componentId = 0;

    this._lastState = undefined; // save last state locally to be read from other scripts
    this._lastRoot = undefined;  // most recent fiber root seen on a commit (for a forced capture)
    this._captureChain = Promise.resolve(); // serialises captures: shared id maps must not interleave
  }


  // Connect to React specific APIs
  init() {
    eventBus.subscribe(e => {
      if (e.type === events.DB_SUCCESS && e.payload.type === events.STATE_UPDATE) {
        // The STATE store (autoIncrement) assigned this snapshot's key; stamp the buffered
        // preindexing rows with it so they link to the snapshot actually saved, then persist them.
        // (_lastState itself is no longer set here: handleStateGraph already sets it eagerly, as
        // soon as the graph is computed — see its own comment for why that matters.)
        this.preindexing.emit({ graphIndex: e.payload.response?.key });
      }
    });

    this.listenToFiberCommits();
  }



  // Returns snapshots of the current state of the component tree
  // The state is updated automatically by React
  listenToFiberCommits() {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (!hook) { return; }
    const self = this;
    let original = hook.onCommitFiberRoot; // save original reference
    original = wrap(original);

    const handleCommit = debounceWithMaxTime(async (fiber) => {
      await self.capture(fiber);
    }, { debounceT: config.debounceTimeMs, maxT: config.throttleTimeMs });

    function wrap(fn) {
      return function (rendererID, root, ...args) {
        if (root && root?.current) {
          self._lastRoot = root.current; // remember it so waitToAction can force a capture on demand
          handleCommit(root.current);
        }
        return fn?.apply(this, [rendererID, root, ...args]);
      };
    }

    // if someone attempts to wrap this function, it will receive
    // the wrapped version and not the original one
    Object.defineProperty(hook, 'onCommitFiberRoot', {
      configurable: true,
      get() {
        return original;
      },
      set(fn) {
        original = wrap(fn);
      }
    });

    log({ module: 'bridge', msg: 'listening to fiber commits changes' });
  }



  // Computes the graph and sets _lastState right away, synchronously with this call — NOT from the
  // DB_SUCCESS event emitted below. StateManager.handleUpdate() skips emitting DB_SUCCESS entirely
  // when this fingerprint is already stored (a legitimate, common case: the crawler reloads and
  // replays the same page many times while backtracking its DFS, and most remounts land on a
  // fingerprint already seen earlier in this same run). Without this, a crawler calling
  // waitToAction() (which only waits for the save pipeline to go idle, duplicate or not) then
  // getLatestState() right after would get `undefined` on every one of those duplicate remounts —
  // not because nothing was captured, but because the one DB-confirmed signal _lastState used to
  // depend on never fires for a dup. Setting it here instead means getLatestState() always reflects
  // the most recently computed graph for the current page, independently of whether StateManager
  // decides there is anything new to persist for it.
  async handleStateGraph(fiber) {
    const payload = await this.getStateGraph(fiber);
    this._lastState = payload;

    // 'minimal' mode: a crawler is driving (HTTPTracker/AnalysisManager are not even instantiated —
    // see index.js), and it does its own fingerprint-based novelty check and preindexing on the
    // graph it reads back via getLatestState() (already up to date above, regardless of mode).
    // Routing this graph through StateManager here would only duplicate that work for no reader:
    // nothing in minimal mode ever queries RAPIDOR's own STATE/PREINDEXING stores back (full mode's
    // panel/AnalysisManager do). Skipping the emit skips the whole save+dedup+preindexing pipeline
    // this one event triggers, which also means waitToAction()'s waitForIdle() has nothing to wait
    // on: minimal mode stays as fast as the capture itself.
    if (this.mode !== 'minimal') {
      emit({ type: events.STATE_UPDATE, payload });
    }
  }



  // Captures a snapshot of `fiber`, serialised: getStateGraph mutates shared id maps (resetIds), so
  // a debounced commit and a forced capture (settle) must never run at the same time.
  capture(fiber) {
    this._captureChain = this._captureChain
      .catch(() => { })
      .then(() => this.handleStateGraph(fiber));
    return this._captureChain;
  }



  // Forces a snapshot of the current component tree now (skipping the debounce) and waits for it to
  // reach the DB (saved, or recognised as an existing duplicate). Returns true once the page under
  // exploration has at least one state in the DB; false if React has not committed yet.
  async settle() {
    if (!this._lastRoot) { return false; } // React has not rendered yet: nothing to capture
    await this.capture(this._lastRoot);
    await this.stateManager?.waitForIdle();
    return true;
  }



  // Wait-to-action handshake: a crawler calls this (window.__RAPIDOR__waitToAction) before acting on
  // the page. It resolves true once the current page's state has been captured and persisted, so the
  // crawler never navigates away before RAPIDOR has recorded at least one state. It polls because
  // React may not have committed the instant the page looks stable to the crawler. Never throws:
  // false means "not ready within timeoutMs", and the crawler proceeds anyway.
  async waitToAction({ timeoutMs = 5000, pollMs = 150 } = {}) {
    const deadline = Date.now() + timeoutMs;
    do {
      try {
        if (await this.settle()) { return true; }
      } catch { /* fall through and retry until the deadline */ }
      if (Date.now() >= deadline) { break; }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    } while (Date.now() < deadline);

    return false;
  }



  // Analysis handshake: a crawler calls this (window.__RAPIDOR__waitForAnalysis) after acting on the
  // page, so RAPIDOR can finish analysing the result (the query-param probing and the swapped-id
  // request/response evaluation) before the crawler reloads to the next element. It first settles the
  // current state (which, via its DB_SUCCESS, kicks off the analysis), then waits for the analysis
  // pipeline to go idle. Returns true when idle, false if it timed out; never throws.
  async waitForAnalysis({ timeoutMs = 8000, quietMs = 400 } = {}) {
    try {
      await this.settle();
      return await analysisActivity.whenIdle({ timeoutMs, quietMs });
    } catch {
      return false;
    }
  }



  // [entry point] gets and returns the graph
  async getStateGraph(fiber) {
    const g = new Graph();
    const graph = g.createGraph();
    this.resetIds();
    this.visitFiber({ node: fiber, parentId: null, graph, g });

    graph.componentIndex = this.buildComponentIndex(); // index of componentId: [node-1, node-2, ...]
    graph.fingerprint = await this.getFingerprint(graph); // used to compare graphs
    // graphIndex is left unset on purpose: the autoIncrement STATE store assigns it on save, which
    // keeps keys unique across tabs. The assigned key is read back and used to stamp preindexing.

    const componentCount = Object.keys(graph.componentIndex).length;
    recordMetric({ key: metricKeys.COMPONENTS_IN_LAST_SNAPSHOT, value: componentCount, mode: 'set' });
    recordMetric({ key: metricKeys.MAX_COMPONENTS_SEEN, value: componentCount, mode: 'max' });
    recordMetric({ key: metricKeys.NODES_IN_LAST_SNAPSHOT, value: Object.keys(graph.nodes).length, mode: 'set' });

    return graph;
  }



  // [main visit handler] prune React fiber object and save relations on projected graph
  // > Parent/Child: The parent is updated to the closest "kept" node above it in the hierarchy (A:B:C -> B invalid -> A parent of B)
  // > Sibling: The loop only consider the kept nodes, so only valid siblings are connected to each other, while the invalid siblings are skipped (A:B:C -> B invalid -> A sibling of B)
  // No need to keep information about the filtered nodes: the keptChildren list takes care of reconstructing the list of remaining siblings
  visitFiber({ node, parentId, graph, g }) {
    if (!node) { return null; }

    const context = this.processNode(node);
    let currentParentId = parentId;

    if (context.keep) {
      // add node
      g.addNode({ graph, id: context.id, data: context.data });

      // Process primitive values for preindexing — 'full' mode only (its own AnalysisManager is the
      // only reader of these rows; in 'minimal' mode the crawler preindexes the same graph itself
      // from getLatestState(), so buffering here would just grow this.preindexing.data forever with
      // nothing to ever flush it: handleStateGraph() skips the STATE_UPDATE that normally triggers
      // preindexing.emit() in minimal mode, see its own comment). The graphIndex is not known yet
      // (the store assigns it on save); the rows are stamped with it in preindexing.emit().
      if (this.mode !== 'minimal') {
        this.preindexing.prepareData({
          nodeId: context.id,
          key: context.data.key,
          props: context.data.props
        });
      }

      if (parentId) {
        // link to parent
        g.addRelation({ graph, fromId: parentId, toId: context.id, type: "child" });
      }

      currentParentId = context.id; // updated only if the node is kept
    }

    const keptChildren = this.visitChildren({ node, parentId: currentParentId, graph, g });

    // link siblings
    for (let idx = 0; idx < keptChildren.length; idx++) {
      const child = keptChildren[idx];
      const next = keptChildren[idx + 1];

      g.addRelation({
        graph,
        fromId: child.id,
        toId: next?.id ?? null,
        type: "sibling",
        siblingMeta: {
          relativeIdx: idx,
          fiberIdx: child.fiberIdx,
        }
      });
    }

    return context.keep ? { keptId: context.id } : null;
  }



  // [node processing] decide whether to keep a node, assign componentId (id of istance), serialize props, returns data
  processNode(node) {
    const keep = this.shouldKeepNode(node.tag);
    if (!keep) { return { keep: false }; }

    const id = this.getNodeId(node);
    const componentId = this.getComponentTypeId(node.elementType ?? node.type);
    this.updateComponentIndex(componentId, id);

    const dom = this.findDOMNode(node);

    return {
      keep: true,
      id,
      data: {
        id,
        dom: this.openingTag(dom),
        componentId,
        key: node.key,
        tag: node.tag,
        name: this.filterReactComponentName(node.type),
        props: this.getSerializableValues({ obj: node.memoizedProps }),
      }
    };
  }

  // The element's own start tag (`<a class="x" href="/y">`): RAPIDOR only reads its tag/role/class, and the
  // full outerHTML repeated each subtree at every ancestor (~60% of a graph). The shallow copy lives in an
  // inert document, so no custom-element constructor runs and no resource loads. Text nodes -> null.
  openingTag(dom) {
    // Element is a browser global; outside a DOM context (eg. unit tests under Node) there is no tag.
    if (typeof Element === 'undefined' || !(dom instanceof Element)) { return null; }
    this._inertDoc ??= document.implementation.createHTMLDocument('');
    const html = this._inertDoc.importNode(dom, false).outerHTML;
    let quote = null;
    for (let i = 0; i < html.length; i++) {
      const c = html[i];
      if (quote) { if (c === quote) { quote = null; } }
      else if (c === '"' || c === "'") { quote = c; }
      else if (c === '>') { return html.slice(0, i + 1); }
    }
    return html || null;
  }

  // return the first DOM element among children nodes
  findDOMNode(fiber) {
    if (!fiber) { return null; }

    // HostComponent o HostText. Node is a browser global: guard it so a non-DOM context (eg. unit
    // tests under Node, where the fiber is a plain stub) does not throw a ReferenceError here.
    if (typeof Node !== 'undefined' && fiber.stateNode instanceof Node) {
      return fiber.stateNode;
    }

    let child = fiber.child;

    while (child) {
      const result = this.findDOMNode(child);
      if (result) { return result; }

      child = child.sibling;
    }

    return null;
  }



  visitChildren({ node, parentId, graph, g }) {
    const keptChildren = [];

    let child = node.child;
    let fiberIdx = 0; // original index of sibling (0 -> first of sibling)

    while (child) {
      const result = this.visitFiber({ node: child, parentId, graph, g });

      if (result?.keptId) {
        keptChildren.push({ id: result.keptId, fiberIdx });
      }

      child = child.sibling;
      fiberIdx++;
    }

    return keptChildren;
  }



  // Returns a map of the component instances {1: ['node-1','node-2'], 2: ['node-3'], ...}
  buildComponentIndex() {
    const componentIndex = {};

    for (const [componentId, nodeIds] of this.componentIndex) {
      componentIndex[componentId] = Array.from(nodeIds);
    }

    return componentIndex;
  }



  // Return true if the node is valid
  shouldKeepNode(tag) {
    return config.tagsWhitelist.includes(tag);
  }



  // feature-based (shape-based) fingerprint: create an id considering the relations shape
  // NOTE: the relation object only exposes `nextSibling`/`prevSibling`/`siblingMeta.relativeIdx`
  // (see graph.js addRelation); `sibling`/`siblingIdx` do not exist on it and were always undefined,
  // which made the fingerprint blind to sibling order/structure.
  async getFingerprint(graph) {
    const edgeLabels = Object.values(graph.relations).map(n => `${n.parent}:${n.child}:${n.nextSibling}:${n.siblingMeta?.relativeIdx}`).sort();
    const signature = JSON.stringify(edgeLabels);
    return await this.digestMessage(signature);
  }



  async digestMessage(message) {
    const encoder = new TextEncoder();
    const data = encoder.encode(message);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);

    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }



  // update the index of components
  updateComponentIndex(componentId, nodeId) {
    if (!Number.isInteger(componentId)) { return; }
    if (!this.componentIndex.has(componentId)) {
      this.componentIndex.set(componentId, new Set());
    }
    this.componentIndex.get(componentId).add(nodeId);
  }



  // returns an id that is mapped to the component type
  // this is required to find istances of the same component other than its siblings
  getComponentTypeId(type) {
    if (type == null) { return; }
    let componentFn = undefined;

    if (typeof type === "object" && type.$$typeof) {
      const tag = type.$$typeof;

      if (tag === Symbol.for("react.memo")) {
        componentFn = type.type; // function
      } else if (tag === Symbol.for("react.forward_ref")) {
        componentFn = type.render; // function
      } else if (tag === Symbol.for("react.provider") || tag === Symbol.for("react.consumer")) {
        componentFn = type._context; // object
      } else if (tag === Symbol.for("react.context")) {
        componentFn = type; // object
      }
    }

    const valid = ["function"].includes(typeof type) || componentFn;
    if (!valid) { return; }

    if (!this.componentTypes.has(type)) {
      this.componentId++;
      this.componentTypes.set(type, this.componentId);
    }

    return this.componentTypes.get(type);
  }



  getNodeId(node) {
    let id = this.nodeMap.get(node);

    if (!id) {
      id = `node-${this.nodeId++}`;
      this.nodeMap.set(node, id);
    }

    return id;
  }



  resetIds() {
    this.nodeMap = new WeakMap();
    this.nodeId = 0;
    this.componentIndex = new Map();
    this.componentTypes = new WeakMap();
    this.componentId = 0;
  }



  filterReactComponentName(type) {
    if (typeof type === 'function') { return; }

    if (typeof type?.displayName === "string") {
      return type.displayName;
    }
    if (typeof type?.name === "string") {
      return type.name;
    }
  }



  // Traverse props object at a given depth and return only serializable values
  getSerializableValues({ obj, path, parentKey, depth = 0, maxDepth = config.maxExplorationDepth } = {}) {
    if (!path) { path = new Set(); } // current path in recursive exploration
    if (obj === null || typeof obj !== "object") { return obj; }
    if (path.has(obj)) { return "[circular]"; } // example: const obj = {}; obj.self = obj;
    if (depth >= maxDepth) { return "[max-depth]"; } // does not stop the algorithm but block the current exploration if too deep

    path.add(obj);

    const result = Array.isArray(obj) ? [] : {};
    const keys = Object.keys(obj).slice(0, config.maxExplorationKeys);

    for (const key of keys) {
      if (typeof key === "symbol") { continue; }
      const value = obj[key];

      if (!isSerializableValue(value)) {
        result[key] = `[non-serializable:${value?.constructor?.name}]`;
        continue;
      }

      // random key values inside location breaks snapshot equality
      if (key === "key" && parentKey === "location") { continue; }

      const isExplorable = (typeof value === "object" && value !== null);

      result[key] = isExplorable
        ? this.getSerializableValues({ obj: value, path, parentKey: key, depth: depth + 1, maxDepth })
        : result[key] = value;
    }

    // The following line prevents false positives in different branches:
    // const shared = { value: 42 };
    // const obj = {a: shared,b: shared}; (this is not [circular], it is just a reuse)
    path.delete(obj);

    return result;
  }



  getLastState() {
    return this._lastState;
  }
}
