import {expect,mock,test} from 'bun:test';
import {createRoot,createRenderEffect,createSignal} from 'solid-js';
type Node={id:number;tag:string;props:Record<string,any>;children:unknown[]};let next=0;
const writes:{target:Node;key:string}[]=[];
const node=(tag:string):Node=>({id:++next,tag,props:{},children:[]});
mock.module('@pocketjs/framework/renderer',()=>({
 createElement:node,insertNode:(parent:Node,child:Node)=>parent.children.push(child),
 insert:(parent:Node,read:()=>unknown)=>createRenderEffect(()=>{parent.children=[read()];}),
 setProp:(target:Node,key:string,value:unknown)=>{writes.push({target,key});target.props[key]=value;}
}));
const images:[number,number][]=[],freed:number[]=[],files:string[]=[];
mock.module('@pocketjs/framework/host',()=>({getOps:()=>({setImage:(id:number,handle:number)=>images.push([id,handle]),freeTexture:(id:number)=>freed.push(id)})}));
const hostEvents=new Set<(event:Record<string,unknown>)=>void>();
mock.module('../src/watch.ts',()=>({__onHostEvent:(callback:(event:Record<string,unknown>)=>void)=>{
 hostEvents.add(callback);return ()=>hostEvents.delete(callback);
}}));
const layers:{resolve:(value:any)=>void}[]=[];
const requests:{options:any;resolve:(value:any)=>void}[]=[];let texture=700;
mock.module('../src/services.ts',()=>({
 textRaster:{layer:()=>{let resolve!:(value:any)=>void;const result=new Promise(yes=>resolve=yes);layers.push({resolve});return {result,cancel(){}};},line:(options:any)=>{let resolve!:(value:any)=>void;const result=new Promise<any>(yes=>resolve=yes);requests.push({options,resolve});return {result,cancel(){}};}},
 fileChunks:{remove:async(path:string)=>{files.push(path);}},base64ToBytes:()=>{throw Error('file upload must avoid pixel bytes');},
 hasTextureFileUpload:()=>true,uploadTextureFile:()=>texture++
}));
const {SystemTextLine,createRasterPager,createRasterTextLayers,createSystemTextCache,prefetchSystemTextLines,systemTextResourceCounts,systemTextMemoryStats}=await import('../src/text.tsx');
const settle=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
test('fixed text scene preserves clipping, fallback, carets, raster identity and final ownership',async()=>{
 let dispose!:()=>void,root!:Node;const caretEvents:any[]=[];
 const initial={text:'中文',widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18,colorArgb:0xff112233};
 const [options,setOptions]=createSignal(initial),fallback=node('fallback');
 createRoot(stop=>{dispose=stop;root=SystemTextLine({get options(){return options();},pixelScale:2,fallback:fallback as any,onCarets:value=>caretEvents.push(value)}) as unknown as Node;});
 expect(root.tag).toBe('view');expect(root.props).toMatchObject({class:'relative overflow-hidden',accessibilityRole:'text',accessibilityLabel:'中文',style:{width:20,height:12}});
 const hidden=root.children[0] as Node,image=root.children[1] as Node;
 expect(hidden.props).toMatchObject({class:'absolute inset-0',accessibilityHidden:true,style:{opacity:1}});expect(hidden.children).toEqual([fallback]);
 expect(image.props).toMatchObject({class:'absolute left-[0] top-[0]',accessibilityHidden:true,style:{width:20,height:12,opacity:0}});
 expect(requests).toHaveLength(1);requests[0].resolve({path:'text/one',width:64,height:32,carets:[0,18,36]});await settle();
 expect(image.props.style).toEqual({width:32,height:16,opacity:1});expect(hidden.props.style).toEqual({opacity:0});expect(root.props.style).toEqual({width:20,height:12});expect(caretEvents.at(-1)).toEqual([0,9,18]);
 setOptions({...initial});await settle();expect(requests).toHaveLength(1);expect(freed).toEqual([]);
 setOptions({...initial,text:'文字'});await settle();expect(requests).toHaveLength(2);expect(freed).toEqual([700]);expect(root.props.accessibilityLabel).toBe('文字');expect(hidden.props.style.opacity).toBe(1);
 requests[1].resolve({path:'text/two',width:64,height:32,carets:[0,20,40]});await settle();expect(caretEvents.at(-1)).toEqual([0,10,20]);
 dispose();await settle();expect(freed).toEqual([700,701]);expect(images.at(-1)).toEqual([image.id,-1]);expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});


