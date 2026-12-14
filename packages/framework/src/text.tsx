import {__onHostEvent} from "./watch.ts";
import {onFrame} from "@pocketjs/framework/lifecycle";
import {traceServiceWork} from "./service-trace.ts";
import {requestFramePreparation,cancelFramePreparation,framePreparationAvailable,yieldIdleFrame,yieldWorkTurn} from "./text-layout.ts";
import {processMemoryBudgetBytes,onMemoryTrim,memoryPressureLevel} from './memory.ts';
import {createTextureUploader} from './texture-upload.ts';
export {prepareTextLayout,type TextLayoutSnapshot,type TextLayoutSliceOptions,type TextLayoutSliceStats} from "./text-layout.ts";
import {createEffect,createRenderEffect,createMemo,createSignal,onCleanup,untrack,type JSX} from "solid-js";
import {createElement,insertNode,insert,setProp,type NodeMirror} from "@pocketjs/framework/renderer";
import {getOps} from "@pocketjs/framework/host";
import {textRaster,fileChunks,base64ToBytes,hasTextureFileUpload,uploadTextureFile,type TextParagraphLine,type TextFontOptions} from "./services.ts";

const textures=createTextureUploader({uploadFile:uploadTextureFile});
export interface SystemTextLineOptions extends TextFontOptions {fontRevision?:string;text:string;widthPx:number;heightPx:number;baselinePx:number;fontSizePx:number;fontWeight?:number;italic?:boolean;underline?:boolean;strikethrough?:boolean;letterSpacingEm?:number;colorArgb?:number;align?:"left"|"center"|"right";textMotion?:"subpixel"|"static"|"animated";paragraph?:TextParagraphLine}
export type SystemTextFailureStage="raster"|"read"|"upload"|"set-image"|"ready-callback";
export type SystemTextEntryState="pending"|"ready"|"failed";
type LoadStage="queued"|"raster"|"read"|"upload"|"delivery";
interface Listener {
 node:NodeMirror;
 ready:(value:{width:number;height:number;carets:number[]})=>void;
 state:SystemTextEntryState;
 failureStage?:SystemTextFailureStage;
}
interface Entry {
 id:number;key:string;options:SystemTextLineOptions;refs:number;cancelled:boolean;started:boolean;
 handle:number;path?:string;width:number;height:number;carets:number[];listeners:Set<Listener>;
 cache?:TextCacheState;
 stage:LoadStage;loadFailure?:SystemTextFailureStage;succeeded:boolean;
 background:boolean;prefetch?:PrefetchLease;
}
export interface SystemTextCache {close():void;stats():{retained:number;retainedBytes:number;entries:number}}
interface PrefetchLease {bytes:number;hold:()=>()=>void;release:()=>void}
interface TextCacheState {nextParagraphId:number;paragraphs:Map<string,number>;id:number;closed:boolean;maxEntries:number;maxBytes:number;members:Set<Entry>;idle:Set<Entry>;prefetches:Set<PrefetchLease>}
const textCaches=new WeakMap<SystemTextCache,TextCacheState>();let nextCacheId=1;
/** A component-scoped bitmap history; active owners keep their ordinary leases. */
export function createSystemTextCache(options:{maxEntries?:number;maxBytes?:number}={}):SystemTextCache {
 const limited=processMemoryBudgetBytes()>0;
 const maxEntries=options.maxEntries??(limited?8:24),maxBytes=options.maxBytes??(limited?1_000_000:8*1024*1024);
 if(!Number.isSafeInteger(maxEntries)||maxEntries<0||!Number.isSafeInteger(maxBytes)||maxBytes<0)throw new RangeError("Invalid system text cache bounds");
 const state:TextCacheState={nextParagraphId:1,paragraphs:new Map(),id:nextCacheId++,closed:false,maxEntries,maxBytes,members:new Set(),idle:new Set(),prefetches:new Set()};
 const untrim=onMemoryTrim(2,level=>{if(level>0){state.paragraphs.clear();for(const lease of [...state.prefetches])lease.release();for(const entry of [...state.idle])discard(entry);}});
 const cache:SystemTextCache={close(){if(state.closed)return;state.closed=true;untrim();state.paragraphs.clear();for(const lease of [...state.prefetches])lease.release();for(const entry of [...state.idle])discard(entry);},stats(){return {retained:state.idle.size,retainedBytes:[...state.idle].reduce((sum,e)=>sum+e.width*e.height*4,0),entries:state.members.size};}};
 textCaches.set(cache,state);return cache;
}
function discard(entry:Entry):void {
 if(entries.get(entry.key)===entry)entries.delete(entry.key);entry.cache?.idle.delete(entry);entry.cache?.members.delete(entry);entry.cancelled=true;
 if(entry.handle>=0){const handle=entry.handle;entry.handle=-1;try{textures.release(handle);}catch{console.warn("SystemTextLine","free failed");}}
}
function retain(entry:Entry):boolean {
 const cache=entry.cache;if(memoryPressureLevel()>0||!cache||cache.closed||entry.handle<0||!entry.succeeded||cache.maxEntries===0)return false;
 cache.idle.delete(entry);cache.idle.add(entry);
 trimIdle(cache);
 return !entry.cancelled;
}
function trimIdle(cache:TextCacheState,extraEntries=0,extraBytes=0):boolean {
 const reserved=[...cache.prefetches].reduce((sum,p)=>sum+p.bytes,0)+extraBytes;
 if(cache.prefetches.size+extraEntries>cache.maxEntries||reserved>cache.maxBytes)return false;
 let bytes=[...cache.idle].reduce((sum,e)=>sum+e.width*e.height*4,0)+reserved;
 while(cache.idle.size&&(cache.idle.size+cache.prefetches.size+extraEntries>cache.maxEntries||bytes>cache.maxBytes)){
  const oldest=cache.idle.values().next().value!;bytes-=oldest.width*oldest.height*4;discard(oldest);
 }
 return cache.idle.size+cache.prefetches.size+extraEntries<=cache.maxEntries&&bytes<=cache.maxBytes;
}
const entries=new Map<string,Entry>(),queue:Entry[]=[];let active=0,activeBackground=0,nextEntryId=1;
let succeededTotal=0,failedTotal=0,deliveredTotal=0;
const failuresByStage:Record<SystemTextFailureStage,number>={raster:0,read:0,upload:0,"set-image":0,"ready-callback":0};
const remove=async(path:string|undefined)=>{if(path)await fileChunks.remove(path).catch(()=>{});};

