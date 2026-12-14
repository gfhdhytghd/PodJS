import {includesCapability} from './capability-list.ts';
import {createRoot} from 'solid-js';
import {onFrame} from '@pocketjs/framework/lifecycle';
import {splitTextLineSteps} from './line-split.ts';
import * as services from './services.ts';
import type {HostOperation} from './services.ts';
import {traceServiceWork} from './service-trace.ts';

export interface TextLayoutSnapshot<Layout,Entry,Key> {
 readonly layout:Layout;
 readonly entries:Entry[];
 readonly indices:ReadonlyMap<Key,number>;
}
export interface TextLayoutSliceStats {turns:number;maxMs:number;rows:number}
export interface TextLayoutSliceOptions {
 /** Wall-clock work budget, excluding the host yield and final publication. */
 budgetMs?:number;
 /** Also bounds work when the host clock has only millisecond precision. */
 rowLimit?:number;
 clock?:()=>number;
 yieldTurn?:()=>HostOperation<unknown>;
 onSlice?:(ms:number,rows:number)=>void;
 /** Fixed code-authored diagnostic label; default tracing remains disabled. */
 traceLabel?:string;
}
/** Prepare shaped paragraph rows, prefixes and a stable-key index in bounded
 * host turns. The caller's iterator owns geometry; a single completed snapshot
 * is published for a windowed consumer. An optional first prefix can be
 * published once for immediate display; later work never mutates that prefix.
 * An iterator step must itself be bounded: a single indivisible shaping call
 * cannot be preempted by this scheduler. Cancellation closes the iterator and
 * cancels the outstanding runtime.delay; late replies never publish.
 */
export function prepareTextLayout<Row,Layout,Entry,Key>(steps:Iterator<Row,Layout>,
 callbacks:{key:(row:Row)=>Key;entry:(row:Row)=>Entry;publish:(snapshot:TextLayoutSnapshot<Layout,Entry,Key>)=>void;
  /** Set ready only when the first rows are already shaped. Consume at most
   * 16 of them in one microtask, then use normal host slices for the rest. */
  preview?:{rows:number;ready?:boolean;publish:(snapshot:Pick<TextLayoutSnapshot<Layout,Entry,Key>,"entries"|"indices">)=>void};
  /** Optional immutable cumulative prefixes; final geometry still publishes once. */
  progress?:{rows:number;publish:(snapshot:Pick<TextLayoutSnapshot<Layout,Entry,Key>,"entries"|"indices">)=>void}},
 options:TextLayoutSliceOptions={}) {
 // Android runtime.timer accepts 1..120000ms; zero is a rejected request,
 // so every default slice must use the minimum valid host timer.
 const clock=options.clock??Date.now,yieldTurn=options.yieldTurn??(()=>services.delay(1));
 // 64 cheap steps avoid a host roundtrip for every 16 scan/row operations.
 // The 1ms wall limit still applies to expensive steps and coarse host clocks.
 const budget=options.budgetMs??1,limit=options.rowLimit??64;
 const preview=callbacks.preview,progress=callbacks.progress;
 if(preview&&(!Number.isSafeInteger(preview.rows)||preview.rows<1))throw new RangeError('Invalid text layout preview size');
 if(progress&&(!Number.isSafeInteger(progress.rows)||progress.rows<1))throw new RangeError('Invalid text layout progress size');
 if(!Number.isFinite(budget)||budget<=0||!Number.isSafeInteger(limit)||limit<1)throw new RangeError('Invalid text layout slice budget');
 const entries:Entry[]=[],indices=new Map<Key,number>(),stats:TextLayoutSliceStats={turns:0,maxMs:0,rows:0};
 let progressAt=0,previewed=false,cancelled=false,closed=false,pending:HostOperation<unknown>|undefined;
 const close=()=>{if(!closed){closed=true;steps.return?.();}};
 const done=(async()=>{
  try{
   while(!cancelled){
    const primed=stats.turns===0&&preview?.ready===true;
    if(primed)await Promise.resolve();
    else{
     pending=yieldTurn();try{await pending.result;}catch(error){if(cancelled)return;throw error;}finally{pending=undefined;}
    }
    if(cancelled)return;
    // One small, already shaped preview can avoid a timer/JSON roundtrip.
    // Explicit caller budgets still take precedence when they are smaller.
    const sliceLimit=primed?Math.min(16,preview.rows,limit):limit;
    const sliceBudget=primed?Math.min(4,options.budgetMs??4):budget;
    const began=clock();let count=0,finished:IteratorResult<Row,Layout>|undefined;
    const collect=()=>{while(!cancelled){
     const next=steps.next();
     if(next.done){finished=next;closed=true;break;}
     const key=callbacks.key(next.value);
     if(indices.has(key))throw new Error('Duplicate text layout row key');
     indices.set(key,entries.length);entries.push(callbacks.entry(next.value));count++;stats.rows++;
     if(count>=sliceLimit||clock()-began>=sliceBudget)break;
    }};
    if(options.traceLabel)traceServiceWork(options.traceLabel,collect);else collect();
    const elapsed=clock()-began;stats.turns++;stats.maxMs=Math.max(stats.maxMs,elapsed);options.onSlice?.(elapsed,count);
    if(cancelled)return;
    if(!finished?.done&&preview&&!previewed&&entries.length>=preview.rows){
     previewed=true;progressAt=entries.length;preview.publish({entries:entries.slice(),indices:new Map(indices)});
    }
    if(cancelled)return;
    if(!finished?.done&&progress&&entries.length-progressAt>=progress.rows){
     progressAt=entries.length;progress.publish({entries:entries.slice(),indices:new Map(indices)});
    }
    if(cancelled)return;
    if(finished?.done){callbacks.publish({layout:finished.value,entries,indices});return;}
   }
  }finally{close();}
 })();
 return {done,stats,cancel(){if(cancelled)return;cancelled=true;pending?.cancel();close();}};
}

