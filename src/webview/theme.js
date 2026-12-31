// @ts-check
// DrawNext's own diagram theme: system font, rounded shapes, quiet groups and thin grey lines,
// with one restrained palette for the diagram types that need several colours.

const FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif";

const LIGHT = {
  page: '#ffffff',
  surface: '#ffffff',
  surfaceAlt: '#f5f5f7',
  border: '#d2d2d7',
  text: '#1d1d1f',
  muted: '#6e6e73',
  line: '#86868b',
  group: 'rgba(0, 0, 0, 0.028)',
  groupBorder: 'rgba(0, 0, 0, 0.06)',
  note: '#fff8e1',
  noteBorder: '#f0dfa8',
  accent: '#0071e3',
  accentSoft: '#e3f0fd',
  critical: '#d70015',
  criticalSoft: '#ffe5e7',
  /** Fills behind dark text. */
  soft: ['#dcebfd', '#dff5e4', '#fdeed7', '#eee5fb', '#fde3ea', '#d9f3f5', '#fbf3cd', '#e4e6fb', '#e7e7ec', '#fbe4d8', '#dcf3ea', '#f1e2f5'],
  /** Marks on the page itself: branches, bars and curves. */
  strong: ['#2f7fe0', '#34a853', '#ee8a1d', '#8e5bd6', '#e0486f', '#1f9fb0', '#c79a00', '#5b63d3'],
};

const DARK = {
  page: '#1e1e1e',
  surface: '#2c2c2e',
  surfaceAlt: '#363639',
  border: '#48484a',
  text: '#f5f5f7',
  muted: '#98989d',
  line: '#8e8e93',
  group: 'rgba(255, 255, 255, 0.035)',
  groupBorder: 'rgba(255, 255, 255, 0.09)',
  note: '#3a3524',
  noteBorder: '#5c5333',
  accent: '#409cff',
  accentSoft: '#1f3a57',
  critical: '#ff6961',
  criticalSoft: '#55292b',
  soft: ['#1f3a57', '#23432c', '#4d3820', '#3b2f55', '#522b38', '#1d4249', '#474021', '#30345a', '#3a3a3e', '#4e3226', '#21443a', '#472f4d'],
  strong: ['#5aa9ff', '#4cc46a', '#ffa245', '#b48cf2', '#ff7596', '#4cc3d4', '#e3bd3a', '#8f96f5'],
};

/**
 * @param {boolean} dark
 * @param {string} [background] page colour, when it differs from the theme's own
 * @param {boolean} [strong] clearer outlines, for high contrast themes and thin hand-drawn strokes
 */