function entryState(entry:Entry):SystemTextEntryState {
 if(entry.loadFailure)return "failed";
 let pending=entry.handle<0;
 for(const listener of entry.listeners){if(listener.state==="failed")return "failed";if(listener.state!=="ready")pending=true;}
 return pending?"pending":"ready";
}
function countSuccess(entry:Entry):void {
 if(!entry.cancelled&&!entry.succeeded&&entry.refs>0&&entryState(entry)==="ready"){
  entry.succeeded=true;succeededTotal++;
 }
}
function countFailure(stage:SystemTextFailureStage):void {
 failedTotal++;failuresByStage[stage]++;
 // Host errors can include the input text or a private file path. The public
 // diagnostic and warning report only the operation stage.
 console.warn("SystemTextLine",stage,"failed");
}
function deliver(entry:Entry,listener:Listener):void {
 if(entry.cancelled||!entry.listeners.has(listener)||listener.state!=="pending")return;
 let stage:SystemTextFailureStage="set-image";
 try{
  getOps().setImage(listener.node.id,entry.handle);
  if(entry.cancelled||!entry.listeners.has(listener))return;
  stage="ready-callback";
  listener.ready({width:entry.width,height:entry.height,carets:entry.carets});
  if(entry.cancelled||!entry.listeners.has(listener))return;
  listener.state="ready";deliveredTotal++;
 }catch{
  if(entry.cancelled||!entry.listeners.has(listener))return;
  listener.state="failed";listener.failureStage=stage;countFailure(stage);
 }
 countSuccess(entry);
}
async function load(entry:Entry){
 let stage:SystemTextFailureStage="raster";
 try{
  // Keep delivery alive after release: the host may already have created its file.
  // At most two jobs run; their late results are drained and removed without upload.
  const operation=textRaster.line(entry.options,hasTextureFileUpload());
  const result=await operation.result;entry.path=result.path;if(entry.cancelled)return;
  if(!Number.isInteger(result.width)||!Number.isInteger(result.height)||result.width<1||result.width>512||result.height<1||result.height>512||(result.width&(result.width-1))||(result.height&(result.height-1)))throw new Error("Invalid system text texture size");
  if(result.carets.length!==entry.options.text.length+1||!result.carets.every(Number.isFinite))throw new Error("Invalid system text caret positions");
  const format=result.psm??3;
  if(format!==3&&format!==5)throw new Error("Unexpected system text format");
  let handle:number;
  if(hasTextureFileUpload()){
   entry.stage="upload";stage="upload";
   // The supporting host consumes this exact temporary path on every outcome.
   handle=textures.uploadFile(result.path,result.width,result.height,{
    take:()=>{entry.path=undefined;},unavailable:()=>{entry.path=result.path;}
   },format)??-1;
  }else{
   entry.stage="read";stage="read";
   const pixels=result.width*result.height;
   let bytes=new Uint8Array(format===5?1024+pixels:pixels*4),offset=0;
   while(offset<bytes.length){
    const part=await fileChunks.read(result.path,offset,Math.min(262144,bytes.length-offset));if(entry.cancelled)return;
    const chunk=base64ToBytes(part.dataBase64);if(!chunk.length||chunk.length>bytes.length-offset||part.size!==bytes.length)throw new Error("Incomplete system text pixels");bytes.set(chunk,offset);offset+=chunk.length;
   }
   if(entry.cancelled)return;
   entry.stage="upload";stage="upload";
   // A file host can go away while its request is in flight. The portable
   // path still uploads plain RGBA, with no rounding of low-coverage pixels.
   if(format===5){
    const rgba=new Uint8Array(4*pixels);
    for(let i=0;i<pixels;i++){
     const src=bytes[1024+i]!*4,dst=4*i;
     rgba[dst]=bytes[src]!;rgba[dst+1]=bytes[src+1]!;rgba[dst+2]=bytes[src+2]!;rgba[dst+3]=bytes[src+3]!;
    }
    bytes=rgba;
   }
   handle=textures.uploadRgba(bytes,result.width,result.height);
  }
  if(!Number.isInteger(handle)||handle<0)throw new Error("System text texture upload failed");
  // A synchronous host callback can release the last subscriber during upload.
  if(entry.cancelled){textures.release(handle);return;}
  entry.handle=handle;entry.width=result.width;entry.height=result.height;entry.carets=result.carets;
  entry.stage="delivery";
  // One failed consumer must not prevent delivery to other current consumers.
  for(const listener of entry.listeners)deliver(entry,listener);
  countSuccess(entry);
 }catch{if(!entry.cancelled){entry.loadFailure=stage;countFailure(stage);}}
 finally{try{await remove(entry.path);}finally{entry.path=undefined;entry.prefetch?.release();}}
}
function pump(){
 for(let i=queue.length-1;i>=0;i--)if(queue[i]!.cancelled)queue.splice(i,1);
 while(active<2&&queue.length){
  let index=queue.findIndex(entry=>!entry.background);
  if(index<0){if(activeBackground)return;index=0;}
  const entry=queue.splice(index,1)[0]!,background=entry.background;entry.started=true;entry.stage="raster";active++;if(background)activeBackground++;
  void load(entry).finally(()=>{active--;if(background)activeBackground--;pump();});
 }
}
function lineKey(options:SystemTextLineOptions,owner?:SystemTextCache):string {
 const cache=owner?textCaches.get(owner):undefined;
 if(!cache||!options.paragraph)return JSON.stringify(options);
 const input=options.paragraph as TextParagraphLine&{toJSON?:()=>TextParagraphLine};
 const paragraph=typeof input.toJSON==='function'?input.toJSON():input;
 let id=cache.paragraphs.get(paragraph.text);
 if(id===undefined){id=cache.nextParagraphId++;cache.paragraphs.set(paragraph.text,id);if(cache.paragraphs.size>32)cache.paragraphs.delete(cache.paragraphs.keys().next().value!);}
 return JSON.stringify({...options,paragraph:{...paragraph,text:id}});
}
function newEntry(options:SystemTextLineOptions,key:string,cache:TextCacheState|undefined,background:boolean):Entry {
 const entry:Entry={id:nextEntryId++,key,options,refs:0,cancelled:false,started:false,handle:-1,width:0,height:0,carets:[],listeners:new Set(),stage:"queued",succeeded:false,cache,background};
 entries.set(key,entry);cache?.members.add(entry);queue.push(entry);return entry;
}
/** Best-effort adjacent-content preparation. One background job leaves a slot
 * for visible text. Pending reservations and ready history share the cache's
 * byte/entry limits. Cancel drains late files without publishing an image. */