/** Host frame boundary when available; portable timer for non-host callers.
 * Existing layout callers retain their original host-only default scheduler.
 */
export function yieldWorkTurn():HostOperation<void> {
 const host=(globalThis as {pod?:{capabilities?:()=>string}}).pod;
 if(host?.capabilities&&includesCapability(host.capabilities(),'runtime.timer'))return services.delay(1);
 let timer:ReturnType<typeof setTimeout>,reject:(error:Error)=>void=()=>{};
 const result=new Promise<void>((resolve,fail)=>{reject=fail;timer=setTimeout(resolve,1);});
 return {result,cancel(){clearTimeout(timer);reject(Error('work cancelled'));}};
}

type FrameBudgetHost={frameIdleRemainingMs?:()=>number;requestFramePreparation?:(pending:boolean)=>void};
type FrameGlobals={pod?:FrameBudgetHost;__podPrepareFrame?:()=>void};
const idleTurns=new Set<()=>void>();
let stopIdle:(()=>void)|undefined;
function idleHost(){return (globalThis as FrameGlobals).pod;}
export function framePreparationSlackMs():number{
 const host=idleHost();
 return host?.frameIdleRemainingMs ? Math.max(0,host.frameIdleRemainingMs()-8) : Infinity;
}
export function framePreparationAvailable():boolean{return framePreparationSlackMs()>0;}
function updateIdle(){
 const pending=idleTurns.size>0;
 const host=idleHost();
 if(host?.requestFramePreparation){
  const globals=globalThis as FrameGlobals;
  if(globals.__podPrepareFrame!==drainIdle)globals.__podPrepareFrame=drainIdle;
  host.requestFramePreparation(pending);
 }else if(!pending&&stopIdle){
  const stop=stopIdle;stopIdle=undefined;stop();
 }else if(pending&&!stopIdle){
  if(host?.frameIdleRemainingMs)createRoot(stop=>{
   stopIdle=stop;onFrame(drainIdle,()=>idleTurns.size>0);
  });
  else{
   const timer=setTimeout(()=>{stopIdle=undefined;drainIdle();},1);
   stopIdle=()=>clearTimeout(timer);
  }
 }
}
function drainIdle(){
 if(!framePreparationAvailable())return;
 const next=idleTurns.values().next().value;
 if(next){idleTurns.delete(next);try{next();}finally{updateIdle();}}else updateIdle();
}
/** One bounded task after input and display traversal. The same function may
 * request another slice; a hot input can reuse its existing callback. */
export function requestFramePreparation(work:()=>void){
 if(!idleTurns.has(work)){idleTurns.add(work);updateIdle();}
}
export function cancelFramePreparation(work:()=>void){
 if(idleTurns.delete(work))updateIdle();
}
export function yieldIdleFrame():HostOperation<void>{
 if(!idleHost()?.frameIdleRemainingMs)return yieldWorkTurn();
 let resolve!:()=>void,reject!:(error:Error)=>void;
 const result=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
 requestFramePreparation(resolve);
 return {result,cancel(){if(idleTurns.delete(resolve)){updateIdle();reject(Error("work cancelled"));}}};
}

export * from "./text-lines.ts";

/** Bounded line scanning with the same empty/trailing/mixed-newline behavior as
 * String.split(/\r\n|\n|\r/). The default yields before every 16 KiB piece. */
export async function splitTextLinesAsync(source:string,options:TextLayoutSliceOptions&{chunkUnits?:number}={}):Promise<string[]> {
 let index=0,lines:string[]|undefined;
 const task=prepareTextLayout(splitTextLineSteps(source,options.chunkUnits),{key:()=>index++,entry:()=>undefined,publish:snapshot=>{lines=snapshot.layout;}},{rowLimit:1,yieldTurn:yieldWorkTurn,...options});
 await task.done;if(!lines)throw Error('line split cancelled');return lines;
}
