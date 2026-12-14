import {framePreparationSlackMs,yieldIdleFrame, type TextLayoutSliceOptions} from './text-layout.ts';

export type MeasureTextBatch = (texts:readonly string[], slot:number)=>readonly number[];

/** Exclusive UTF-16 line ends. Widths before restart apply once; the rest
 * repeat. Only opt in with the host's own atlas measurement provider. */
export type MeasureAtlasBreaks = (text:string,slot:number,scale:number,tracking:number,widths:readonly number[],restart:number)=>readonly number[]|undefined;
export function atlasLineBreaks():MeasureAtlasBreaks|undefined {
 const host=(globalThis as {pod?:{measureAtlasBreaks?:MeasureAtlasBreaks}}).pod;
 if(typeof host?.measureAtlasBreaks!=='function')return;
 return (text,slot,scale,tracking,widths,restart)=>{
  if(!text.length||text.length>1024||widths.length>64||!Number.isInteger(restart)||restart<0||restart>=widths.length||
    !Number.isInteger(slot)||slot<0||slot>255||!Number.isFinite(scale)||scale<=0||!Number.isFinite(tracking))return;
  try{
   const ends=host.measureAtlasBreaks!(text,slot,scale,tracking,widths,restart);
   if(!Array.isArray(ends)||ends.length>128||ends.at(-1)!==text.length)return;
   let previous=0;
   for(const end of ends){
    if(!Number.isInteger(end)||end<=previous||end>text.length)return;
    const last=text.charCodeAt(end-1);
    if(last>=0xd800&&last<=0xdbff)return;
    previous=end;
   }
   return ends;
  }catch{return;}
 };
}

/** Measure short candidate runs together on hosts that expose the atlas batch.
 * Other hosts retain the same shaping and width provider via the scalar call. */
export function atlasWidthBatch(measure:(text:string,slot:number)=>number):MeasureTextBatch {
 return (texts,slot)=>{
  const host=(globalThis as {pod?:{measureAtlasTextBatch?:(texts:readonly string[],slot:number)=>number[]|null}}).pod;
  return host?.measureAtlasTextBatch?.(texts,slot)??texts.map(text=>measure(text,slot));
 };
}

export interface PageWorkBudget { deadline:number;clock:()=>number }
export interface PageWorkSlices extends TextLayoutSliceOptions {
 budget?:PageWorkBudget;
 beforeSlice?:()=>void;
 afterSlice?:()=>void;
}
export function preparePageWindow<T>(steps:Iterator<void,T>,publish:(value:T)=>void,slices:PageWorkSlices={}){
 const clock=slices.clock??(()=>globalThis.performance?.now()??Date.now());
 const budget=slices.budgetMs??0.75,limit=slices.rowLimit??256,yieldTurn=slices.yieldTurn??yieldIdleFrame;
 let cancelled=false,finished=false,pending:ReturnType<typeof yieldTurn>|undefined;
 const close=()=>{if(!finished){finished=true;steps.return?.();}};
 const done=(async()=>{
  try{
   while(!cancelled){
    pending=yieldTurn();
    try{await pending.result;}catch(error){if(cancelled)return;throw error;}finally{pending=undefined;}
    if(cancelled)return;
    const slack=slices.yieldTurn?Infinity:framePreparationSlackMs();
    if(slack<=0)continue;
    slices.beforeSlice?.();
    const start=clock(),deadline=start+Math.min(budget,slack);let count=0,next:IteratorResult<void,T>;
    if(slices.budget){slices.budget.deadline=deadline;slices.budget.clock=clock;}
    do {next=steps.next();if(next.done)break;count++;}
    while(count<limit&&clock()<deadline);
    slices.onSlice?.(clock()-start,count);
    if(next.done){finished=true;if(!cancelled)publish(next.value);}
    slices.afterSlice?.();
    if(next.done)return;
   }
  }finally{close();}
 })();
 return {done,cancel(){if(cancelled)return;cancelled=true;pending?.cancel();close();}};
}

/** Memory is bounded independently of how many windows have been visited. */
export class PageWindowCache<Page> {
 private readonly windows=new Map<number,readonly Page[]>();
 constructor(private readonly capacity=3){
  if(!Number.isSafeInteger(capacity)||capacity<1)throw new RangeError('Invalid page cache capacity');
 }
 get(index:number){return this.windows.get(index);}
 set(index:number,pages:readonly Page[],center:number){
  this.windows.set(index,pages);
  if(this.windows.size<=this.capacity)return;
  let farthest=index,distance=-1;
  for(const key of this.windows.keys()){
   const next=Math.abs(key-center);
   if(next>distance){distance=next;farthest=key;}
  }
  this.windows.delete(farthest);
 }
 trim(center:number){
  for(const key of this.windows.keys())if(key!==center)this.windows.delete(key);
 }
}

/** A bounded width cache shared by forward layout and replay. Keep wide
 * probes apart so that a long run cannot evict short line candidates. */
export function cachedPageWidths(options:{measure:(text:string,slot:number)=>number;measureBatch?:MeasureTextBatch}){
  const widths=new Map<string,number>(),wideWidths=new Map<string,number>();
  const scalar=options.measure;
  const batch=options.measureBatch
   ?options.measureBatch
   :(texts:readonly string[],slot:number)=>texts.map(text=>scalar(text,slot));
  const remember=(key:string,width:number)=>{
   if(widths.size>=2048)widths.delete(widths.keys().next().value!);
   widths.set(key,width);
  };
  // Large exact probes must not occupy the ordinary width cache. One
  // oversized run still fits as the sole entry and can be reused on replay.
  let wideUnits=0;
  const measure=(text:string,slot:number)=>{
   const key=slot+':'+text;
   if(text.length>512){
    const known=wideWidths.get(key);
    if(known!==undefined)return known;
    const value=scalar(text,slot);
    while(wideWidths.size&&wideUnits+key.length>16384){
     const oldest=wideWidths.keys().next().value!;
     wideWidths.delete(oldest);wideUnits-=oldest.length;
    }
    wideWidths.set(key,value);wideUnits+=key.length;
    return value;
   }
   const known=widths.get(key);
   if(known!==undefined)return known;
   const value=scalar(text,slot);
   remember(key,value);return value;
  };
  const hints=['',''];
  const measureWithHint=(first:string,hint:string,slot:number)=>{
   const firstKey=slot+':'+first,hintKey=slot+':'+hint;
   const firstWidth=widths.get(firstKey),hintWidth=widths.get(hintKey);
   if(firstWidth!==undefined){if(hintWidth===undefined)remember(hintKey,scalar(hint,slot));return firstWidth;}
   if(hintWidth!==undefined)return measure(first,slot);
   hints[0]=first;hints[1]=hint;
   const measured=batch(hints,slot);
   remember(firstKey,measured[0]!);remember(hintKey,measured[1]!);
   return measured[0]!;
  };
  return {measure,measureWithHint};
}