export function prefetchSystemTextLines(options:readonly SystemTextLineOptions[],owner:SystemTextCache):()=>void {
 const cache=textCaches.get(owner);if(!cache||cache.closed)throw new Error("System text cache is closed");
 if(memoryPressureLevel()>0)return ()=>{};
 const releases:(()=>void)[]=[];
 for(const input of options){
  const key="cache:"+cache.id+":"+lineKey(input,owner),known=entries.get(key);
  if(known){
   if(cache.idle.delete(known))cache.idle.add(known);
   if(known.prefetch)releases.push(known.prefetch.hold());
   continue;
  }
  if(!Number.isInteger(input.widthPx)||!Number.isInteger(input.heightPx)||input.widthPx<1||input.heightPx<1||input.widthPx>512||input.heightPx>512)continue;
  const extent=(n:number)=>2**Math.ceil(Math.log2(n)),bytes=extent(input.widthPx)*extent(input.heightPx)*4;
  if(bytes>cache.maxBytes||!trimIdle(cache,1,bytes))continue;
  const entry=newEntry({...input},key,cache,true);entry.refs++;
  let released=false,owners=0;
  const lease:PrefetchLease={
   bytes,
   hold(){
    owners++;
    let holding=true;
    return ()=>{
     if(!holding)return;
     holding=false;
     if(--owners===0)lease.release();
    };
   },
   release(){
    if(released)return;released=true;cache.prefetches.delete(lease);entry.prefetch=undefined;
    if(--entry.refs===0&&!retain(entry))discard(entry);
   },
  };
  entry.prefetch=lease;cache.prefetches.add(lease);releases.push(lease.hold());
 }
 pump();return()=>{for(const release of releases)release();pump();};
}
/** Give the visible effect first claim on the queue. Keep old leases through
 * the same update so that a visible line can adopt an in-flight texture. */
