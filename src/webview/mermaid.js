// @ts-check
// The one place that configures Mermaid. Bundled into `media/vendor/mermaid.js` and used by the
// preview, the Markdown preview, Visual Diff, AI Studio and the background export page.
import mermaid from 'mermaid';
import { restyleEdges } from './edges.js';
import { setEdgeRouting } from './elk.js';
import { houseTheme } from './theme.js';

/**
 * @typedef {object} RenderOptions
 * @property {string} [theme] `drawnext`, `drawnext-dark` or the name of a Mermaid theme
 * @property {string} [look] `classic` or `handDrawn`
 * @property {string} [lines] `rounded`, `orthogonal`, `curved` or `oblique`
 * @property {boolean} [contrast] stronger outlines
 * @property {string} [background] page colour behind the diagram, used to mask lines under labels
 */

const DARK_THEMES = new Set(['dark', 'drawnext-dark']);

/** @param {string | undefined} theme */
export const isDarkTheme = (theme) => DARK_THEMES.has(theme || '');

/** Colours chosen in the diagram itself win: mixing them with ours would spoil both. */
const OWN_COLOURS = /["']?\btheme(?:Variables|CSS)?["']?\s*:/;

/**
 * Configuration written in the diagram: `%%{init: …}%%` directives and YAML front matter.
 * @param {string} source
 */
function ownConfig(source) {
  const frontMatter = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? '';
  return [frontMatter, ...(source.match(/%%\{[\s\S]*?\}%%/g) ?? [])].join('\n');
}

const LINES_BY_CURVE = [
  [/^rounded$/, 'rounded'],
  [/^(?:linear|step\w*)$/, 'orthogonal'],
  [/./, 'curved'],
];

/**
 * Mermaid's ELK layout ignores `curve`, so the closest line style stands in for it. With the
 * dagre layout `curve` works and the lines are left alone.
 * @param {string} own @param {string} lines
 */
function effectiveLines(own, lines) {
  const curve = /["']?\bcurve["']?\s*:\s*["']?(\w+)/.exec(own)?.[1];
  if (!curve) {
    return lines;
  }
  if (/["']?\b(?:layout|defaultRenderer)["']?\s*:\s*["']?dagre/.test(own)) {
    return 'rounded';
  }
  return String(LINES_BY_CURVE.find(([pattern]) => /** @type {RegExp} */ (pattern).test(curve))?.[1]);
}

/** Group title of a flowchart: the box with its left edge, then the title with its position. */
const GROUP_TITLE =
  /(<g class="cluster[^"]*"[^>]*><rect[^>]*? x=")([-\d.]+)("[^>]*?(?:\/>|><\/rect>)<g class="cluster-label[^"]*" transform="translate\()[-\d.]+(, ?)([-\d.]+)/g;

/**
 * Lines usually enter a group in the middle, right through a centred title.
 * @param {string} svg
 */
function alignGroupTitles(svg) {
  return svg.replace(GROUP_TITLE, (_, box, x, title, comma, y) => `${box}${x}${title}${Number(x) + 12}${comma}${Number(y) + 3}`);
}

let configured = '';
/** @type {Promise<unknown>} */
let queue = Promise.resolve();

/**
 * Renders one diagram. Calls run one after the other, because Mermaid's configuration is global.
 * @param {string} id
 * @param {string} source
 * @param {RenderOptions} [options]
 * @returns {Promise<string>} SVG markup
 */
export function render(id, source, options = {}) {
  const job = queue.then(() => renderNow(id, source, options));
  queue = job.catch(() => undefined);
  return job;
}

/** @param {string} id @param {string} source @param {RenderOptions} options */
async function renderNow(id, source, options) {
  const own = ownConfig(source);
  const look = options.look === 'handDrawn' ? 'handDrawn' : 'classic';
  const dark = isDarkTheme(options.theme);
  const house = (options.theme || '').startsWith('drawnext') && !OWN_COLOURS.test(own);
  const theme = house ? 'base' : (options.theme || '').startsWith('drawnext') ? (dark ? 'dark' : 'default') : options.theme || 'default';
  const lines = effectiveLines(own, options.lines || 'rounded');

  const strong = look === 'handDrawn' || options.contrast === true;

  const key = JSON.stringify([theme, look, house, dark, house && options.background, strong]);
  if (key !== configured) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      // Mermaid's own limits (500 connections, 50 KB) fail the whole diagram and cannot be
      // raised from within it.
      maxEdges: 10000,
      maxTextSize: 5000000,
      theme: /** @type {any} */ (theme),
      look: /** @type {any} */ (look),
      ...(house ? houseTheme(dark, options.background, strong) : { themeVariables: {}, themeCSS: '' }),
    });
    configured = key;
  }
  setEdgeRouting(lines === 'oblique' ? 'POLYLINE' : '');
  try {
    const result = await mermaid.render(id, source);
    const svg = house ? alignGroupTitles(result.svg) : result.svg;
    // Hand-drawn lines are sketched strokes, which must not be replaced by clean ones.
    return look === 'handDrawn' ? svg : restyleEdges(svg, lines);
  } finally {
    // Mermaid leaves its measuring container behind when a diagram has an error.
    document.getElementById(`d${id}`)?.remove();
  }
}
