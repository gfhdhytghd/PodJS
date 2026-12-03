import {yieldWorkTurn, type TextLayoutSliceOptions} from './text-layout.ts';

export type MeasureTextBatch = (texts:readonly string[], slot:number)=>readonly number[];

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
 const budget=slices.budgetMs??0.75,limit=slices.rowLimit??256,yieldTurn=slices.yieldTurn??yieldWorkTurn;
 let cancelled=false,finished=false,pending:ReturnType<typeof yieldTurn>|undefined;
 const close=()=>{if(!finished){finished=true;steps.return?.();}};
 const done=(async()=>{
  try{
   while(!cancelled){
    pending=yieldTurn();
    try{await pending.result;}catch(error){if(cancelled)return;throw error;}finally{pending=undefined;}
    if(cancelled)return;
    slices.beforeSlice?.();
    const start=clock(),deadline=start+budget;let count=0,next:IteratorResult<void,T>;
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