test('direct fallback keeps identical pixel geometry while top changes do not rerasterize',async()=>{
 let dispose!:()=>void,root!:Node,paint!:Node;const [top,setTop]=createSignal(6);
 const options={text:'字',widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18};const before=requests.length;
 createRoot(stop=>{dispose=stop;root=SystemTextLine({options,pixelScale:2,get top(){return top();},renderFallback:visible=>{paint=node('fallback');paint.props.accessibilityHidden=true;createRenderEffect(()=>paint.props.style={opacity:visible()?1:0});return paint as any;}}) as unknown as Node;});
 expect(root.props.class).toBe('absolute left-[0] overflow-hidden');expect(root.props.style).toEqual({width:20,height:12,insetT:6});expect(root.children).toHaveLength(2);expect(root.children[0]).toBe(paint);expect(paint.props.style.opacity).toBe(1);
 setTop(8);expect(root.props.style.insetT).toBe(8);expect(requests).toHaveLength(before+1);
 requests.at(-1)!.resolve({path:'text/compact',width:64,height:32,carets:[0,18]});await settle();
 expect(paint.props.style.opacity).toBe(0);expect((root.children[1] as Node).props.style).toEqual({width:32,height:16,opacity:1});expect(root.props.style).toEqual({width:20,height:12,insetT:8});
 dispose();await settle();expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});


test('scoped bitmap history reuses released pixels, obeys both limits and closes every lease',async()=>{
 const cache=createSystemTextCache({maxEntries:1,maxBytes:8192});let dispose!:()=>void;
 const mount=(text:string)=>createRoot(stop=>{dispose=stop;return SystemTextLine({options:{text,widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18},pixelScale:2,cache});});
 let before=requests.length;mount('一');requests[before].resolve({path:'text/cache-one',width:64,height:32,carets:[0,18]});await settle();const firstHandle=images.at(-1)![1];dispose();await settle();
 expect(cache.stats()).toEqual({retained:1,retainedBytes:8192,entries:1});expect(freed).not.toContain(firstHandle);
 before=requests.length;mount('一');await settle();expect(requests).toHaveLength(before);expect(images.at(-1)![1]).toBe(firstHandle);dispose();await settle();
 mount('二');requests[before].resolve({path:'text/cache-two',width:64,height:32,carets:[0,18]});await settle();dispose();await settle();expect(freed).toContain(firstHandle);expect(cache.stats().retained).toBe(1);
 cache.close();cache.close();expect(cache.stats()).toEqual({retained:0,retainedBytes:0,entries:0});expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
 const tiny=createSystemTextCache({maxEntries:8,maxBytes:4});before=requests.length;createRoot(stop=>{dispose=stop;SystemTextLine({options:{text:'小',widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18},pixelScale:2,cache:tiny});});requests[before].resolve({path:'text/cache-tiny',width:64,height:32,carets:[0,18]});await settle();dispose();await settle();expect(tiny.stats().retained).toBe(0);tiny.close();
});

test('adjacent text preparation publishes identical pixels and keeps a slot for visible work',async()=>{
 const cache=createSystemTextCache({maxEntries:4,maxBytes:32768}),before=requests.length;
 const options=(text:string)=>({text,widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18,fontRevision:'revision-a'});
 const cancel=prefetchSystemTextLines([options('前'),options('后'),options('急')],cache);
 expect(requests.slice(before).map(r=>r.options.text)).toEqual(['前']);
 let dispose!:()=>void,root!:Node;
 createRoot(stop=>{dispose=stop;root=SystemTextLine({options:options('急'),pixelScale:2,cache}) as unknown as Node;});
 expect(requests.slice(before).map(r=>r.options.text)).toEqual(['前','急']);
 requests[before+1]!.resolve({path:'text/urgent',width:64,height:32,carets:[0,18]});await settle();
 const handle=images.at(-1)![1];expect(handle).toBeGreaterThanOrEqual(0);
 expect((root.children[1] as Node).props.style).toEqual({width:32,height:16,opacity:1});
 cancel();requests[before]!.resolve({path:'text/cancelled-prefetch',width:64,height:32,carets:[0,18]});await settle();
 expect(requests).toHaveLength(before+2);expect(files).toContain('text/cancelled-prefetch');
 cache.close();expect(freed).not.toContain(handle);dispose();await settle();expect(freed).toContain(handle);
 expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});

