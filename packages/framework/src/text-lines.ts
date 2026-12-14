/** Pure line algorithms: importing this entry point never installs a host scheduler. */

export {watchUiLines} from './ui-text-layout.ts';
export {breakUnits,breakUnitSteps,breakUnitEnds,breakUnitSpans,type BreakUnitSpan,layoutUiText,layoutUiTextLines} from './line-break.ts';
export {measuredLines,tryAtlasLines,tryAtlasRun,normalizeCjkTitle,balancedTitleMeasurements,balancedTitleLines,type TextMeasurer} from './measured-text.ts';
export type {LayoutOptions} from './text-wrap.ts';

export {splitTextLineSteps,textSourceWindows,type TextSourceWindow} from './line-split.ts';