export function createSystemTextPrefetch(read: () => (()=>readonly SystemTextLineOptions[]) | readonly SystemTextLineOptions[] | undefined, owner: SystemTextCache): void {
 let release:(()=>void)|undefined;
 onCleanup(()=>{release?.();release=undefined;});
 createEffect(() => {
  const lines = read();
  if(!lines){release?.();release=undefined;return;}
  let current=true;
  const prepare=()=>{
   if(!current)return;
   const previous=release;
   release=prefetchSystemTextLines(typeof lines==='function'?lines():lines,owner);
   previous?.();
  };
  const turn=typeof lines==='function'?yieldWorkTurn():undefined;
  if(turn)void turn.result.then(prepare,()=>{});
  else void Promise.resolve().then(prepare);
  onCleanup(()=>{current=false;turn?.cancel();});
 });
}

export function bindSystemTextLine(options:SystemTextLineOptions,node:NodeMirror,ready:(value:{width:number;height:number;carets:number[]})=>void,cache?:SystemTextCache):()=>void{
 return bindSystemTextLineKey(options,node,ready,lineKey(options,cache),cache);
}
function bindSystemTextLineKey(options:SystemTextLineOptions,node:NodeMirror,ready:(value:{width:number;height:number;carets:number[]})=>void,key:string,owner?:SystemTextCache):()=>void{
 const cache=owner?textCaches.get(owner):undefined;if(owner&&(!cache||cache.closed))throw new Error("System text cache is closed");
 if(cache)key="cache:"+cache.id+":"+key;
 let entry=entries.get(key);
 if(!entry)entry=newEntry(options,key,cache,false);
 entry.background=false;entry.cache?.idle.delete(entry);entry.refs++;
 const listener:Listener={node,ready,state:"pending"};entry.listeners.add(listener);
 if(entry.handle>=0)deliver(entry,listener);pump();
 let released=false;
 return()=>{
  if(released)return;released=true;
  entry!.listeners.delete(listener);
  // Detach errors cannot strand a reference or turn cancellation into failure.
  try{getOps().setImage(node.id,-1);}catch{console.warn("SystemTextLine","detach failed");}
  if(--entry!.refs>0){countSuccess(entry!);return;}
  if(!retain(entry!))discard(entry!);
 };
}
/** System-shaped text rendered inside the application's retained scene, with a bounded texture lifecycle. */
export function SystemTextLine(props:{options:SystemTextLineOptions;pixelScale:number;top?:number;cache?:SystemTextCache;fallback?:JSX.Element;renderFallback?:(visible:()=>boolean)=>JSX.Element;onCarets?:(carets:number[]|undefined)=>void}){
 // The line owns its clipping and optional native fallback. A specialized
 // fallback can consume visibility directly, avoiding a redundant native View.
 const root=createElement("view");
 const [texture,setTexture]=createSignal<{width:number;height:number}>();
 setProp(root,"accessibilityRole","text");
 let fallback:NodeMirror|undefined;
 if(props.renderFallback)insert(root,()=>props.renderFallback!(()=>!texture()));
 else {
  fallback=createElement("view");setProp(fallback,"accessibilityHidden",true);setProp(fallback,"class","absolute inset-0");
  insertNode(root,fallback);insert(fallback,()=>props.fallback);
 }
 const node=createElement("image");setProp(node,"accessibilityHidden",true);setProp(node,"class","absolute left-[0] top-[0]");insertNode(root,node);
 const requestKey=createMemo(()=>lineKey(props.options,props.cache));
 createEffect(()=>{
  const key=requestKey(),scale=props.pixelScale,options=untrack(()=>({...props.options})),onCarets=props.onCarets,cache=props.cache;
  setTexture(undefined);onCarets?.(undefined);
  const release=bindSystemTextLineKey(options,node,value=>{setTexture(value);onCarets?.(value.carets.map(x=>x/scale));},key,cache);
  onCleanup(()=>{release();onCarets?.(undefined);});
 });
 let rootStyle:Record<string,number>|undefined,imageStyle:Record<string,number>|undefined,fallbackStyle:Record<string,number>|undefined;
 let label:string|undefined;
 createRenderEffect(()=>{
  // A recycled row usually changes only its label. Reapplying its class
  // still invalidates the native tree even when the style ID is identical.
  const options=props.options,scale=props.pixelScale,top=props.top;
  if(label!==options.text){label=options.text;setProp(root,"accessibilityLabel",label);}
  if(!rootStyle||(rootStyle.insetT===undefined)!==(top===undefined))
   setProp(root,"class",top===undefined?"relative overflow-hidden":"absolute left-[0] overflow-hidden");
  const width=options.widthPx/scale,height=options.heightPx/scale;
  if(rootStyle&&rootStyle.width===width&&rootStyle.height===height&&rootStyle.insetT===top)return;
  const style:Record<string,number>={width,height};if(top!==undefined)style.insetT=top;
  setProp(root,"style",style,rootStyle);rootStyle=style;
 });
 createRenderEffect(()=>{
  const value=texture(),options=props.options,scale=props.pixelScale;
  const opacity=value?1:0;
  if(fallback&&fallbackStyle?.opacity!==1-opacity){const hidden={opacity:1-opacity};setProp(fallback,"style",hidden,fallbackStyle);fallbackStyle=hidden;}
  const width=(value?.width??options.widthPx)/scale,height=(value?.height??options.heightPx)/scale;
  if(imageStyle&&imageStyle.width===width&&imageStyle.height===height&&imageStyle.opacity===opacity)return;
  const style={width,height,opacity};
  setProp(node,"style",style,imageStyle);imageStyle=style;
 });
 return root as unknown as JSX.Element;
}
/** Numeric-only ownership, computed on demand without walking status listeners. */
export function systemTextMemoryStats() {
 let refs=0,listeners=0,textures=0,textureBytes=0,utf16Units=0,paragraphUtf16Units=0,keyUtf16Units=0,caretUnits=0;
 for(const entry of entries.values()){
  refs+=entry.refs;listeners+=entry.listeners.size;utf16Units+=entry.options.text.length;
  paragraphUtf16Units+=entry.options.paragraph?.text.length??0;keyUtf16Units+=entry.key.length;caretUnits+=entry.carets.length;
  if(entry.handle>=0){textures++;textureBytes+=entry.width*entry.height*4;}
 }
 return {...systemTextResourceCounts(),queueSlots:queue.length,refs,listeners,textures,textureBytes,utf16Units,paragraphUtf16Units,keyUtf16Units,caretUnits};
}

