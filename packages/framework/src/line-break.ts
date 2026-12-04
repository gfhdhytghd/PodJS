import type { LayoutOptions } from "./text-wrap.ts";
import {lazyRegExpTest} from "./regexp.ts";

// Android StaticLayout-like line breaking for UI text (cards, titles, dialogs):
// Latin words stay whole, CJK breaks between characters, closing punctuation
// never starts a line, opening punctuation never ends one, and URLs may break
// before "/". A unit wider than the line falls back to grapheme splitting.

const CJK = lazyRegExpTest('[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}　-〿＀-￯]','u');
/** Characters that must not begin a line (they attach to the preceding unit). */
const NO_START = new Set(Array.from("）〕］｝〉》」』】〙〗〟’”｠»、。，．：；？！…‥・ー々〻ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ%％)]},.:;?!"));
/** Characters that must not end a line (they attach to the following unit). */
const NO_END = new Set(Array.from("（〔［｛〈《「『【〘〖〝‘“｟«([{"));
const WORD = lazyRegExpTest("[\\p{L}\\p{N}\\p{M}'’\\-_.@#&=+~*$^|\\\\]",'u');

function* graphemeClusters(value: string): Generator<string> {
  // Without joiners or extenders every code point is already a cluster.
  if (!/[\u200d\ufe0f\u0300-\u036f]/u.test(value)) {
    yield* value;
    return;
  }
  let cluster = "";
  for (const cp of value) {
    const code = cp.codePointAt(0)!;
    if (cluster && (code === 0x200d || code === 0xfe0f || (code >= 0x300 && code <= 0x36f) || cluster.endsWith("‍"))) {
      cluster += cp;
    } else {
      if (cluster) yield cluster;
      cluster = cp;
    }
  }
  if (cluster) yield cluster;
}

function* rawUnits(paragraph: string): Generator<string> {
  let word = "";
  for (const cluster of graphemeClusters(paragraph)) {
    const cjk = CJK(cluster);
    const separate = cjk ? !NO_START.has(cluster) && !NO_END.has(cluster) : /^\s+$/u.test(cluster);
    if (!separate && cluster !== "/" && WORD(cluster) && !NO_START.has(cluster)) {
      word += cluster;
      continue;
    }
    if (word) yield word;
    word = "";
    if (cluster === "/") word = cluster; // break opportunity before a slash
    else yield cluster;
  }
  if (word) yield word;
}

// Kinsoku needs one unit of lookahead in each direction. Keep only the units
// that can still change, so a caller reading one line never tokenizes the tail.
function* glueClosing(units: Iterable<string>): Generator<string> {
  let previous = "";
  for (const unit of units) {
    if (previous && NO_START.has(unit[0]) && !/^\s+$/u.test(previous)) previous += unit;
    else {
      if (previous) yield previous;
      previous = unit;
    }
  }
  if (previous) yield previous;
}

function* lineUnits(paragraph: string): Generator<string> {
  let previous = "";
  for (const unit of glueClosing(rawUnits(paragraph))) {
    if (previous && NO_END.has(previous[previous.length - 1]) && !/^\s+$/u.test(unit)) previous += unit;
    else {
      if (previous) yield previous;
      previous = unit;
    }
  }
  if (previous) yield previous;
}

/** Splits one paragraph into unbreakable units; whitespace is kept as its own unit. */
export function breakUnits(paragraph: string): string[] {
  return Array.from(lineUnits(paragraph));
}

function fitsUnit(line: string, unit: string, width: number, measure: LayoutOptions["measure"], clusters?: string[]): boolean {
  if (clusters) {
    // Measuring a run can synchronously load every missing glyph. Grow the
    // probe only while it fits, so a long word does not load its entire tail
    // before the line iterator can yield.
    for (let end = 16; end < clusters.length; end *= 2) {
      if (measure(line + clusters.slice(0, end).join("")) > width) return false;
    }
  }
  return measure(line + unit) <= width;
}

/** Yield complete lines so a frame-driven caller can pause before measuring more. */
export function* layoutUiTextLines(text: string, { width, measure }: Omit<LayoutOptions, "maxLines">): Generator<string> {
  let emitted = false;
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (paragraph === "") {
      emitted = true;
      yield "";
      continue;
    }
    let line = "";
    for (const unit of lineUnits(paragraph)) {
      const space = /^\s+$/u.test(unit);
      if (!line && space) continue;
      const clusters = unit.length > 16 ? Array.from(graphemeClusters(unit)) : undefined;
      if (fitsUnit(line, unit, width, measure, clusters)) { line += unit; continue; }
      if (line || space) {
        emitted = true;
        yield line.trimEnd();
        line = "";
        if (!space && fitsUnit(line, unit, width, measure, clusters)) { line = unit; continue; }
      }
      if (space) continue;
      for (const g of clusters ?? graphemeClusters(unit)) {
        if (line && measure(line + g) > width) {
          emitted = true;
          yield line.trimEnd();
          line = "";
        }
        line += g;
      }
    }
    if (line || !emitted) {
      emitted = true;
      yield line.trimEnd();
    }
  }
}

