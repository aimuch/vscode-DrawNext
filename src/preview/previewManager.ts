import * as path from 'node:path';
import * as vscode from 'vscode';
import { onDidChangeAiApiKey } from '../ai/aiProviders';
import { navigateToCodeTarget } from '../codeLinks';
import { buildInteractiveHtmlBundle } from '../export/htmlExporter';
import { buildPdfDocument } from '../export/pdfWriter';
import { getLanguage, t } from '../l10n';
import type { DiagramDiagnostics } from '../language/diagramFeatures';
import { extractMermaidErrorLine } from '../language/symbols';
import { countPages, pickBlock, splitDiagrams } from '../plantuml/encoder';
import {
  CancelledError,
  extractPlantUmlError,
  PlantUmlRenderer,
  type PlantUmlOptions,
  type WorkerPhase,
} from '../plantuml/renderer';
import type { HostToPreviewMessage, PreviewToHostMessage } from '../protocol/messages';
import { renderD2Svg } from '../renderers/d2Renderer';
import { renderDotSvg } from '../renderers/dotRenderer';
import { renderWaveDromToSvg } from '../renderers/wavedromRenderer';
import {
  applySettingUpdate,
  getSettingsSnapshot,
  handleSettingsDrawerAction,
  openExtensionSettingsInVscode,
} from '../settingsSnapshot';
import { StateMachine, type MachineSnapshot, type TransitionRecord, type TransitionTable } from '../stateMachine';
import { config, decodeDataUri, getNonce, isDarkTheme, resolveAutoExportUri, saveBytes, withExtension } from '../util';
import { extractWalkthroughSteps } from '../walkthrough/walkthroughCore';
import { icon } from '../webviewIcons';
import { mermaidStyle } from './mermaidStyle';
import { RefreshPolicy } from './refreshPolicy';

export type DiagramKind = 'mermaid' | 'plantuml' | 'dot' | 'wavedrom' | 'd2';

export function diagramKind(document: vscode.TextDocument): DiagramKind | undefined {
  if (
    document.languageId === 'mermaid' ||
    document.languageId === 'plantuml' ||
    document.languageId === 'dot' ||
    document.languageId === 'wavedrom' ||
    document.languageId === 'd2'
  ) {
    return document.languageId;
  }
  const lower = document.uri.path.toLowerCase();
  if (lower.endsWith('.wave.json')) {
    return 'wavedrom';
  }
  const ext = path.extname(lower);
  if (ext === '.mmd' || ext === '.mermaid') {
    return 'mermaid';
  }
  if (['.puml', '.plantuml', '.pu', '.iuml', '.wsd'].includes(ext)) {
    return 'plantuml';
  }
  if (ext === '.dot' || ext === '.gv') {
    return 'dot';
  }
  if (ext === '.wavedrom') {
    return 'wavedrom';
  }
  if (ext === '.d2') {
    return 'd2';
  }
  return undefined;
}

interface PreviewState {
  uri: string;
  locked?: boolean;
}

export type PreviewPhase =
  | 'initializing'
  | 'debouncing'
  | 'rendering'
  | 'ready'
  | 'error'
  | 'empty'
  | 'suspended'
  | 'disposed';
export type PreviewEvent =
  | 'SCHEDULE_UPDATE'
  | 'START_RENDER'
  | 'RENDER_OK'
  | 'RENDER_EMPTY'
  | 'RENDER_ERROR'
  | 'RENDER_CANCELLED'
  | 'SUSPEND'
  | 'RESUME'
  | 'RETARGET'
  | 'DISPOSE';

const PREVIEW_TRANSITIONS: TransitionTable<PreviewPhase, PreviewEvent> = {
  initializing: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  debouncing: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  rendering: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    RENDER_CANCELLED: 'ready',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  ready: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  error: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  empty: {
    SCHEDULE_UPDATE: 'debouncing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    SUSPEND: 'suspended',
    RETARGET: 'initializing',
    DISPOSE: 'disposed',
  },
  suspended: {
    RESUME: 'initializing',
    START_RENDER: 'rendering',
    RENDER_OK: 'ready',
    RENDER_EMPTY: 'empty',
    RENDER_ERROR: 'error',
    RETARGET: 'suspended',
    DISPOSE: 'disposed',
  },
  disposed: {},
};

const PREVIEW_SETTLED: readonly PreviewPhase[] = ['ready', 'error', 'empty', 'suspended', 'disposed'];

type BlockSelectionState =
  | { mode: 'cursor'; line: number | undefined }
  | { mode: 'manual'; blockIndex: number; expectedEditorLine?: number };

export interface RenderStatus {
  state: 'pending' | 'rendered' | 'error' | 'empty';
  width?: number;
  height?: number;
  error?: string;
  count: number;
}

type OffscreenResult = { data?: string; width?: number; height?: number; scale?: number; error?: string };

/** Larger results are rendered again instead of being kept in memory. */
const MAX_SNAPSHOT_CHARS = 4 * 1024 * 1024;
const PREWARM_DELAY_MS = 300;
/** While typing, PlantUML's error picture only replaces the diagram once it has lasted this long. */
const LIVE_ERROR_DELAY_MS = 400;

let previewSeq = 0;

function plantUmlOptions(uri: vscode.Uri): PlantUmlOptions {
  const cfg = config();
  return {
    mode: cfg.get('plantuml.render', 'auto'),
    server: cfg.get('plantuml.server', 'https://www.plantuml.com/plantuml'),
    jar: cfg.get('plantuml.jar', ''),
    java: cfg.get('plantuml.java', 'java'),
    dot: cfg.get('plantuml.dot', ''),
    baseDir: uri.scheme === 'file' ? path.dirname(uri.fsPath) : undefined,
  };
}

/** The user's own refresh delay, or `undefined` to adapt to the diagram. */
function fixedRefreshDelay(): number | undefined {
  return config().get<number | null>('preview.debounce', null) ?? undefined;
}