export const systemTextResourceCounts=()=>({active,queued:queue.filter(value=>!value.cancelled).length,cached:entries.size});

export interface SystemTextEntryStatus {
 readonly id:number;
 readonly status:SystemTextEntryState;
 readonly stage:LoadStage|"ready"|"failed";
 readonly refs:number;
 readonly uploaded:boolean;
 readonly readyListeners:number;
 readonly pendingListeners:number;
 readonly failedListeners:number;
 readonly failureStages:readonly SystemTextFailureStage[];
}
export interface SystemTextResourceStatus {
 readonly active:number;readonly queued:number;readonly cached:number;
 readonly pending:number;readonly ready:number;readonly failed:number;
 readonly totals:Readonly<{
  /** Cache entries that have reached ready at least once in this JS runtime. */
  succeeded:number;
  /** Non-cancelled failed operations, including individual listener delivery. */
  failed:number;
  /** Successful setImage and ready-callback pairs for current-at-delivery listeners. */
  delivered:number;
  failuresByStage:Readonly<Record<SystemTextFailureStage,number>>;
 }>;
 readonly entries:readonly SystemTextEntryStatus[];
}
/** A new, deeply frozen diagnostic snapshot without text, keys or file paths.
 * Ready means uploaded and successfully delivered to every current listener;
 * active/queued reaching zero alone cannot distinguish success from fallback.
 * Totals are monotonic for this JS runtime; cancellation is not a failure.
 */