export function layoutUiText(text: string, options: LayoutOptions): string[] {
  const lines: string[] = [];
  const max = options.maxLines;
  for (const line of layoutUiTextLines(text, options)) {
    lines.push(line);
    if (max && max > 0 && lines.length >= Math.trunc(max)) break;
  }
  return max ? lines.slice(0, max) : lines;
}

/** Scan raw UTF-16 units, yielding periodic budget checkpoints. Only the
 * end of each unit is emitted since units are contiguous. Word, closing
 * punctuation and opening punctuation stages each retain one source range. */
export function* breakUnitEnds(source:string,start=0,expired?:()=>boolean):Generator<number|undefined>{
 // In a bounded run of ordinary Han ideographs, each ideograph starts
 // a unit and these two closing marks attach to its predecessor.
 if(source.length-start<=1024&&/^[\u4e00-\u9fff。，]+$/.test(source.slice(start))){
  for(let at=start+1;at<source.length;at++){
   const code=source.charCodeAt(at);
   if(code>=0x4e00&&code<=0x9fff)yield at;
   if((at-start)%128===0||((at-start)%8===0&&expired?.()))yield undefined;
  }
  yield source.length;return;
 }
 let wordStart=-1,wordEnd=0,closingStart=-1,closingEnd=0,openingStart=-1,openingEnd=0;
 let first=0,second=0,scanned=0;
 const isSpace=(from:number,to:number)=>to-from<=2&&/^\s+$/u.test(source.slice(from,to));
 const emit=(end:number)=>{if(first)second=end;else first=end;};
 const open=(from:number,to:number)=>{
  if(openingStart>=0&&NO_END.has(source[openingEnd-1]!)&&!isSpace(from,to))openingEnd=to;
  else{if(openingStart>=0)emit(openingEnd);openingStart=from;openingEnd=to;}
 };
 const close=(from:number,to:number)=>{
  if(closingStart>=0&&NO_START.has(source[from]!)&&!isSpace(closingStart,closingEnd))closingEnd=to;
  else{if(closingStart>=0)open(closingStart,closingEnd);closingStart=from;closingEnd=to;}
 };
 for(let at=start;at<source.length;){
  const from=at,code=source.codePointAt(at)!;
  const newline=code===10||code===13;
  at+=code===13&&source.charCodeAt(at+1)===10||code>0xffff?2:1;
  if(!newline){
   let join=code===0x200d;
   while(at<source.length){
    const next=source.codePointAt(at)!;
    if(next===13||next===10||!(join||next===0x200d||next===0xfe0f||next>=0x300&&next<=0x36f))break;
    join=next===0x200d;at+=next>0xffff?2:1;
    scanned++;
    if(scanned%128===0||scanned%8===0&&expired?.())yield undefined;
   }
  }
  let end=Math.min(at,from+128);
  if(end<at&&/[\uD800-\uDBFF]/.test(source[end-1]!))end--;
  const cluster=end-from===1?source[from]!:source.slice(from,end);
  const single=at-from===1;
  const opening=single&&NO_END.has(cluster),closing=single&&NO_START.has(cluster),slash=single&&cluster==="/";
  let cjk=CJK(cluster),wordLike=end<at&&WORD(cluster),space=!cjk&&/^\s+$/u.test(cluster);
  while(end<at){
   yield undefined;
   let next=Math.min(end+128,at);
   if(next<at&&/[\uD800-\uDBFF]/.test(source[next-1]!))next--;
   const part=source.slice(end,next);
   cjk ||= CJK(part);wordLike ||= WORD(part);space &&= /^\s+$/u.test(part);
   end=next;
  }
  const separate=cjk?!closing&&!opening:space;
  if(!separate&&!slash&&!closing&&(wordLike||WORD(cluster))){
   if(wordStart<0)wordStart=from;
   wordEnd=at;
  }else{
   if(wordStart>=0){close(wordStart,wordEnd);wordStart=-1;}
   if(slash){wordStart=from;wordEnd=at;}else close(from,at);
  }
  if(first){yield first;first=0;}
  if(second){yield second;second=0;}
  scanned++;
  if(scanned%128===0||scanned%8===0&&expired?.())yield undefined;
 }
 if(wordStart>=0)close(wordStart,wordEnd);
 if(closingStart>=0)open(closingStart,closingEnd);
 if(first)yield first;
 if(second)yield second;
 if(openingStart>=0)yield openingEnd;
}

export interface BreakUnitSpan {start:number;end:number}
export function* breakUnitSpans(source:string,start=0,expired?:()=>boolean):Generator<BreakUnitSpan|undefined>{
 for(const end of breakUnitEnds(source,start,expired)){
  if(end===undefined)yield undefined;
  else{yield {start,end};start=end;}
 }
}

export function* breakUnitSteps(source:string,start=0):Generator<string|undefined>{
 for(const end of breakUnitEnds(source,start)){
  if(end===undefined)yield undefined;
  else{yield source.slice(start,end);start=end;}
 }
}
