import * as vscode from 'vscode';
import { config, isDarkTheme } from '../util';

export type MermaidLines = 'rounded' | 'orthogonal' | 'curved' | 'oblique';

/** How Mermaid diagrams look; the shared renderer in `src/webview/mermaid.js` takes it as is. */
export interface MermaidStyle {
  /** `drawnext`, `drawnext-dark` or the name of a Mermaid theme. */
  theme: string;
  look: 'classic' | 'handDrawn';
  lines: MermaidLines;
  /** Stronger outlines for the high contrast themes of VS Code. */
  contrast: boolean;
}

const LINES: readonly string[] = ['rounded', 'orthogonal', 'curved', 'oblique'];

export function mermaidStyle(): MermaidStyle {
  const cfg = config();
  const theme = cfg.get<string>('mermaid.theme', 'auto');
  const lines = cfg.get<string>('mermaid.lines', 'rounded');
  const dark = isDarkTheme();
  const { kind } = vscode.window.activeColorTheme;
  return {
    theme: theme === 'auto' ? (dark ? 'drawnext-dark' : 'drawnext') : theme === 'classic' ? (dark ? 'dark' : 'default') : theme,
    look: cfg.get<string>('mermaid.look', 'classic') === 'handDrawn' ? 'handDrawn' : 'classic',
    lines: LINES.includes(lines) ? (lines as MermaidLines) : 'rounded',
    contrast: kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight,
  };
}