export function systemTextResourceStatus():SystemTextResourceStatus {
 let pending=0,ready=0,failed=0;
 const current:SystemTextEntryStatus[]=[];
 for(const entry of entries.values()){
  const status=entryState(entry);
  if(status==="pending")pending++;else if(status==="ready")ready++;else failed++;
  let readyListeners=0,pendingListeners=0,failedListeners=0;
  const stages=new Set<SystemTextFailureStage>();if(entry.loadFailure)stages.add(entry.loadFailure);
  for(const listener of entry.listeners){
   if(listener.state==="ready")readyListeners++;else if(listener.state==="failed")failedListeners++;else pendingListeners++;
   if(listener.failureStage)stages.add(listener.failureStage);
  }
  current.push(Object.freeze({id:entry.id,status,stage:status==="pending"?entry.stage:status,refs:entry.refs,uploaded:entry.handle>=0,
   readyListeners,pendingListeners,failedListeners,failureStages:Object.freeze([...stages])}));
 }
 return Object.freeze({...systemTextResourceCounts(),pending,ready,failed,
  totals:Object.freeze({succeeded:succeededTotal,failed:failedTotal,delivered:deliveredTotal,failuresByStage:Object.freeze({...failuresByStage})}),
  entries:Object.freeze(current)});
}

export interface RasterTextLayer {bufferId?:number;handle:number;width:number;height:number;label:string}
export interface RasterLayerLayout {
 pagerBackground?:number;
 widthPx:number;heightPx:number;lines:(SystemTextLineOptions & {x:number;y:number})[];
}

