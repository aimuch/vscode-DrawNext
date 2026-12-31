// @ts-check
// Loads the diagram renderer (src/webview/mermaid.js) on first use, so a page that shows a kept
// result or no Mermaid diagram skips it.
(function () {
  const self = /** @type {HTMLScriptElement} */ (document.currentScript);
  const url = new URL('../vendor/mermaid.js', self.src).toString();
  /** @type {Promise<any> | null} */
  let loading = null;

  /** @returns {Promise<any>} the renderer module */
  function load() {
    loading ??= import(url).catch((err) => {
      loading = null;
      throw err;
    });
    return loading;
  }

  const isDark = (/** @type {string} */ theme) => theme === 'dark' || theme === 'drawnext-dark';

  // @ts-ignore attach to window for the webview scripts
  window.DrawNextMermaid = {
    load,
    isDark,
    /**
     * @param {string} id
     * @param {string} source
     * @param {{ theme: string, look?: string, lines?: string }} style
     * @returns {Promise<string>} SVG markup
     */
    async render(id, source, style) {
      const { render } = await load();
      const background = isDark(style.theme)
        ? getComputedStyle(document.body).getPropertyValue('--vscode-editor-background').trim() || undefined
        : undefined;
      return render(id, source, { ...style, background });
    },
  };
})();
