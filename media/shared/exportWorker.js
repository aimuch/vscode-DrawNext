// @ts-check
// Background page for exports without an open preview: renders Mermaid and turns SVG into PNG.
(function () {
  // @ts-ignore injected by VS Code
  const vscode = acquireVsCodeApi();
  // @ts-ignore injected by mermaidLoader.js
  const mermaidLoader = window.DrawNextMermaid;
  // @ts-ignore injected by raster.js
  const raster = window.DrawNextRaster;
  const { pngScale, errPngRaster } = document.body.dataset;
  const failure = errPngRaster || 'Rasterization failed';
  let seq = 0;
  /** @type {Promise<void>} */
  let jobs = Promise.resolve();

  /** @param {string} markup @param {number} width @param {number} height @param {string} background */
  async function toPng(markup, width, height, background) {
    const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' }));
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error(failure));
        img.src = url;
      });
      const scale = raster.safeScale(width, height, Math.max(1, Number(pngScale) || 2));
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.ceil(height * scale);
      const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return { data: raster.toPng(canvas, failure), scale };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** @param {any} msg */
  async function run(msg) {
    const isMermaid = msg.jobKind !== 'svg_raster';
    const markup = isMermaid ? await mermaidLoader.render(`dg-worker-${++seq}`, msg.source, msg.style) : msg.source;
    const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement));
    const box = svg.viewBox && svg.viewBox.baseVal;
    const width = (box && box.width > 0 ? box.width : parseFloat(svg.getAttribute('width') || '')) || 400;
    const height = (box && box.height > 0 ? box.height : parseFloat(svg.getAttribute('height') || '')) || 300;
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.removeAttribute('style');
    const serialized = new XMLSerializer().serializeToString(svg);
    if (msg.format === 'svg') {
      return { data: serialized, width, height };
    }
    const background = isMermaid && mermaidLoader.isDark(msg.style.theme) ? '#1e1e1e' : '#ffffff';
    return { ...(await toPng(serialized, width, height, background)), width, height };
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || msg.type !== 'renderOffscreen') {
      return;
    }
    jobs = jobs.then(async () => {
      const result = await run(msg).catch((err) => ({ error: String((err && err.message) || err) }));
      vscode.postMessage({ type: 'offscreenRendered', requestId: msg.requestId, ...result });
    });
  });
  vscode.postMessage({ type: 'workerReady' });
})();
