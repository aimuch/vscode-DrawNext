// @ts-check
// Turns diagrams into PNG without exceeding what the browser can encode: beyond its limits
// Chromium returns an empty image instead of an error.
(function () {
  const MAX_SIDE = 65535;
  const MAX_AREA = 268435456;

  /**
   * Largest scale up to `scale` at which the diagram still fits into one canvas.
   * @param {number} width @param {number} height @param {number} scale
   */
  function safeScale(width, height, scale) {
    const limit = Math.min(MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));
    // Rounded down, so that ceil() of the scaled size stays inside the limit.
    return limit * 0.999 >= scale ? scale : Math.floor(limit * 999) / 1000;
  }

  /** @param {HTMLCanvasElement} canvas @param {string} failure @returns {string} PNG data URI */
  function toPng(canvas, failure) {
    const uri = canvas.toDataURL('image/png');
    if (!uri.startsWith('data:image/png;base64,')) {
      throw new Error(failure);
    }
    return uri;
  }

  // @ts-ignore shared with the webview scripts
  globalThis.DrawNextRaster = { safeScale, toPng };
})();
