// @ts-check
// Replaces `elkjs/lib/elk.bundled.js` for Mermaid (see esbuild.mjs). The layout engine lives in
// its own file, `media/vendor/elk.js`, which is only loaded for diagrams that need it.
//
// It runs on the page on purpose. In a worker, 400 nodes block the page for 0.3 s instead of
// 0.8 s, but each large preview then keeps about 90 MB more, even after the worker is closed.
import ElkApi from 'elkjs/lib/elk-api.js';

let edgeRouting = '';

/** @param {string} routing ELK edge routing, or empty for Mermaid's default */
export function setEdgeRouting(routing) {
  edgeRouting = routing;
}

/** @type {Promise<any> | undefined} */
let engine;
function loadElk() {
  engine ??= import(new URL('./elk.js', import.meta.url).href).then(
    ({ default: run }) => {
      /** @type {any} */
      const module = { exports: {} };
      run(module, module.exports, globalThis, document);
      return new ElkApi({ workerFactory: () => new module.exports.Worker() });
    },
  );
  // A failed load is tried again with the next diagram.
  engine.catch(() => (engine = undefined));
  return engine;
}

export default class Elk {
  /** @param {any} graph */
  async layout(graph) {
    if (edgeRouting) {
      graph.layoutOptions = { ...graph.layoutOptions, 'elk.edgeRouting': edgeRouting };
    }
    return (await loadElk()).layout(graph);
  }
}