export function houseTheme(dark, background, strong = false) {
  const base = dark ? DARK : LIGHT;
  const c = strong ? { ...base, border: base.line, groupBorder: base.line } : base;
  const page = background || c.page;
  /** @type {Record<string, unknown>} */
  const vars = {
    darkMode: dark,
    background: page,
    fontFamily: FONT,
    fontSize: '14px',
    primaryColor: c.surface,
    primaryBorderColor: c.border,
    primaryTextColor: c.text,
    secondaryColor: c.surfaceAlt,
    secondaryBorderColor: c.border,
    secondaryTextColor: c.text,
    tertiaryColor: c.surfaceAlt,
    tertiaryBorderColor: c.border,
    tertiaryTextColor: c.text,
    lineColor: c.line,
    textColor: c.text,
    titleColor: c.muted,
    clusterBkg: c.group,
    clusterBorder: c.groupBorder,
    edgeLabelBackground: page,
    noteBkgColor: c.note,
    noteBorderColor: c.noteBorder,
    noteTextColor: c.text,
    // Sequence
    actorLineColor: c.border,
    signalColor: c.line,
    signalTextColor: c.text,
    labelBoxBkgColor: c.surfaceAlt,
    labelBoxBorderColor: c.border,
    labelTextColor: c.muted,
    loopTextColor: c.muted,
    activationBkgColor: c.accentSoft,
    activationBorderColor: c.accent,
    sequenceNumberColor: page,
    // State
    transitionColor: c.line,
    altBackground: c.group,
    compositeBackground: c.group,
    compositeBorder: c.groupBorder,
    compositeTitleBackground: c.surfaceAlt,
    // Entity relationship
    attributeBackgroundColorOdd: c.surface,
    attributeBackgroundColorEven: c.surfaceAlt,
    rowOdd: c.surface,
    rowEven: c.surfaceAlt,
    // Gantt
    sectionBkgColor: c.group,
    altSectionBkgColor: 'transparent',
    sectionBkgColor2: c.group,
    taskBkgColor: c.soft[0],
    taskBorderColor: c.strong[0],
    taskTextColor: c.text,
    taskTextDarkColor: c.text,
    taskTextLightColor: c.text,
    taskTextOutsideColor: c.text,
    activeTaskBkgColor: c.soft[1],
    activeTaskBorderColor: c.strong[1],
    doneTaskBkgColor: c.surfaceAlt,
    doneTaskBorderColor: c.border,
    critBkgColor: c.criticalSoft,
    critBorderColor: c.critical,
    todayLineColor: c.critical,
    gridColor: c.border,
    excludeBkgColor: c.surfaceAlt,
    // Pie
    pieStrokeColor: page,
    pieStrokeWidth: '2px',
    pieOuterStrokeWidth: '0px',
    pieOpacity: '1',
    pieTitleTextSize: '16px',
    pieTitleTextColor: c.text,
    pieSectionTextColor: c.text,
    pieLegendTextColor: c.text,
    // Git
    commitLabelColor: c.text,
    commitLabelBackground: c.surfaceAlt,
    tagLabelColor: c.text,
    tagLabelBackground: c.note,
    tagLabelBorder: c.noteBorder,
    // Quadrant
    quadrant1Fill: c.soft[1],
    quadrant2Fill: c.soft[0],
    quadrant3Fill: c.surfaceAlt,
    quadrant4Fill: c.soft[2],
    quadrant1TextFill: c.text,
    quadrant2TextFill: c.text,
    quadrant3TextFill: c.text,
    quadrant4TextFill: c.text,
    quadrantPointFill: c.accent,
    quadrantPointTextFill: c.text,
    quadrantXAxisTextFill: c.muted,
    quadrantYAxisTextFill: c.muted,
    quadrantTitleFill: c.text,
    quadrantInternalBorderStrokeFill: c.border,
    quadrantExternalBorderStrokeFill: c.border,
    xyChart: {
      backgroundColor: 'transparent',
      titleColor: c.text,
      xAxisLabelColor: c.muted,
      xAxisTitleColor: c.muted,
      xAxisTickColor: c.border,
      xAxisLineColor: c.border,
      yAxisLabelColor: c.muted,
      yAxisTitleColor: c.muted,
      yAxisTickColor: c.border,
      yAxisLineColor: c.border,
      plotColorPalette: c.strong.join(', '),
    },
  };
  c.soft.forEach((colour, i) => {
    vars[`cScale${i}`] = colour;
    vars[`cScaleLabel${i}`] = c.text;
    vars[`cScalePeer${i}`] = c.border;
    vars[`cScaleInv${i}`] = c.line;
    vars[`pie${i + 1}`] = colour;
    vars[`fillType${i}`] = colour;
  });
  c.strong.forEach((colour, i) => {
    vars[`git${i}`] = colour;
    vars[`gitInv${i}`] = page;
    vars[`gitBranchLabel${i}`] = dark ? '#1d1d1f' : '#ffffff';
  });

  const themeCSS = `
    .node rect, .node path, .node polygon, .node circle, .node ellipse { stroke-width: 1px; }
    .node rect.basic, .node > rect.label-container { rx: 10px; ry: 10px; }
    .cluster rect { rx: 16px; ry: 16px; stroke-width: 1px; }
    .cluster-label text, .cluster text { font-weight: 600; fill: ${c.muted}; }
    .edgeLabel rect, .edgeLabel .label rect { opacity: 1; fill: ${page}; }
    .flowchart-link, .relation, .transition { stroke-width: 1.5px; stroke-linecap: round; }
    rect.actor { rx: 10px; ry: 10px; }
    .note rect, rect.note { rx: 6px; ry: 6px; }
    .task { rx: 5px; ry: 5px; }
  `;
  return { themeVariables: vars, themeCSS };
}