/** A webview panel showing the live rendering of one Mermaid / PlantUML document. */
class DiagramPreview {
  readonly lifecycle: StateMachine<PreviewPhase, PreviewEvent>;
  private readonly refresh = new RefreshPolicy();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingOffscreen = new Map<number, (res: OffscreenResult) => void>();
  private offscreenCounter = 0;
  private webviewReady = false;
  private updateTimer: NodeJS.Timeout | undefined;
  private lastBlockKey: string | undefined;
  /** Counts renders, so late results of an older one can be told apart. */
  private renderRev = 0;
  private shownRev = 0;
  /** Problem report of a live refresh, published once the webview really shows the error. */
  private heldDiagnostic: (() => void) | undefined;
  private showsSyntaxError = false;
  private syntaxErrorTimer: NodeJS.Timeout | undefined;
  private snapshot: { key: string; svg: string } | undefined;
  private selection: BlockSelectionState = { mode: 'cursor', line: undefined };
  private pageIndex = 0;
  private fullScreen = false;
  private layoutChange: Promise<void> = Promise.resolve();
  /** Number of editor groups when this one was maximised for the presentation; 0 if it was not. */
  private maximizedAmong = 0;
  uri: vscode.Uri;
  kind: DiagramKind;
  locked: boolean;
  status: RenderStatus = { state: 'pending', count: 0 };

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly panel: vscode.WebviewPanel,
    uri: vscode.Uri,
    kind: DiagramKind,
    locked: boolean,
    private readonly diagnostics: DiagramDiagnostics | undefined,
    onTransition: ((record: TransitionRecord<string, string>, machineId: string) => void) | undefined,
    private readonly onDispose: () => void,
    public renderer = new PlantUmlRenderer(`preview-${previewSeq + 1}:plantuml`, onTransition),
  ) {
    const id = `preview:${++previewSeq}:${path.basename(uri.path)}`;
    this.uri = uri;
    this.kind = kind;
    this.locked = locked;
    this.lifecycle = new StateMachine<PreviewPhase, PreviewEvent>({
      id,
      initial: 'initializing',
      transitions: PREVIEW_TRANSITIONS,
      settledStates: PREVIEW_SETTLED,
      onTransition,
    });

    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.iconPath = vscode.Uri.joinPath(media, 'preview', 'icon.svg');
    panel.webview.html = this.getHtml();
    this.updateTitle();

    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.onDidChangeViewState((e) => {
        if (!e.webviewPanel.visible) {
          clearTimeout(this.updateTimer);
          clearTimeout(this.syntaxErrorTimer);
          this.updateTimer = undefined;
          this.renderer.cancel();
          this.webviewReady = false;
          this.flushPendingOffscreen('Preview hidden');
          this.lifecycle.send('SUSPEND', 'tab hidden');
        } else if (this.lifecycle.state === 'suspended') {
          this.lifecycle.send('RESUME', 'tab revealed');
          if (this.webviewReady) {
            void this.update(true, false);
          }
        }
      }),
      panel.webview.onDidReceiveMessage((msg: PreviewToHostMessage) => this.onMessage(msg)),
    );
  }

  get canRenderOffscreen(): boolean {
    return this.kind === 'mermaid' && this.webviewReady && this.panel.visible && !this.isDisposed;
  }

  private flushPendingOffscreen(reason: string): void {
    for (const resolve of this.pendingOffscreen.values()) {
      resolve({ error: reason });
    }
    this.pendingOffscreen.clear();
  }

  private get isDisposed(): boolean {
    return this.lifecycle.state === 'disposed';
  }

  get selectionMode(): 'cursor' | 'manual' {
    return this.selection.mode;
  }

  get isSettled(): boolean {
    return this.lifecycle.isSettled && this.updateTimer === undefined && this.renderer.snapshot().isSettled;
  }

  private get document(): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === this.uri.toString());
  }

  private updateTitle() {
    const base = t('Preview {0}', path.basename(this.uri.path));
    this.panel.title = this.locked ? `[${base}]` : base;
  }

  toggleLock(): void {
    this.locked = !this.locked;
    this.updateTitle();
    this.pushConfig();
  }

  toggleSettingsDrawer(): void {
    this.post({ type: 'toggleSettings', settings: getSettingsSnapshot() });
  }

  pushSettingsState(): void {
    this.post({ type: 'settingsState', settings: getSettingsSnapshot() });
  }

  highlightCode(candidates: string[]): void {
    this.post({ type: 'highlightCode', candidates });
  }

  private buildLocalizedLabels(): Record<string, string> {
    return {
      pin: t('Pin'),
      zoomOut: t('Zoom out'),
      zoomLevel: t('Zoom level'),
      resetZoom: t('Reset zoom (100%)'),
      zoomIn: t('Zoom in'),
      fitTitle: t('Fit to window'),
      fitWidth: t('Fit width'),
      bgTitle: t('Preview background'),
      bgOptAuto: t('Follow theme'),
      bgOptLight: t('Light'),
      bgOptDark: t('Dark'),
      bgOptGrid: t('Checkerboard'),
      map: t('Map'),
      mapTitle: t('Toggle minimap (m)'),
      findTitle: t('Find text in diagram (Cmd/Ctrl+F or /)'),
      present: t('Present'),
      presentTitle: t('Presentation & Spotlight mode (p)'),
      exitPresent: t('Exit Presentation (Esc)'),
      laser: t('Laser'),
      lockTitle: t('Lock or unlock preview to current file'),
      exportMenu: t('Export'),
      exportMenuTitle: t('Export or copy diagram'),
      exportSvg: t('Export as SVG'),
      exportSvgTitle: t('Export as SVG'),
      exportPng: t('Export as PNG'),
      exportPngTitle: t('Export as PNG'),
      exportPdf: t('Export as PDF'),
      exportPdfTitle: t('Export as PDF'),
      exportHtml: t('Export as Interactive HTML'),
      exportHtmlTitle: t('Export standalone interactive HTML presentation'),
      copySvg: t('Copy SVG'),
      copySvgTitle: t('Copy SVG to clipboard'),
      copyPng: t('Copy PNG'),
      copyPngTitle: t('Copy PNG image to clipboard'),
      prevTitle: t('Previous diagram or page ([)'),
      nextTitle: t('Next diagram or page (])'),
      rendering: t('Rendering…'),
      settingsTitle: t('Settings'),
      findPlaceholder: t('Find in diagram…'),
      findPrev: t('Previous match'),
      findNext: t('Next match'),
      findClose: t('Close'),
      findNone: t('No results'),
      empty: t('Nothing to preview yet.'),
      walkthroughHint: t('{0} steps · ←/→'),
      more: t('More'),
      palette: t('Commands and nodes'),
      paletteTitle: t('Search commands and nodes (?)'),
      palettePlaceholder: t('Type a command or node name…'),
      paletteEmpty: t('No matching command or node'),
      groupView: t('View'),
      groupTools: t('Tools'),
      groupNodes: t('Nodes in this diagram'),
      aiTitle: t('Open AI Diagram Studio'),
      fixWithAi: t('Fix with AI'),
      traceBoth: t('All relations'),
      traceUp: t('Upstream'),
      traceDown: t('Downstream'),
      traceDeep: t('Full path'),
      traceDeepTitle: t('Follow the whole path instead of direct neighbours only'),
      traceSource: t('Go to source'),
      traceClear: t('Clear relation highlight (Esc)'),
      traceNone: t('No relations'),
      traceLinked: t('{0} connected'),
    };
  }

  /** Presentation fills the screen: this group alone, in Zen Mode, without its side margins. */
  private async setFullScreen(on: boolean): Promise<void> {
    if (this.fullScreen === on) {
      return;
    }
    this.fullScreen = on;
    // One change at a time: leaving while entering is still under way would mix up the toggles.
    this.layoutChange = this.layoutChange.then(() => this.applyFullScreen(on)).catch(() => undefined);
    return this.layoutChange;
  }

  private async applyFullScreen(on: boolean): Promise<void> {
    // Editor commands act on the active group; none of them is essential, so failures are ignored.
    const run = async (command: string) => vscode.commands.executeCommand(`workbench.action.${command}`).then(undefined, () => undefined);
    if (on) {
      this.panel.reveal();
      const groups = vscode.window.tabGroups.all.length;
      this.maximizedAmong = groups > 1 ? groups : 0;
      if (this.maximizedAmong) {
        await run('toggleMaximizeEditorGroup');
      }
      await run('exitZenMode');
      await run('toggleZenMode');
      if (vscode.workspace.getConfiguration('zenMode').get('centerLayout', true)) {
        await run('toggleCenteredLayout');
      }
      return;
    }
    await run('exitZenMode');
    if (this.maximizedAmong === vscode.window.tabGroups.all.length) {
      await run('toggleMaximizeEditorGroup');
    }
  }

  pushConfig(): void {
    this.updateTitle();
    const cfg = config();
    this.post({
      type: 'config',
      pngScale: cfg.get<number>('preview.pngScale', 2),
      pngTransparent: cfg.get<boolean>('preview.pngTransparent', false),
      locked: this.locked,
      uri: this.uri.toString(),
      labels: this.buildLocalizedLabels(),
      settings: getSettingsSnapshot(),
    });
  }

  /** Takes over a renderer whose Java process is already running. */
  adoptRenderer(renderer: PlantUmlRenderer): void {
    this.renderer.dispose();
    this.renderer = renderer;
  }

  retarget(newUri: vscode.Uri, newKind: DiagramKind, cursorLine?: number): void {
    const prevUri = this.uri;
    clearTimeout(this.updateTimer);
    this.updateTimer = undefined;
    this.renderer.cancel();
    if (prevUri.toString() !== newUri.toString()) {
      this.diagnostics?.releasePreviewAuthority(prevUri);
    }
    this.uri = newUri;
    this.lastBlockKey = undefined;
    this.heldDiagnostic = undefined;
    clearTimeout(this.syntaxErrorTimer);
    this.showsSyntaxError = false;
    this.snapshot = undefined;
    this.shownRev = ++this.renderRev;
    this.refresh.reset();
    this.selection = { mode: 'cursor', line: cursorLine };
    this.pageIndex = 0;
    this.status = { state: 'pending', count: 0 };
    this.lifecycle.send('RETARGET', path.basename(newUri.path));
    this.updateTitle();

    if (newKind !== this.kind) {
      this.kind = newKind;
      this.webviewReady = false;
      this.flushPendingOffscreen('Preview retargeted');
      this.panel.webview.html = this.getHtml();
    } else {
      this.pushConfig();
      void this.update(true, false);
    }
  }

  setCursorLine(line: number) {
    if (this.kind !== 'plantuml') {
      return;
    }
    if (this.selection.mode === 'manual' && this.selection.expectedEditorLine === line) {
      this.selection = { mode: 'manual', blockIndex: this.selection.blockIndex };
      return;
    }
    if (this.selection.mode === 'cursor' && this.selection.line === line) {
      return;
    }
    this.selection = { mode: 'cursor', line };
    this.scheduleUpdate(50);
  }

  scheduleUpdate(delay?: number) {
    if (this.isDisposed) {
      return;
    }
    if (!this.panel.visible) {
      this.lastBlockKey = undefined;
      this.lifecycle.send('SUSPEND', 'edit while hidden');
      return;
    }
    const fixedDelay = delay ?? fixedRefreshDelay();
    const next = this.refresh.next(fixedDelay);
    this.lifecycle.send('SCHEDULE_UPDATE');
    if (this.updateTimer && !next.restart) {
      return;
    }
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      void this.update(false, false, !next.restart);
    }, next.delay);
  }

  requestSilentExport(format: 'svg' | 'png' | 'pdf'): void {
    this.post({ type: 'silentExport', format });
  }

  requestOffscreenMermaid(source: string, format: 'svg' | 'png'): Promise<OffscreenResult> {
    const requestId = ++this.offscreenCounter;
    return new Promise<OffscreenResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingOffscreen.delete(requestId)) {
          resolve({ error: t('Timed out rendering Mermaid diagram.') });
        }
      }, 20000);
      this.pendingOffscreen.set(requestId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.post({
        type: 'renderOffscreen',
        requestId,
        source,
        style: mermaidStyle(),
        format,
      });
    });
  }

  private currentCursorLine(): number | undefined {
    return this.selection.mode === 'cursor' ? this.selection.line : undefined;
  }

  /** Settings or the color theme changed. Mermaid's cache key already covers everything it uses. */
  refreshAppearance(bypassCache: boolean): void {
    void this.update(this.kind !== 'mermaid', bypassCache);
  }

  /** @param live more edits are expected, so errors are held back for a moment */
  async update(force = false, bypassCache = false, live = false) {
    if (this.isDisposed || !this.panel.visible) {
      return;
    }
    let document = this.document;
    if (!document) {
      try {
        document = await vscode.workspace.openTextDocument(this.uri);
      } catch (err) {
        this.lifecycle.send('RENDER_ERROR');
        this.post({ type: 'error', message: (err as Error).message });
        return;
      }
    }
    const text = document.getText();
    this.post({ type: 'walkthrough', steps: extractWalkthroughSteps(text) });
    const rev = this.renderRev + 1;
    if (this.kind === 'mermaid') {
      const style = mermaidStyle();
      const key = `${style.theme}\0${style.look}\0${style.lines}\0${text}`;
      if (!force && key === this.lastBlockKey) {
        if (this.lifecycle.state === 'debouncing') {
          this.lifecycle.send('RENDER_OK', 'unchanged');
        }
        return;
      }
      this.lastBlockKey = key;
      this.renderRev = rev;
      this.lifecycle.send('START_RENDER');
      this.refresh.renderStarted();
      const svg = force && this.snapshot?.key === key ? this.snapshot.svg : undefined;
      this.post({ type: 'mermaid', source: text, style, rev, live, svg });
      return;
    }

    if (this.kind === 'dot' || this.kind === 'wavedrom' || this.kind === 'd2') {
      if (!text.trim()) {
        this.lastBlockKey = undefined;
        this.renderRev = this.shownRev = rev;
        this.diagnostics?.clear(this.uri);
        this.lifecycle.send('RENDER_EMPTY');
        this.post({ type: 'empty' });
        return;
      }
      if (!force && text === this.lastBlockKey) {
        if (this.lifecycle.state === 'debouncing') {
          this.lifecycle.send('RENDER_OK', 'unchanged');
        }
        return;
      }
      this.lastBlockKey = text;
      this.renderRev = rev;
      this.lifecycle.send('START_RENDER');
      this.post({ type: 'loading' });
      this.refresh.renderStarted();
      const startedAt = performance.now();
      try {
        let dark = isDarkTheme();
        let svg: string;
        /** Exports of these kinds are meant for documents, which are light. */
        let exportSvg: string | undefined;
        if (this.kind === 'dot') {
          const dot = config().get('plantuml.dot', '');
          const light = dark ? renderDotSvg(text, dot, vscode.workspace.isTrusted) : undefined;
          light?.catch(() => undefined);
          ({ svg, dark } = await renderDotSvg(text, dot, vscode.workspace.isTrusted, { dark }));
          exportSvg = dark ? (await light)?.svg : undefined;
        } else if (this.kind === 'd2') {
          svg = await renderD2Svg(text, config().get('d2.path', ''), vscode.workspace.isTrusted, { dark });
        } else {
          svg = renderWaveDromToSvg(text, { dark });
          exportSvg = dark ? renderWaveDromToSvg(text) : undefined;
        }
        this.refresh.renderFinished(performance.now() - startedAt);
        if (!this.claimResult(rev)) {
          return;
        }
        this.diagnostics?.clear(this.uri);
        this.post({ type: 'svg', svg, info: '', canNav: false, dark, exportSvg });
      } catch (err) {
        if (!this.claimResult(rev)) {
          return;
        }
        this.lastBlockKey = undefined;
        const msg = (err as Error).message;
        const lineMatch = /line\s+(\d+)/i.exec(msg);
        const line = lineMatch ? Math.max(0, parseInt(lineMatch[1], 10) - 1) : 0;
        this.reportError(msg, live, () => this.diagnostics?.setError(document, line, msg));
      }
      return;
    }

    const blocks = splitDiagrams(text);
    const block =
      this.selection.mode === 'manual' && blocks[this.selection.blockIndex]
        ? blocks[this.selection.blockIndex]
        : pickBlock(blocks, this.currentCursorLine());
    if (!block) {
      this.lastBlockKey = undefined;
      this.renderRev = this.shownRev = rev;
      this.diagnostics?.clear(this.uri);
      this.lifecycle.send('RENDER_EMPTY');
      this.post({ type: 'empty' });
      return;
    }
    const blockIdx = blocks.indexOf(block);
    const totalPages = countPages(block.source);
    if (this.pageIndex >= totalPages) {
      this.pageIndex = 0;
    }
    const blockKey = `${blockIdx}:${this.pageIndex}:${block.source}`;
    if (!force && blockKey === this.lastBlockKey) {
      if (this.lifecycle.state === 'debouncing') {
        this.lifecycle.send('RENDER_OK', 'unchanged block');
      }
      return;
    }
    this.lastBlockKey = blockKey;
    this.renderRev = rev;

    const options = plantUmlOptions(document.uri);
    this.lifecycle.send('START_RENDER');
    this.post({ type: 'loading' });
    this.refresh.renderStarted();
    const startedAt = performance.now();
    try {
      const svg = await this.renderer.render(block.source, { ...options, page: this.pageIndex, noCache: bypassCache });
      if (PlantUmlRenderer.isLocal(options)) {
        this.refresh.renderFinished(performance.now() - startedAt);
      } else {
        // Never send a request per keystroke to a server.
        this.refresh.reset();
      }
      if (!this.claimResult(rev)) {
        return;
      }

      const syntaxErr = extractPlantUmlError(svg);
      const blockLabel = blocks.length > 1 ? `${blockIdx + 1} / ${blocks.length}` : '';
      const pageLabel = totalPages > 1 ? t('Page {0}/{1}', this.pageIndex + 1, totalPages) : '';
      const info = [blockLabel, pageLabel].filter(Boolean).join(' · ');
      const show = () => {
        this.showsSyntaxError = syntaxErr !== undefined;
        if (syntaxErr) {
          this.diagnostics?.setError(document, block.startLine + syntaxErr.line - 1, syntaxErr.message);
        } else {
          this.diagnostics?.clear(this.uri);
        }
        this.post({ type: 'svg', svg, info, canNav: blocks.length > 1 || totalPages > 1 });
      };
      if (live && syntaxErr && !this.showsSyntaxError) {
        this.syntaxErrorTimer = setTimeout(show, LIVE_ERROR_DELAY_MS);
      } else {
        show();
      }
    } catch (err) {
      if (err instanceof CancelledError) {
        if (rev === this.renderRev) {
          this.lifecycle.send('RENDER_CANCELLED');
        }
        return;
      }
      if (!this.claimResult(rev)) {
        return;
      }
      this.lastBlockKey = undefined;
      this.reportError((err as Error).message, live);
    }
  }

  /** `false` when a newer render has already been shown. */
  private claimResult(rev: number): boolean {
    if (rev < this.shownRev) {
      return false;
    }
    this.shownRev = rev;
    this.heldDiagnostic = undefined;
    clearTimeout(this.syntaxErrorTimer);
    return true;
  }

  private reportError(message: string, live: boolean, publish?: () => void): void {
    if (live) {
      this.heldDiagnostic = publish;
    } else {
      publish?.();
      this.lifecycle.send('RENDER_ERROR');
    }
    this.post({ type: 'error', message, live });
  }

  private async navigate(delta: number) {
    const doc = this.document ?? (await vscode.workspace.openTextDocument(this.uri).then((d) => d, () => undefined));
    if (!doc || this.kind !== 'plantuml') {
      return;
    }
    const blocks = splitDiagrams(doc.getText());
    if (blocks.length === 0) {
      return;
    }
    const currentBlock =
      (this.selection.mode === 'manual' && blocks[this.selection.blockIndex]) ||
      pickBlock(blocks, this.currentCursorLine()) ||
      blocks[0];
    let blockIdx = Math.max(0, blocks.indexOf(currentBlock));
    const pages = countPages(currentBlock.source);

    if (pages > 1 && this.pageIndex + delta >= 0 && this.pageIndex + delta < pages) {
      this.pageIndex += delta;
    } else if (blocks.length > 1) {
      blockIdx = (blockIdx + delta + blocks.length) % blocks.length;
      const nextBlock = blocks[blockIdx];
      this.pageIndex = delta < 0 ? Math.max(0, countPages(nextBlock.source) - 1) : 0;

      const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === this.uri.toString());
      this.selection = {
        mode: 'manual',
        blockIndex: blockIdx,
        expectedEditorLine: editor ? nextBlock.startLine : undefined,
      };
      if (editor) {
        const pos = new vscode.Position(nextBlock.startLine, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } else if (pages > 1) {
      this.pageIndex = (this.pageIndex + delta + pages) % pages;
    }
    await this.update(true, false);
  }

  private async jumpToSource(label?: string) {
    const existingEditor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === this.uri.toString());
    const editor = await vscode.window.showTextDocument(this.uri, {
      viewColumn: existingEditor?.viewColumn ?? vscode.ViewColumn.One,
    });
    const doc = editor.document;
    let startLine = 0;
    let endLine = Math.max(0, doc.lineCount - 1);
    if (this.kind === 'plantuml') {
      const blocks = splitDiagrams(doc.getText());
      const activeBlock =
        (this.selection.mode === 'manual' && blocks[this.selection.blockIndex]) ||
        pickBlock(blocks, this.currentCursorLine());
      if (activeBlock) {
        startLine = activeBlock.startLine;
        endLine = Math.min(endLine, activeBlock.endLine);
      }
    }

    let targetLine = this.currentCursorLine() ?? startLine;
    const needle = (label ?? '').trim();
    if (needle.length >= 2) {
      for (let i = startLine; i <= endLine; i++) {
        if (doc.lineAt(i).text.includes(needle)) {
          targetLine = i;
          break;
        }
      }
    }
    targetLine = Math.max(0, Math.min(targetLine, Math.max(0, doc.lineCount - 1)));
    const col = doc.lineAt(targetLine).firstNonWhitespaceCharacterIndex;
    const pos = new vscode.Position(targetLine, col);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private post(message: HostToPreviewMessage) {
    if (!this.isDisposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  private async onMessage(msg: PreviewToHostMessage) {
    switch (msg.type) {
      case 'offscreenRendered': {
        const resolve = this.pendingOffscreen.get(msg.requestId);
        this.pendingOffscreen.delete(msg.requestId);
        resolve?.(msg);
        break;
      }
      case 'status': {
        this.status = {
          state: msg.state ?? 'pending',
          width: msg.width,
          height: msg.height,
          error: msg.message,
          count: this.status.count + 1,
        };
        if (this.kind === 'mermaid') {
          if (msg.renderMs !== undefined) {
            this.refresh.renderFinished(msg.renderMs);
          }
          if (msg.state === 'error') {
            this.lastBlockKey = undefined;
          }
        }
        if (msg.state === 'error') {
          this.heldDiagnostic?.();
          this.heldDiagnostic = undefined;
        }
        if (msg.state === 'rendered') {
          this.lifecycle.send('RENDER_OK');
        } else if (msg.state === 'empty') {
          this.lifecycle.send('RENDER_EMPTY');
        } else if (msg.state === 'error') {
          this.lifecycle.send('RENDER_ERROR');
        }
        if (this.kind === 'mermaid') {
          if (msg.state === 'rendered' || msg.state === 'empty') {
            this.diagnostics?.clear(this.uri);
          } else if (msg.state === 'error' && msg.message && this.document) {
            const errLine = extractMermaidErrorLine(msg.message, msg.line) ?? 1;
            this.diagnostics?.setError(this.document, errLine - 1, msg.message);
          }
        }
        break;
      }
      case 'snapshot':
        if (msg.rev === this.renderRev && this.lastBlockKey !== undefined && msg.svg.length <= MAX_SNAPSHOT_CHARS) {
          this.snapshot = { key: this.lastBlockKey, svg: msg.svg };
        }
        break;
      case 'ready':
        this.webviewReady = true;
        if (this.fullScreen) {
          // The page was reloaded after being hidden.
          this.post({ type: 'presentation', on: true });
        }
        await this.update(true, false);
        break;
      case 'toggleLock':
        this.toggleLock();
        break;
      case 'navigate':
        await this.navigate(msg.delta === -1 ? -1 : 1);
        break;
      case 'export':
        if (!msg.data) {
          return;
        }
        if (msg.format === 'svg') {
          await saveBytes(withExtension(this.uri, '.svg'), Buffer.from(msg.data, 'utf8'), { SVG: ['svg'] });
        } else if (msg.format === 'png') {
          await saveBytes(withExtension(this.uri, '.png'), decodeDataUri(msg.data), { PNG: ['png'] });
          warnReducedScale(msg.scale);
        } else if (msg.format === 'pdf') {
          const pngBytes = decodeDataUri(msg.data);
          const pdfBytes = buildPdfDocument([{ bytes: pngBytes, format: 'png', scale: msg.scale ?? 1 }]);
          await saveBytes(withExtension(this.uri, '.pdf'), pdfBytes, { PDF: ['pdf'] });
          warnReducedScale(msg.scale);
        } else if (msg.format === 'html') {
          const steps = this.document ? extractWalkthroughSteps(this.document.getText()) : [];
          const html = buildInteractiveHtmlBundle({
            title: path.basename(this.uri.path),
            pages: [{ name: path.basename(this.uri.path), svg: msg.data, steps }],
            lang: getLanguage(),
            defaultTheme: isDarkTheme() ? 'dark' : 'light',
          });
          await saveBytes(withExtension(this.uri, '.html'), Buffer.from(html, 'utf8'), { HTML: ['html'] });
        }
        break;
      case 'autoExportData': {
        if (!msg.data || !vscode.workspace.isTrusted) {
          return;
        }
        const ext = msg.format === 'svg' ? '.svg' : msg.format === 'pdf' ? '.pdf' : '.png';
        const target = resolveAutoExportUri(this.uri, ext);
        let bytes: Uint8Array;
        if (msg.format === 'svg') {
          bytes = Buffer.from(msg.data, 'utf8');
        } else if (msg.format === 'pdf') {
          const pngBytes = decodeDataUri(msg.data);
          bytes = buildPdfDocument([{ bytes: pngBytes, format: 'png', scale: msg.scale ?? 1 }]);
        } else {
          bytes = decodeDataUri(msg.data);
        }
        await vscode.workspace.fs.writeFile(target, bytes);
        void vscode.window.setStatusBarMessage(t('Exported to {0}', vscode.workspace.asRelativePath(target)), 2500);
        break;
      }
      case 'copy':
        if (msg.data) {
          await vscode.env.clipboard.writeText(msg.data);
          void vscode.window.setStatusBarMessage(t('SVG copied to clipboard'), 2000);
        }
        break;
      case 'copiedPng':
        void vscode.window.setStatusBarMessage(t('PNG copied to clipboard'), 2000);
        break;
      case 'error':
        void vscode.window.showErrorMessage(msg.message ?? 'Unknown error');
        break;
      case 'presentation':
        await this.setFullScreen(msg.on === true);
        break;
      case 'openSource':
        await this.jumpToSource(msg.label);
        break;
      case 'codeLink': {
        const jumped = msg.target ? await navigateToCodeTarget(msg.target, this.uri) : false;
        if (!jumped) {
          await this.jumpToSource(msg.fallbackLabel ?? msg.target);
        }
        break;
      }
      case 'requestSettings':
        this.post({ type: 'settingsState', settings: getSettingsSnapshot() });
        break;
      case 'updateSetting':
        if (typeof msg.key === 'string') {
          await applySettingUpdate(msg.key, msg.value);
        }
        break;
      case 'drawerAction':
        await handleSettingsDrawerAction(msg.action);
        this.post({ type: 'settingsState', settings: getSettingsSnapshot() });
        break;
      case 'openExtensionSettings':
        await openExtensionSettingsInVscode();
        break;
      case 'openAiStudio':
        await vscode.commands.executeCommand('drawNext.ai.openStudio', { targetUri: this.uri });
        break;
      case 'aiFixSyntax':
        await vscode.commands.executeCommand('drawNext.ai.fixSyntax', this.uri, msg.errorHint);
        break;
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const nonce = getNonce();
    const cfg = config();
    const media = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', ...p));
    const imgSrc = vscode.workspace.isTrusted
      ? `${webview.cspSource} https: data: blob:`
      : `${webview.cspSource} data: blob:`;
    const csp = [
      `default-src 'none'`,
      `img-src ${imgSrc}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const tr = (s: string) => escapeAttr(t(s));
    const mermaidScript = this.kind === 'mermaid' ? `<script nonce="${nonce}" src="${media('shared', 'mermaidLoader.js')}"></script>` : '';
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${media('shared', 'tokens.css')}" rel="stylesheet">
  <link href="${media('preview', 'main.css')}" rel="stylesheet">
  <link href="${media('shared', 'settingsDrawer.css')}" rel="stylesheet">
</head>
<body
  data-kind="${this.kind}"
  data-uri="${escapeAttr(this.uri.toString())}"
  data-locked="${this.locked}"
  data-png-scale="${cfg.get<number>('preview.pngScale', 2)}"
  data-png-transparent="${cfg.get<boolean>('preview.pngTransparent', false)}"
  data-i18n="${escapeAttr(JSON.stringify(this.buildLocalizedLabels()))}"
  data-err-invalid-svg="${tr('Invalid SVG received from renderer.')}"
  data-err-mermaid-load="${tr('Mermaid library failed to load.')}"
  data-err-png-raster="${tr('PNG export failed: the SVG could not be rasterized. Try exporting as SVG.')}"
>
  <div id="stage">
    <div id="canvas"></div>
    <div id="presentHud" class="dg-float" hidden>
      <button id="laserToggleBtn" class="dg-btn dg-btn--ghost dg-btn--sm" type="button">${icon('laser')}<span class="btn-label">${tr('Laser')}</span></button>
      <span class="dg-sep"></span>
      <button id="exitPresentBtn" class="dg-btn dg-btn--ghost dg-btn--sm" type="button">${icon('close')}<span class="btn-label">${tr('Exit Presentation (Esc)')}</span></button>
    </div>
    <div id="walkthroughHud" class="dg-float" hidden>
      <button id="stepPrevBtn" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Previous step (←)')}" aria-label="${tr('Previous step (←)')}">${icon('chevronLeft')}</button>
      <span id="stepCaption" aria-live="polite"></span>
      <button id="stepNextBtn" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Next step (→)')}" aria-label="${tr('Next step (→)')}">${icon('chevronRight')}</button>
      <span class="dg-sep"></span>
      <button id="stepPlayBtn" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Auto-play walkthrough')}" aria-label="${tr('Auto-play walkthrough')}" aria-pressed="false"><span class="icon-play">${icon('play')}</span><span class="icon-pause">${icon('stop')}</span></button>
      <button id="stepCloseBtn" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Reset spotlight (Esc)')}" aria-label="${tr('Reset spotlight (Esc)')}">${icon('close')}</button>
    </div>
    <div id="traceHud" class="dg-float" role="group" aria-labelledby="traceName" hidden>
      <div class="trace-head">
        <span id="traceName"></span>
        <span id="traceStats" aria-live="polite"></span>
        <button id="traceSource" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Go to source')}" aria-label="${tr('Go to source')}">${icon('code')}</button>
        <button id="traceClear" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Clear relation highlight (Esc)')}" aria-label="${tr('Clear relation highlight (Esc)')}">${icon('close')}</button>
      </div>
      <div id="traceControls" class="trace-controls">
        <div id="traceDirection" class="dg-segmented" role="radiogroup" aria-labelledby="traceName">
          <button type="button" role="radio" aria-checked="true" data-direction="both">${tr('All relations')}</button>
          <button type="button" role="radio" aria-checked="false" data-direction="up">${tr('Upstream')}</button>
          <button type="button" role="radio" aria-checked="false" data-direction="down">${tr('Downstream')}</button>
        </div>
        <button id="traceDeep" class="dg-btn dg-btn--ghost dg-btn--sm" type="button" aria-pressed="false" title="${tr('Follow the whole path instead of direct neighbours only')}">${icon('diagram')}<span class="btn-label">${tr('Full path')}</span></button>
      </div>
    </div>
    <div id="laserDot" hidden></div>
    <div id="findBar" class="dg-float" role="search" hidden>
      <span class="find-icon">${icon('search', 14)}</span>
      <input id="findInput" type="text" placeholder="${tr('Find in diagram…')}" aria-label="${tr('Find in diagram…')}">
      <span id="findCount" aria-live="polite">0/0</span>
      <span class="dg-sep"></span>
      <button id="findPrev" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Previous match')}" aria-label="${tr('Previous match')}">${icon('chevronUp')}</button>
      <button id="findNext" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Next match')}" aria-label="${tr('Next match')}">${icon('chevronDown')}</button>
      <button id="findClose" class="dg-btn dg-btn--ghost dg-btn--icon dg-btn--sm" type="button" title="${tr('Close')}" aria-label="${tr('Close')}">${icon('close')}</button>
    </div>
    <div id="minimap" hidden>
      <div id="minimapSvg"></div>
      <div id="minimapViewport"></div>
    </div>
  </div>
  <div id="toolbar" class="dg-float" role="toolbar" aria-label="${tr('Preview')}">
    <span id="spinner" role="status" title="${tr('Rendering…')}" hidden><span class="dg-spinner"></span><span class="btn-label sr-only">${tr('Rendering…')}</span></span>
    <div id="navCluster" class="nav-cluster">
      <button id="prevItem" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" title="${tr('Previous diagram or page ([)')}" aria-label="${tr('Previous diagram or page ([)')}" hidden>${icon('chevronLeft')}</button>
      <span id="info"></span>
      <button id="nextItem" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" title="${tr('Next diagram or page (])')}" aria-label="${tr('Next diagram or page (])')}" hidden>${icon('chevronRight')}</button>
      <span class="dg-sep"></span>
    </div>
    <button id="zoomOut" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" title="${tr('Zoom out')}" aria-label="${tr('Zoom out')}">${icon('zoomOut')}</button>
    <button id="zoomLabel" class="dg-btn dg-btn--ghost" type="button" aria-controls="zoomDropdown" title="${tr('Zoom level')}">100%</button>
    <button id="zoomIn" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" title="${tr('Zoom in')}" aria-label="${tr('Zoom in')}">${icon('zoomIn')}</button>
    <span class="dg-sep"></span>
    <button id="findToggle" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" title="${tr('Find text in diagram (Cmd/Ctrl+F or /)')}" aria-label="${tr('Find text in diagram (Cmd/Ctrl+F or /)')}">${icon('search')}</button>
    <button id="exportMenuBtn" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" aria-controls="exportDropdown" title="${tr('Export or copy diagram')}" aria-label="${tr('Export or copy diagram')}">${icon('download')}</button>
    <button id="moreBtn" class="dg-btn dg-btn--ghost dg-btn--icon" type="button" aria-controls="moreDropdown" title="${tr('More')}" aria-label="${tr('More')}">${icon('more')}</button>
  </div>
  <div id="zoomDropdown" class="dg-menu dg-menu--compact" role="menu" aria-labelledby="zoomLabel" hidden>
    <button id="zoomFit" class="dg-menu-item" type="button" role="menuitem">${icon('fit')}<span class="btn-label">${tr('Fit to window')}</span><kbd class="dg-kbd">F</kbd></button>
    <button id="zoomFitWidth" class="dg-menu-item" type="button" role="menuitem">${icon('fitWidth')}<span class="btn-label">${tr('Fit width')}</span><kbd class="dg-kbd">W</kbd></button>
    <div class="menu-divider" role="separator"></div>
    ${[50, 75, 100, 150, 200]
      .map((z) => `<button class="dg-menu-item" type="button" role="menuitem" data-zoom="${z}"><span class="btn-label">${z}%</span>${z === 100 ? '<kbd class="dg-kbd">0</kbd>' : ''}</button>`)
      .join('\n    ')}
  </div>
  <div id="exportDropdown" class="dg-menu" role="menu" aria-labelledby="exportMenuBtn" hidden>
    <button id="exportSvg" class="dg-menu-item" type="button" role="menuitem" title="${tr('Export as SVG')}">${icon('vector')}<span class="btn-label">${tr('Export as SVG')}</span></button>
    <button id="exportPng" class="dg-menu-item" type="button" role="menuitem" title="${tr('Export as PNG')}">${icon('photo')}<span class="btn-label">${tr('Export as PNG')}</span></button>
    <button id="exportPdf" class="dg-menu-item" type="button" role="menuitem" title="${tr('Export as PDF')}">${icon('pdf')}<span class="btn-label">${tr('Export as PDF')}</span></button>
    <button id="exportHtml" class="dg-menu-item" type="button" role="menuitem" title="${tr('Export standalone interactive HTML presentation')}">${icon('fileCode')}<span class="btn-label">${tr('Export as Interactive HTML')}</span></button>
    <div class="menu-divider" role="separator"></div>
    <button id="copySvg" class="dg-menu-item" type="button" role="menuitem" title="${tr('Copy SVG to clipboard')}">${icon('copy')}<span class="btn-label">${tr('Copy SVG')}</span></button>
    <button id="copyPng" class="dg-menu-item" type="button" role="menuitem" title="${tr('Copy PNG image to clipboard')}">${icon('copy')}<span class="btn-label">${tr('Copy PNG')}</span></button>
  </div>
  <div id="moreDropdown" class="dg-menu" role="menu" aria-labelledby="moreBtn" hidden>
    <button id="presentToggle" class="dg-menu-item" type="button" role="menuitem" title="${tr('Presentation & Spotlight mode (p)')}">${icon('presentation')}<span class="btn-label">${tr('Present')}</span><kbd class="dg-kbd">P</kbd></button>
    <button id="mapToggle" class="dg-menu-item" type="button" role="menuitemcheckbox" aria-checked="false" title="${tr('Toggle minimap (m)')}">${icon('map')}<span class="btn-label">${tr('Map')}</span>${icon('check', 14).replace('class="dg-icon"', 'class="dg-icon dg-check"')}<kbd class="dg-kbd">M</kbd></button>
    <button id="lockToggle" class="dg-menu-item" type="button" role="menuitemcheckbox" aria-checked="false" title="${tr('Lock or unlock preview to current file')}">${icon('pin')}<span class="btn-label">${tr('Pin')}</span>${icon('check', 14).replace('class="dg-icon"', 'class="dg-icon dg-check"')}</button>
    <div class="menu-divider" role="separator"></div>
    <div id="bgOptions" class="bg-options" role="group" aria-label="${tr('Preview background')}">
      ${icon('background')}<span id="bgLabel" class="btn-label">${tr('Preview background')}</span>
      ${(
        [
          ['auto', 'Follow theme'],
          ['light', 'Light'],
          ['dark', 'Dark'],
          ['grid', 'Checkerboard'],
        ] as const
      )
        .map(([mode, label]) => `<button type="button" role="menuitemradio" aria-checked="${mode === 'auto'}" data-bg-mode="${mode}" title="${tr(label)}" aria-label="${tr(label)}"><span class="bg-swatch"></span></button>`)
        .join('')}
    </div>
    <div class="menu-divider" role="separator"></div>
    <button id="aiStudioBtn" class="dg-menu-item" type="button" role="menuitem" title="${tr('Open AI Diagram Studio')}">${icon('sparkles')}<span class="btn-label">${tr('Open AI Diagram Studio')}</span></button>
    <button id="paletteBtn" class="dg-menu-item" type="button" role="menuitem" aria-haspopup="dialog" title="${tr('Search commands and nodes (?)')}">${icon('command')}<span class="btn-label">${tr('Commands and nodes')}</span><kbd class="dg-kbd">?</kbd></button>
    <button id="settingsToggle" class="dg-menu-item" type="button" role="menuitem">${icon('settings')}<span class="btn-label">${tr('Settings')}</span></button>
  </div>
  <pre id="error" role="alert" hidden></pre>
  <button id="aiFixBtn" class="dg-btn dg-btn--primary dg-btn--sm" type="button" hidden>${icon('sparkles')}<span class="btn-label">${tr('Fix with AI')}</span></button>
  <div id="empty" hidden><span class="empty-icon">${icon('diagram', 28)}</span><span class="btn-label">${tr('Nothing to preview yet.')}</span></div>
  ${mermaidScript}
  <script nonce="${nonce}" src="${media('shared', 'settingsDrawer.js')}"></script>
  <script nonce="${nonce}" src="${media('shared', 'ui.js')}"></script>
  <script nonce="${nonce}" src="${media('shared', 'raster.js')}"></script>
  <script nonce="${nonce}" src="${media('preview', 'graph.js')}"></script>
  <script nonce="${nonce}" src="${media('preview', 'main.js')}"></script>
</body>
</html>`;
  }

  dispose() {
    if (this.isDisposed) {
      return;
    }
    clearTimeout(this.updateTimer);
    clearTimeout(this.syntaxErrorTimer);
    this.updateTimer = undefined;
    this.webviewReady = false;
    this.diagnostics?.releasePreviewAuthority(this.uri);
    this.flushPendingOffscreen('Preview disposed');
    this.lifecycle.send('DISPOSE');
    this.renderer.dispose();
    void this.setFullScreen(false);
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
    this.onDispose();
  }
}

/** Browsers cannot encode images beyond a certain size, so huge diagrams get a smaller scale. */
function warnReducedScale(used: number | undefined): void {
  const wanted = Math.max(1, config().get<number>('preview.pngScale', 2));
  if (used !== undefined && used < wanted * 0.99) {
    void vscode.window.showWarningMessage(
      t('The diagram is too large for {0}× and was exported at {1}×. Use SVG for full detail.', wanted, Math.round(used * 100) / 100),
    );
  }
}

function rasterErrorText(): string {
  return t('PNG export failed: the SVG could not be rasterized. Try exporting as SVG.');
}

function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export type OffscreenWorkerPhase = 'cold' | 'booting' | 'busy' | 'warm_idle' | 'disposed';
export type OffscreenWorkerEvent =
  | 'SPAWN_WORKER'
  | 'WORKER_READY'
  | 'START_JOB'
  | 'JOBS_DRAINED'
  | 'IDLE_EXPIRED'
  | 'WORKER_CLOSED'
  | 'DISPOSE';

const OFFSCREEN_WORKER_TRANSITIONS: TransitionTable<OffscreenWorkerPhase, OffscreenWorkerEvent> = {
  cold: {
    SPAWN_WORKER: 'booting',
    DISPOSE: 'disposed',
  },
  booting: {
    WORKER_READY: 'warm_idle',
    START_JOB: 'busy',
    WORKER_CLOSED: 'cold',
    DISPOSE: 'disposed',
  },
  busy: {
    WORKER_READY: 'busy',
    START_JOB: 'busy',
    JOBS_DRAINED: 'warm_idle',
    WORKER_CLOSED: 'cold',
    DISPOSE: 'disposed',
  },
  warm_idle: {
    START_JOB: 'busy',
    IDLE_EXPIRED: 'cold',
    WORKER_CLOSED: 'cold',
    DISPOSE: 'disposed',
  },
  disposed: {},
};

const OFFSCREEN_WORKER_SETTLED: readonly OffscreenWorkerPhase[] = ['cold', 'warm_idle', 'disposed'];

export class PreviewManager implements vscode.WebviewPanelSerializer {
  static readonly viewType = 'drawNext.preview';
  private readonly previews = new Map<string, DiagramPreview>();
  private readonly sharedExporter: PlantUmlRenderer;
  /** Started when a PlantUML file is opened, handed to the first preview that needs it. */
  private warmRenderer: PlantUmlRenderer | undefined;
  private prewarmTimer: NodeJS.Timeout | undefined;
  private readonly workerLifecycle: StateMachine<OffscreenWorkerPhase, OffscreenWorkerEvent>;
  private workerPanel: vscode.WebviewPanel | undefined;
  private workerReady: Promise<void> | undefined;
  private workerIdleTimer: NodeJS.Timeout | undefined;
  private workerPending = new Map<number, (res: OffscreenResult) => void>();
  private workerReqSeq = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly diagnostics?: DiagramDiagnostics,
    private readonly onTransition?: (record: TransitionRecord<string, string>, machineId: string) => void,
  ) {
    this.sharedExporter = new PlantUmlRenderer('plantuml-shared-exporter', onTransition);
    this.workerLifecycle = new StateMachine<OffscreenWorkerPhase, OffscreenWorkerEvent>({
      id: 'mermaid-offscreen-worker',
      initial: 'cold',
      transitions: OFFSCREEN_WORKER_TRANSITIONS,
      settledStates: OFFSCREEN_WORKER_SETTLED,
      onTransition,
    });
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(PreviewManager.viewType, this),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length > 0) {
          this.previews.get(e.document.uri.toString())?.scheduleUpdate();
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        this.previews.get(e.textEditor.document.uri.toString())?.setCursorLine(e.selections[0].active.line);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.schedulePrewarm(editor);
        if (!editor || !config().get<boolean>('preview.followActiveEditor', true)) {
          return;
        }
        const kind = diagramKind(editor.document);
        if (!kind) {
          return;
        }
        const key = editor.document.uri.toString();
        if (this.previews.has(key)) {
          return;
        }
        const unlocked = [...this.previews.values()].find((p) => !p.locked && p.panel.visible);
        if (unlocked) {
          this.retargetPreview(unlocked, editor.document.uri, kind, editor.selection.active.line);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('drawNext')) {
          this.previews.forEach((p) => {
            p.pushConfig();
            p.refreshAppearance(true);
          });
        }
      }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        this.previews.forEach((p) => p.refreshAppearance(false));
      }),
      onDidChangeAiApiKey(() => {
        this.previews.forEach((p) => p.pushSettingsState());
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        void this.autoExportOnSave(doc);
      }),
      {
        dispose: () => {
          this.disposeWorkerPanel(true);
          this.sharedExporter.dispose();
          clearTimeout(this.prewarmTimer);
          this.warmRenderer?.dispose();
          this.previews.forEach((p) => p.dispose());
        },
      },
    );
    this.schedulePrewarm(vscode.window.activeTextEditor);
  }

  /** Waits a moment so that switching through files does not start one Java process per folder. */
  private schedulePrewarm(editor: vscode.TextEditor | undefined): void {
    clearTimeout(this.prewarmTimer);
    if (editor && diagramKind(editor.document) === 'plantuml') {
      this.prewarmTimer = setTimeout(() => this.prewarmPlantUml(editor.document), PREWARM_DELAY_MS);
    }
  }

  /** Starts Java for local PlantUML before the preview opens, so the first render skips the cold start. */
  private prewarmPlantUml(document: vscode.TextDocument): void {
    if (
      !vscode.workspace.isTrusted ||
      !config().get<boolean>('plantuml.prewarm', true) ||
      [...this.previews.values()].some((p) => p.kind === 'plantuml')
    ) {
      return;
    }
    const options = plantUmlOptions(document.uri);
    if (PlantUmlRenderer.isLocal(options) && options.jar.trim()) {
      this.warmRenderer ??= new PlantUmlRenderer('plantuml-prewarmed', this.onTransition);
      this.warmRenderer.prewarm(options);
    }
  }

  private takeWarmRenderer(kind: DiagramKind): PlantUmlRenderer | undefined {
    if (kind !== 'plantuml') {
      return undefined;
    }
    const renderer = this.warmRenderer;
    this.warmRenderer = undefined;
    return renderer;
  }

  broadcastSettingsState(): void {
    this.previews.forEach((p) => p.pushSettingsState());
  }

  highlightCodeTargets(candidates: string[]): void {
    if (candidates.length === 0) {
      return;
    }
    for (const p of this.previews.values()) {
      if (p.panel.visible) {
        p.highlightCode(candidates);
      }
    }
  }

  private retargetPreview(preview: DiagramPreview, newUri: vscode.Uri, kind: DiagramKind, cursorLine?: number): void {
    this.previews.delete(preview.uri.toString());
    const warm = preview.kind === 'plantuml' ? undefined : this.takeWarmRenderer(kind);
    if (warm) {
      preview.adoptRenderer(warm);
    }
    preview.retarget(newUri, kind, cursorLine);
    this.previews.set(newUri.toString(), preview);
  }

  toggleLockActive(): void {
    const active =
      [...this.previews.values()].find((p) => p.panel.active) ??
      [...this.previews.values()].find((p) => p.panel.visible);
    active?.toggleLock();
  }

  toggleSettingsDrawer(): boolean {
    const active =
      [...this.previews.values()].find((p) => p.panel.active) ??
      [...this.previews.values()].find((p) => p.panel.visible);
    if (!active) {
      return false;
    }
    active.toggleSettingsDrawer();
    return true;
  }

  async open(uri: vscode.Uri | undefined, toSide: boolean, atLine?: number): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const target = uri ?? editor?.document.uri;
    if (!target) {
      void vscode.window.showWarningMessage(t('Open a Mermaid or PlantUML file first.'));
      return;
    }
    const document = await vscode.workspace.openTextDocument(target);
    const kind = diagramKind(document);
    if (!kind) {
      void vscode.window.showWarningMessage(t('This file is not a Mermaid or PlantUML diagram.'));
      return;
    }
    const line = atLine ?? (editor && editor.document.uri.toString() === target.toString() ? editor.selection.active.line : undefined);
    const column = toSide ? vscode.ViewColumn.Beside : (editor?.viewColumn ?? vscode.ViewColumn.Active);
    const existing = this.previews.get(target.toString());
    if (existing) {
      if (line !== undefined) {
        existing.setCursorLine(line);
      }
      existing.panel.reveal(column, toSide);
      return;
    }

    if (config().get<boolean>('preview.followActiveEditor', true)) {
      const unlocked = [...this.previews.values()].find((p) => !p.locked);
      if (unlocked) {
        this.retargetPreview(unlocked, target, kind, line);
        unlocked.panel.reveal(column, toSide);
        return;
      }
    }

    const lockedByDefault = !config().get<boolean>('preview.followActiveEditor', true);
    const panel = vscode.window.createWebviewPanel(
      PreviewManager.viewType,
      path.basename(target.path),
      { viewColumn: column, preserveFocus: toSide },
      { enableScripts: true },
    );
    const preview = this.create(panel, target, kind, lockedByDefault);
    if (line !== undefined) {
      preview.setCursorLine(line);
    }
  }

  async renderPlantUmlBytes(source: string, format: 'svg' | 'png' | 'pdf', baseDir?: string): Promise<Uint8Array> {
    const opts = { ...plantUmlOptions(vscode.Uri.parse('untitled:export')), baseDir };
    if (format === 'svg') {
      let svg = await this.sharedExporter.render(source, opts);
      if (!/<!--\s*SRC=\[/.test(svg)) {
        const { encodePlantUml } = await import('../plantuml/encoder');
        svg = svg.replace(/<\/svg>\s*$/i, `<!--SRC=[${encodePlantUml(source)}]-->\n</svg>`);
      }
      return Buffer.from(svg, 'utf8');
    }
    const pngBytes = await this.sharedExporter.renderPng(source, opts);
    if (format === 'pdf') {
      return buildPdfDocument([{ bytes: pngBytes, format: 'png', scale: 1 }]);
    }
    return pngBytes;
  }

  /**
   * Renders Mermaid source code to `svg`, `png`, or `pdf` bytes, reusing any open Mermaid
   * preview webview or spinning up a short-lived background worker webview when needed.
   */
  async renderMermaidBytes(source: string, format: 'svg' | 'png' | 'pdf'): Promise<Uint8Array> {
    const rasterFmt = format === 'svg' ? 'svg' : 'png';
    const openMermaid = [...this.previews.values()].find((p) => p.canRenderOffscreen);
    let result: OffscreenResult | undefined;
    if (openMermaid) {
      result = await openMermaid.requestOffscreenMermaid(source, rasterFmt);
      if (
        result.error === 'Preview retargeted' ||
        result.error === 'Preview hidden' ||
        result.error === 'Preview disposed'
      ) {
        result = undefined;
      }
    }
    if (!result) {
      result = await this.runInWorkerWebview(source, rasterFmt);
    }

    if (result.error || !result.data) {
      throw new Error(result.error ?? t('Mermaid export failed.'));
    }
    if (format === 'svg') {
      return Buffer.from(result.data, 'utf8');
    }
    const png = { bytes: decodeDataUri(result.data), scale: result.scale ?? 1 };
    if (format === 'pdf') {
      return buildPdfDocument([{ bytes: png.bytes, format: 'png', scale: png.scale }]);
    }
    return png.bytes;
  }

  async renderDotBytes(source: string, format: 'svg' | 'png' | 'pdf'): Promise<Uint8Array> {
    const { svg } = await renderDotSvg(source, config().get('plantuml.dot', ''), vscode.workspace.isTrusted);
    if (format === 'svg') {
      return Buffer.from(svg, 'utf8');
    }
    const png = await this.rasterizeSvg(svg);
    if (format === 'pdf') {
      return buildPdfDocument([{ bytes: png.bytes, format: 'png', scale: png.scale }]);
    }
    return png.bytes;
  }

  async renderWaveDromBytes(source: string, format: 'svg' | 'png' | 'pdf'): Promise<Uint8Array> {
    const svg = renderWaveDromToSvg(source);
    if (format === 'svg') {
      return Buffer.from(svg, 'utf8');
    }
    const png = await this.rasterizeSvg(svg);
    if (format === 'pdf') {
      return buildPdfDocument([{ bytes: png.bytes, format: 'png', scale: png.scale }]);
    }
    return png.bytes;
  }

  async renderD2Bytes(source: string, format: 'svg' | 'png' | 'pdf'): Promise<Uint8Array> {
    const svg = await renderD2Svg(source, config().get('d2.path', ''), vscode.workspace.isTrusted, { dark: false });
    if (format === 'svg') {
      return Buffer.from(svg, 'utf8');
    }
    const png = await this.rasterizeSvg(svg);
    if (format === 'pdf') {
      return buildPdfDocument([{ bytes: png.bytes, format: 'png', scale: png.scale }]);
    }
    return png.bytes;
  }

  async rasterizeSvgToPngBytes(svgMarkup: string): Promise<Uint8Array> {
    return (await this.rasterizeSvg(svgMarkup)).bytes;
  }

  /** Turns a standalone SVG into a PNG in the background page, and tells the scale it used. */
  private async rasterizeSvg(svgMarkup: string): Promise<{ bytes: Uint8Array; scale: number }> {
    const res = await this.runInWorkerWebview(svgMarkup, 'png', 'svg_raster');
    if (res.error || !res.data) {
      throw new Error(res.error ?? rasterErrorText());
    }
    return { bytes: decodeDataUri(res.data), scale: res.scale ?? 1 };
  }

  private async runInWorkerWebview(
    source: string,
    format: 'svg' | 'png',
    jobKind: 'mermaid' | 'svg_raster' = 'mermaid',
  ): Promise<OffscreenResult> {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = undefined;
    }

    if (!this.workerPanel) {
      this.workerLifecycle.send('SPAWN_WORKER');
      const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
      const panel = vscode.window.createWebviewPanel(
        'drawNext.mermaidWorker',
        t('Rendering Mermaid…'),
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
      );
      this.workerPanel = panel;
      const nonce = getNonce();
      const pngScale = Math.max(1, config().get<number>('preview.pngScale', 2));

      this.workerReady = new Promise<void>((resolveReady) => {
        const sub = panel.webview.onDidReceiveMessage((msg: OffscreenResult & { type: string; requestId?: number }) => {
          if (msg.type === 'workerReady') {
            this.workerLifecycle.send('WORKER_READY');
            resolveReady();
          } else if (msg.type === 'offscreenRendered' && msg.requestId !== undefined) {
            const cb = this.workerPending.get(msg.requestId);
            this.workerPending.delete(msg.requestId);
            cb?.(msg);
          }
        });
        panel.onDidDispose(() => {
          sub.dispose();
          resolveReady();
          if (this.workerPanel === panel) {
            this.workerPanel = undefined;
            this.workerReady = undefined;
            this.workerLifecycle.send('WORKER_CLOSED');
          }
          for (const cb of this.workerPending.values()) {
            cb({ error: 'Worker closed' });
          }
          this.workerPending.clear();
        });
      });

      const src = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', name));
      const csp = `default-src 'none'; img-src ${panel.webview.cspSource} data: blob:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
      panel.webview.html = /* html */ `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head>
<body data-png-scale="${pngScale}" data-err-png-raster="${escapeAttr(rasterErrorText())}">
<script nonce="${nonce}" src="${src('raster.js')}"></script>
<script nonce="${nonce}" src="${src('mermaidLoader.js')}"></script>
<script nonce="${nonce}" src="${src('exportWorker.js')}"></script>
</body></html>`;
    }

    await this.workerReady;
    if (!this.workerPanel) {
      return { error: 'Worker closed' };
    }
    this.workerLifecycle.send('START_JOB', jobKind);
    const requestId = ++this.workerReqSeq;
    const result = await new Promise<OffscreenResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.workerPending.delete(requestId)) {
          resolve({ error: t('Timed out rendering Mermaid diagram.') });
        }
      }, 20000);
      this.workerPending.set(requestId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      void this.workerPanel?.webview.postMessage({
        type: 'renderOffscreen',
        requestId,
        source,
        style: mermaidStyle(),
        format,
        jobKind,
      });
    });

    if (this.workerPending.size === 0) {
      this.workerLifecycle.send('JOBS_DRAINED');
      this.workerIdleTimer = setTimeout(() => {
        if (this.workerPending.size === 0) {
          this.workerLifecycle.send('IDLE_EXPIRED');
          this.disposeWorkerPanel();
        }
      }, 1500);
    }

    return result;
  }

  private disposeWorkerPanel(finalDispose = false): void {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = undefined;
    }
    const panel = this.workerPanel;
    this.workerPanel = undefined;
    this.workerReady = undefined;
    if (finalDispose) {
      this.workerLifecycle.send('DISPOSE');
    } else if (panel) {
      this.workerLifecycle.send('WORKER_CLOSED');
    }
    panel?.dispose();
  }

  async exportPlantUmlBlock(uri: vscode.Uri, blockIndex: number, format: 'svg' | 'png' | 'pdf'): Promise<void> {
    const document = await vscode.workspace.openTextDocument(uri);
    const blocks = splitDiagrams(document.getText());
    const block = blocks[blockIndex] ?? blocks[0];
    if (!block) {
      return;
    }
    const baseDir = document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined;
    try {
      const bytes = await this.renderPlantUmlBytes(block.source, format, baseDir);
      const filterMap: Record<string, string[]> =
        format === 'svg' ? { SVG: ['svg'] } : format === 'pdf' ? { PDF: ['pdf'] } : { PNG: ['png'] };
      await saveBytes(withExtension(uri, `.${format}`), bytes, filterMap);
    } catch (err) {
      void vscode.window.showErrorMessage(t('Export failed: {0}', (err as Error).message));
    }
  }

  private async autoExportOnSave(document: vscode.TextDocument): Promise<void> {
    if (!vscode.workspace.isTrusted || document.isUntitled) {
      return;
    }
    const mode = config().get<'off' | 'svg' | 'png' | 'pdf'>('exportOnSave', 'off');
    if (mode !== 'svg' && mode !== 'png' && mode !== 'pdf') {
      return;
    }
    const ext = mode === 'svg' ? '.svg' : mode === 'pdf' ? '.pdf' : '.png';
    const kind = diagramKind(document);
    if (!kind) {
      return;
    }
    if (kind === 'mermaid') {
      const openPreview = this.previews.get(document.uri.toString());
      if (openPreview && openPreview.canRenderOffscreen) {
        openPreview.requestSilentExport(mode);
        return;
      }
      try {
        const bytes = await this.renderMermaidBytes(document.getText(), mode);
        const target = resolveAutoExportUri(document.uri, ext);
        await vscode.workspace.fs.writeFile(target, bytes);
        void vscode.window.setStatusBarMessage(t('Exported to {0}', vscode.workspace.asRelativePath(target)), 2500);
      } catch (err) {
        void vscode.window.showErrorMessage(t('Export failed: {0}', (err as Error).message));
      }
      return;
    }
    if (kind === 'dot' || kind === 'wavedrom' || kind === 'd2') {
      try {
        const target = resolveAutoExportUri(document.uri, ext);
        const data =
          kind === 'dot'
            ? await this.renderDotBytes(document.getText(), mode)
            : kind === 'd2'
              ? await this.renderD2Bytes(document.getText(), mode)
              : await this.renderWaveDromBytes(document.getText(), mode);
        await vscode.workspace.fs.writeFile(target, data);
        void vscode.window.setStatusBarMessage(t('Exported to {0}', vscode.workspace.asRelativePath(target)), 2500);
      } catch (err) {
        void vscode.window.showErrorMessage(t('Export failed: {0}', (err as Error).message));
      }
      return;
    }
    const blocks = splitDiagrams(document.getText());
    if (blocks.length === 0) {
      return;
    }
    const baseDir = document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined;
    try {
      const target = resolveAutoExportUri(document.uri, ext);
      const data = await this.renderPlantUmlBytes(blocks[0].source, mode, baseDir);
      await vscode.workspace.fs.writeFile(target, data);
      void vscode.window.setStatusBarMessage(t('Exported to {0}', vscode.workspace.asRelativePath(target)), 2500);
    } catch (err) {
      void vscode.window.showErrorMessage(t('Export failed: {0}', (err as Error).message));
    }
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: PreviewState | undefined): Promise<void> {
    if (!state?.uri) {
      panel.dispose();
      return;
    }
    const uri = vscode.Uri.parse(state.uri);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const kind = diagramKind(document);
      if (!kind) {
        panel.dispose();
        return;
      }
      this.create(panel, uri, kind, state.locked === true);
    } catch {
      panel.dispose();
    }
  }

  snapshot(): Array<{
    uri: string;
    kind: DiagramKind;
    locked: boolean;
    phase: PreviewPhase;
    selectionMode: 'cursor' | 'manual';
    workerPhase: WorkerPhase;
    isSettled: boolean;
    status: RenderStatus;
  }> {
    return [...this.previews.values()].map((p) => ({
      uri: p.uri.toString(),
      kind: p.kind,
      locked: p.locked,
      phase: p.lifecycle.state,
      selectionMode: p.selectionMode,
      workerPhase: p.renderer.snapshot().worker.state,
      isSettled: p.isSettled,
      status: p.status,
    }));
  }

  machines(): MachineSnapshot[] {
    const out: MachineSnapshot[] = [this.sharedExporter.snapshot().worker, this.workerLifecycle.snapshot()];
    for (const p of this.previews.values()) {
      out.push(p.lifecycle.snapshot());
      if (p.kind === 'plantuml') {
        out.push(p.renderer.snapshot().worker);
      }
    }
    return out;
  }

  isSettled(): boolean {
    if (!this.sharedExporter.snapshot().isSettled || !this.workerLifecycle.isSettled || this.workerPending.size > 0) {
      return false;
    }
    for (const p of this.previews.values()) {
      if (!p.isSettled) {
        return false;
      }
    }
    return true;
  }

  private create(panel: vscode.WebviewPanel, uri: vscode.Uri, kind: DiagramKind, locked: boolean): DiagramPreview {
    const preview = new DiagramPreview(this.context, panel, uri, kind, locked, this.diagnostics, this.onTransition, () => {
      if (this.previews.get(preview.uri.toString()) === preview) {
        this.previews.delete(preview.uri.toString());
      }
    }, this.takeWarmRenderer(kind));
    this.previews.set(uri.toString(), preview);
    return preview;
  }
}
