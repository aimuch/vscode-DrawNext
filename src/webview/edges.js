// @ts-check
// Line styles for connections. Mermaid keeps the points of every route in the SVG, so a style is
// a new path through the same points: the layout stays and no second render is needed.

/** @typedef {{ x: number, y: number }} Point */

const at = (/** @type {Point} */ p) => `${round(p.x)},${round(p.y)}`;
const round = (/** @type {number} */ n) => Math.round(n * 100) / 100;
const mix = (/** @type {Point} */ a, /** @type {Point} */ b, /** @type {number} */ t) => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
});

/** Straight segments with sharp corners. @param {Point[]} points */
export function orthogonalPath(points) {
  return `M${points.map(at).join('L')}`;
}

/**
 * Smooth curve through the middle of every segment, bending towards the corners. It never leaves
 * the corridor of the original route, so it does not run into nodes the layout avoided.
 * @param {Point[]} points
 */
export function curvedPath(points) {
  if (points.length < 3) {
    return orthogonalPath(points);
  }
  const PULL = 0.72;
  const last = points.length - 1;
  let from = points[0];
  let d = `M${at(from)}`;
  for (let i = 1; i < last; i++) {
    const corner = points[i];
    const to = i === last - 1 ? points[last] : mix(corner, points[i + 1], 0.5);
    d += `C${at(mix(from, corner, PULL))} ${at(mix(to, corner, PULL))} ${at(to)}`;
    from = to;
  }
  return d;
}

/**
 * The route's points, starting and ending where the drawn line does: Mermaid shortens lines to
 * leave room for arrow heads.
 * @param {string} encoded @param {string} d
 * @returns {Point[] | null}
 */
export function routePoints(encoded, d) {
  /** @type {any} */
  let points;
  try {
    points = JSON.parse(atob(encoded));
  } catch {
    return null;
  }
  const numbers = (d.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
  if (!Array.isArray(points) || points.length < 2 || numbers.length < 4) {
    return null;
  }
  if (!points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))) {
    return null;
  }
  return [
    { x: numbers[0], y: numbers[1] },
    ...points.slice(1, -1),
    { x: numbers[numbers.length - 2], y: numbers[numbers.length - 1] },
  ];
}

/** @param {string} svg @param {string} style @returns {string} */
export function restyleEdges(svg, style) {
  const draw = style === 'orthogonal' ? orthogonalPath : style === 'curved' ? curvedPath : null;
  if (!draw || !svg.includes('data-points=')) {
    return svg;
  }
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (doc.querySelector('parsererror')) {
    return svg;
  }
  for (const path of doc.querySelectorAll('path[data-points]')) {
    const points = routePoints(path.getAttribute('data-points') || '', path.getAttribute('d') || '');
    if (points) {
      path.setAttribute('d', draw(points));
    }
  }
  return new XMLSerializer().serializeToString(doc.documentElement);
}