/** Desired immutable layouts share a bounded GPU warm set across owners. */
let nextRasterBuffer=1;
const rasterWarmOwners=new Map<object,number[]>();
export function createRasterTextLayers<T extends object>(pages:()=>readonly T[],layout:(page:T)=>RasterLayerLayout|undefined,compositor?:()=>boolean){
 const cache=new Map<T,RasterTextLayer|null>();
 const failed=new Set<T>();
 const waiting=new Map<T,number>();
 const [pendingWarm,setPendingWarm]=createSignal(false);
 const gpu=(globalThis as {pod?:{textureWarmed?:(handle:number)=>boolean}}).pod;
 if(gpu?.textureWarmed)onFrame(()=>{
  const now=Date.now();let changed=false;
  for(const [page,until] of waiting){
   const layer=cache.get(page);
   // A suspended or software surface can still draw the ordinary texture.
   if(!layer||gpu.textureWarmed!(layer.handle)||now>=until){waiting.delete(page);changed=true;}
  }
  if(changed){setPendingWarm(waiting.size>0);publish(v=>v+1);}
 },pendingWarm);
 const targets=createMemo(()=>hasTextureFileUpload()?pages():[],undefined,{
  equals:(previous,next)=>!!previous&&previous.length===next.length&&previous.every((item,index)=>item===next[index]),
 });
 const [revision,publish]=createSignal(0);
 let desired:readonly T[]=[],closed=false;
 const bufferIds=new WeakMap<T,number>();
 function keyFor(page:T){
  if(!compositor?.())return;
  let key=bufferIds.get(page);
  if(key===undefined){key=nextRasterBuffer++;bufferIds.set(page,key);}
  return key;
 }
 const running=new Set<T>();
 const waits=new Set<ReturnType<typeof yieldIdleFrame>>();
 const capacity=gpu?.textureWarmed?2:1;
 let lastHint="";
 function hint(){
  const handles=desired.flatMap(page=>{const layer=cache.get(page);return layer?[layer.handle]:[];}).slice(0,5).sort((a,b)=>a-b);
  const key=handles.join(",");
  if(key===lastHint)return;
  lastHint=key;
  if(handles.length)rasterWarmOwners.set(cache,handles);else rasterWarmOwners.delete(cache);
  const combined=Array.from(rasterWarmOwners.values()).flat().slice(-10);
  (globalThis as {pod?:{emit?:(message:string)=>void}}).pod?.emit?.(JSON.stringify({t:"render.warmTextures",handles:combined}));
 }
 function schedule(){
  if(!closed&&running.size<capacity&&desired.some(page=>!cache.has(page)&&!running.has(page)))
   requestFramePreparation(startOne);
 }
 function startOne(){
  if(closed||running.size>=capacity)return;
  const page=desired.find(item=>!cache.has(item)&&!running.has(item));
  if(!page)return;
  running.add(page);cache.set(page,null);
  void prepare(page);schedule();
 }
 async function prepare(page:T){
  let path:string|undefined;
  try{
   const geometry=traceServiceWork("text.layerGeometry",()=>layout(page));
   if(!geometry)return;
   const result=await textRaster.layer(geometry.widthPx,geometry.heightPx,geometry.lines,geometry.pagerBackground,geometry.pagerBackground===undefined?undefined:keyFor(page)).result;
   path=result.path;
   while(!closed&&desired.includes(page)&&!framePreparationAvailable()){
    const wait=yieldIdleFrame();waits.add(wait);
    try{await wait.result;}finally{waits.delete(wait);}
   }
   if(closed||!desired.includes(page))return;
   const handle=traceServiceWork("text.layerUpload",()=>textures.uploadFile(result.path,result.width,result.height,{
    take:()=>{path=undefined;},unavailable:()=>{path=result.path;}
   },result.psm??3));
   if(handle!==null&&handle>=0){
    cache.set(page,{handle,bufferId:result.bufferId,width:result.width,height:result.height,label:geometry.lines.map(line=>line.text).join("\n")});
    if(gpu?.textureWarmed){waiting.set(page,Date.now()+400);setPendingWarm(true);}
    hint();publish(v=>v+1);
   }
  }catch{/* Unsupported raster or texture formats use the ordinary scene. */}
  finally{
   if(!closed&&desired.includes(page)&&!cache.get(page)){
    cache.set(page,null);failed.add(page);publish(v=>v+1);
   }
   await remove(path);running.delete(page);
   // A late result can arrive while another page is already rasterizing.
   // Non-Android hosts need no extra frame to submit their next raster.
   if(!gpu?.textureWarmed&&!closed)startOne();else schedule();
  }
 }
 createEffect(()=>{
  desired=targets();
  for(const [page,value] of cache)if(!desired.includes(page)){
   cache.delete(page);waiting.delete(page);setPendingWarm(waiting.size>0);failed.delete(page);if(value)textures.release(value.handle);
  }
  hint();schedule();
 });
 onCleanup(()=>{
  closed=true;cancelFramePreparation(startOne);
  for(const wait of waits)wait.cancel();
  desired=[];hint();for(const layer of cache.values())if(layer)textures.release(layer.handle);cache.clear();
 });
 return {
  get(page:T){revision();return waiting.has(page)?undefined:cache.get(page)??undefined;},
  bufferId(page:T){return keyFor(page);},
  registered(page:T){revision();return cache.get(page)??undefined;},
  useRegistered(page:T){
   if(cache.get(page)&&waiting.delete(page)){setPendingWarm(waiting.size>0);publish(v=>v+1);}
  },
  preparing(page:T){revision();return targets().includes(page)&&!failed.has(page)&&(!cache.get(page)||waiting.has(page));},
 };
}