test('completed adjacent lines are reused without a second raster, upload or caret change',async()=>{
 const cache=createSystemTextCache({maxEntries:2,maxBytes:16384}),before=requests.length;
 const a={text:'甲',widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18,colorArgb:0xff123456},b={...a,text:'乙'};
 const cancel=prefetchSystemTextLines([a,b],cache);
 requests[before]!.resolve({path:'text/prefetch-a',width:64,height:32,carets:[0,18]});await settle();
 requests[before+1]!.resolve({path:'text/prefetch-b',width:64,height:32,carets:[0,19]});await settle();
 expect(cache.stats()).toEqual({retained:2,retainedBytes:16384,entries:2});cancel();
 let dispose!:()=>void;const carets:unknown[]=[];const uploads=texture;
 createRoot(stop=>{dispose=stop;SystemTextLine({options:a,pixelScale:2,cache,onCarets:value=>carets.push(value)});});
 expect(requests).toHaveLength(before+2);expect(texture).toBe(uploads);expect(carets.at(-1)).toEqual([0,9]);
 dispose();cache.close();await settle();expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});

test('prefetch reservations obey the shared byte limit and closing cancels late outputs',async()=>{
 const cache=createSystemTextCache({maxEntries:5,maxBytes:8192}),before=requests.length,uploads=texture;
 const a={text:'甲',widthPx:40,heightPx:24,baselinePx:18,fontSizePx:18};
 prefetchSystemTextLines([a,{...a,text:'乙'},{...a,text:'丙'}],cache);
 expect(requests).toHaveLength(before+1);expect(systemTextResourceCounts()).toEqual({active:1,queued:0,cached:1});
 cache.close();cache.close();requests[before]!.resolve({path:'text/closed-prefetch',width:64,height:32,carets:[0,18]});await settle();
 expect(texture).toBe(uploads);expect(files).toContain('text/closed-prefetch');expect(cache.stats().entries).toBe(0);
 expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});

test('declared budget bounds text history and does not duplicate whole-paragraph cache keys',async()=>{
 const previous=(globalThis as any).pod;(globalThis as any).pod={memoryBudgetBytes:()=>128000000};
 const {dispatchMemoryPressure}=await import('../src/memory');
 const cache=createSystemTextCache();
 try{
  const paragraph='内存窗口'.repeat(8000);
  for(let i=0;i<16;i++){
   let dispose!:()=>void;
   const text='行'+i,options={text,widthPx:400,heightPx:40,baselinePx:32,fontSizePx:30,paragraph:{text:paragraph,widthPx:400,fontSizePx:30,lineIndex:i}};
   createRoot(stop=>{dispose=stop;SystemTextLine({options,pixelScale:2,cache});});
   const request=requests.at(-1)!;request.resolve({path:'text/memory-'+i,width:512,height:64,carets:Array(text.length+1).fill(0)});
   await settle();dispose();await settle();
  }
  expect(cache.stats().retained).toBeLessThanOrEqual(8);expect(cache.stats().retainedBytes).toBeLessThanOrEqual(1000000);
  expect(systemTextMemoryStats().keyUtf16Units).toBeLessThan(20000);
  dispatchMemoryPressure({t:'memory.pressure',level:3});expect(cache.stats().retained).toBe(0);
 }finally{cache.close();(globalThis as any).pod=previous;}
});