/** The native host can present the neighboring texture without a scene image. */
export function hasNativeRasterPager():boolean {
 return (globalThis as {pod?:{nativeRasterPager?:boolean}}).pod?.nativeRasterPager===true;
}

let nextPagerOwner=1;
export interface RasterPagerRegion {
 ring?:{acknowledgedInput?:number;settled?:boolean;scope:number;center:number;buffers:readonly number[];x:number};
 current?:RasterTextLayer; previous?:RasterTextLayer; next?:RasterTextLayer;
 width:number;scale:number;left:number;right:number;top:number;bottom:number;y:number;canHold?:boolean;tapZones?:readonly [number,number,number,number];
}
/** The Android host shifts pinned draw commands, preserving surrounding chrome.
 * Other hosts continue to use the ordinary gesture recognizer. */
export function createRasterPager(region:()=>RasterPagerRegion|undefined,turn:(direction:1|-1,composited?:boolean,input?:number)=>void,hold?: (y:number)=>void){
 const pod=(globalThis as {pod?:{emit?:(s:string)=>void}}).pod;
 if(!pod?.emit)return;
 const owner=nextPagerOwner++;
 let enabled=false,last="";
 const disable=()=>{
  if(enabled)pod.emit!(JSON.stringify({t:"render.rasterPager",owner}));
  enabled=false;last="";
 };
 createEffect(()=>{
  const r=region();
  if(!r){disable();return;}
  const message=JSON.stringify({t:"render.rasterPager",owner,ring:r.ring,current:r.current?.handle??-1,previous:r.previous?.handle??-1,next:r.next?.handle??-1,
   width:r.width,scale:r.scale,left:r.left,right:r.right,top:r.top,bottom:r.bottom,y:r.y,tapZones:r.tapZones,hold:!!hold&&r.canHold!==false});
  if(message!==last){last=message;enabled=true;pod.emit!(message);}
 });
 const stop=__onHostEvent(e=>{
  if(e.t!=="render.slideResult"||e.owner!==owner||!enabled)return;
  if(e.held===true && typeof e.y==="number")hold?.(e.y);
  else if(e.direction===1||e.direction===-1)turn(e.direction,e.composited===true,typeof e.input==="number"?e.input:0);
 });
 onCleanup(()=>{stop();disable();});
}
export function RasterTextLayerImage(props:{layer:RasterTextLayer;scale:number;translateX?:number;visible?:boolean;hiddenFromAccessibility?:boolean}){
 const node=createElement("image");setProp(node,"class","absolute left-[0] top-[0]");
 if(!props.hiddenFromAccessibility)setProp(node,"accessibilityRole","text");
 let width=0,height=0,translation=NaN,opacity=-1;
 createRenderEffect(()=>{
  const layer=props.layer,w=layer.width/props.scale,h=layer.height/props.scale;
  const x=props.translateX??0;
  const alpha=props.visible===false?0:1;
  if(w!==width||h!==height||x!==translation||opacity!==alpha){
   width=w;height=h;translation=x;opacity=alpha;
   setProp(node,"style",{width,height,translateX:x,opacity});
  }
 });
 createRenderEffect(()=>{
  const layer=props.layer;
  if(!props.hiddenFromAccessibility)setProp(node,"accessibilityLabel",layer.label);
  getOps().setImage(node.id,layer.handle);
 });
 return node as unknown as JSX.Element;
}