test('shared paragraph descriptors keep complete raster JSON and distinct style cache identities',async()=>{
 const before=requests.length,cache=createSystemTextCache(),stops:(()=>void)[]=[];
 for(const fontWeight of [400,700]){
  const shared=Object.defineProperty({text:'same paragraph',widthPx:120,fontSizePx:18,fontWeight},'toJSON',{value:function(){return {...Object.getPrototypeOf(this),...this};}});
  const paragraph=Object.assign(Object.create(shared),{lineIndex:0});
  createRoot(stop=>{stops.push(stop);SystemTextLine({cache,options:{text:'same',widthPx:120,heightPx:32,baselinePx:24,fontSizePx:18,paragraph},pixelScale:1});});
 }
 expect(requests).toHaveLength(before+2);
 for(let i=0;i<2;i++){
  expect(JSON.parse(JSON.stringify(requests[before+i]!.options.paragraph))).toMatchObject({text:'same paragraph',lineIndex:0,fontWeight:i?700:400});
  requests[before+i]!.resolve({path:'text/shared-'+i,width:128,height:32,carets:[0,20]});
 }
 await settle();for(const stop of stops)stop();cache.close();await settle();expect(systemTextResourceCounts()).toEqual({active:0,queued:0,cached:0});
});

test('a page layer releases a late file and frees its visible texture on eviction',async()=>{
 const first={text:'甲'},second={text:'乙'};
 const [pages,setPages]=createSignal([first,second]);
 let stop!:()=>void;
 const cache=createRoot(dispose=>{
  stop=dispose;
  return createRasterTextLayers(pages,page=>({widthPx:32,heightPx:32,lines:[{text:page.text,x:0,y:0,widthPx:32,heightPx:32,baselinePx:24,fontSizePx:20}]}));
 });
 await Bun.sleep(5);
 expect(layers).toHaveLength(1);expect(cache.preparing(first)).toBe(true);
 setPages([second]);
 layers.shift()!.resolve({path:'text/line-evicted.rgba',width:32,height:32});
 await settle();
 expect(files).toContain('text/line-evicted.rgba');
 expect(layers).toHaveLength(1);
 layers.shift()!.resolve({path:'text/line-current.rgba',width:32,height:32});
 await settle();
 expect(cache.get(first)).toBeUndefined();
 const ready=cache.get(second)!;
 expect(ready.label).toBe('乙');expect(cache.preparing(second)).toBe(false);
 setPages([]);
 expect(freed.filter(handle=>handle===ready.handle)).toHaveLength(1);
 stop();
 expect(freed.filter(handle=>handle===ready.handle)).toHaveLength(1);
});

test('retained pager handles one owned release and ignores disabled or disposed contacts',()=>{
 const previous=(globalThis as any).pod,messages:Record<string,unknown>[]=[],turns:number[]=[];
 (globalThis as any).pod={emit:(message:string)=>messages.push(JSON.parse(message))};
 let dispose!:()=>void;
 try{
  const [active,setActive]=createSignal(true);
  createRoot(stop=>{dispose=stop;createRasterPager(()=>active()?{width:100,scale:2,left:20,right:80,top:0,bottom:80,y:0}:undefined,d=>turns.push(d));});
  const owner=messages[0]!.owner;
  const send=(id:unknown)=>{for(const callback of hostEvents)callback({t:'render.slideResult',owner:id,direction:1});};
  send(-1);send(owner);setActive(false);send(owner);dispose();send(owner);
  expect(turns).toEqual([1]);expect(messages.at(-1)).toEqual({t:'render.rasterPager',owner});
 }finally{(globalThis as any).pod=previous;}
});

test('recycling retains unchanged native class, geometry and accessibility properties',async()=>{
 const initial={text:'行一',widthPx:192,heightPx:32,fontSizePx:24,baselinePx:26};
 const [options,setOptions]=createSignal(initial),[top,setTop]=createSignal<number|undefined>(6);
 let dispose!:()=>void,root!:Node;
 createRoot(stop=>{dispose=stop;root=SystemTextLine({get options(){return options();},get top(){return top();},pixelScale:2}) as unknown as Node;});
 const rootWrites=()=>writes.splice(0).filter(w=>w.target===root).map(w=>w.key);
 rootWrites();
 try{
  setTop(8);expect(rootWrites()).toEqual(['style']);
  setOptions({...initial,text:'行二'});expect(rootWrites()).toEqual(['accessibilityLabel']);
  setOptions({...initial,text:'行二',fontSizePx:23});expect(rootWrites()).toEqual([]);
  setOptions({...initial,text:'行二',heightPx:36});expect(rootWrites()).toEqual(['style']);
  setTop(undefined);expect(rootWrites()).toEqual(['class','style']);
  expect(root.props).toMatchObject({class:'relative overflow-hidden',accessibilityLabel:'行二',style:{width:96,height:18}});
 }finally{dispose();await settle();}
});
