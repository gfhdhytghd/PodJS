import {expect,mock,spyOn,test} from 'bun:test';
import {plugin} from 'bun';
import {createRequire} from 'node:module';
import * as solid from 'solid-js';
import {createComponent,createMemo,createRenderEffect,createRoot,createSignal,mergeProps,onCleanup} from 'solid-js';
import {createScrollerWith} from '../../../vendor/pocketjs/framework/src/kinetics-core.ts';
import {rectInsideCircle} from '../src/safe-qr-layout.ts';
const require=createRequire(new URL('../../../vendor/pocketjs/package.json',import.meta.url)),{transformSync}=require('@babel/core');
plugin({name:'variable-list-solid',setup(b){b.onLoad({filter:/\/variable-list\.tsx$/},async a=>({contents:transformSync(await Bun.file(a.path).text(),{filename:a.path,babelrc:false,configFile:false,presets:[[require('babel-preset-solid'),{generate:'universal',moduleName:'@pocketjs/framework/renderer'}],[require('@babel/preset-typescript'),{isTSX:true,allExtensions:true}]]}).code,loader:'js'}));}});
let gestures:any[]=[],frames=new Set<()=>void>();
const demand=new Map<()=>void,()=>boolean>();
const wantsFrame=()=>[...demand.values()].some(test=>test());
const element=(props:any)=>{const p=Object.create(props);Object.defineProperty(p,'children',{value:props.children,enumerable:true});const n={props:p};props.ref?.(n);return n;};
const hitNode=mock((_x:number,_y:number)=>null as import('@pocketjs/framework/components').NodeMirror|null);
const pressNode=mock((_node:import('@pocketjs/framework/components').NodeMirror)=>{});
const base=import.meta.dir+'/../src';mock.module(Bun.resolveSync('solid-js',Bun.resolveSync('@pocketjs/framework/kinetics',base)),()=>solid);
for(const [name,impl] of Object.entries({renderer:{createComponent,mergeProps,memo:createMemo,effect:createRenderEffect},components:{View:element},gesture:{createGesture:(g:any)=>{gestures.push(g);onCleanup(()=>gestures=gestures.filter(x=>x!==g));}},lifecycle:{onFrame:(f:any,needs=()=>true)=>{frames.add(f);demand.set(f,needs);onCleanup(()=>{frames.delete(f);demand.delete(f);});}},kinetics:{createScroller:(o:any)=>createScrollerWith(createSignal,o),bindDpadScroll:()=>{}},input:{pressNode,hitNode}}))mock.module(Bun.resolveSync('@pocketjs/framework/'+name,base),()=>impl);
const {createListHitSlop}=await import("../src/list-hit-slop.ts");
const {VariableList}=await import('../src/variable-list.tsx');
const {RouteStateProvider,restoredSignal,finiteState}=await import('../src/navigation.ts');
const frame=()=>{for(const f of [...frames])f();};
test('generic route owner resolves saved schemas and functional updates without route identifiers',()=>{
 const memory={saved:{count:4},retained:{}},calls:number[]=[],owner={memory:()=>memory,changed:()=>calls.push(1),checkpoints:new Set<()=>void>(),scrollSlots:new Set<number>()};let signal:any,dispose!:()=>void;
 createRoot(d=>{dispose=d;return createComponent(RouteStateProvider,{...owner,get children(){signal=restoredSignal('saved','count',0,finiteState);return null;}});});expect(signal[0]()).toBe(4);signal[1]((n:number)=>n+1);expect(memory.saved.count).toBe(5);expect(calls).toEqual([1]);dispose();
});
test('default list controller pulls to refresh and disposes registrations without restoration injection',()=>{
 let stop!:()=>void,scroller:any,refresh=0;createRoot(d=>{stop=d;return VariableList({height:100,entries:[{height:600,render:()=>null}],onRefresh:()=>refresh++,ref:v=>scroller=v.scroller});});
 const g=gestures[0];g.onDown();g.onPanStart();g.onPanMove({fdy:47});g.onPanEnd({vy:0});expect(refresh).toBe(0);for(let i=0;i<40;i++)frame();g.onDown();g.onPanStart();g.onPanMove({fdy:48});g.onPanEnd({vy:0});expect(refresh).toBe(1);stop();expect(frames.size).toBe(0);expect(gestures).toHaveLength(0);expect(scroller.state()).toBe('idle');
});
test('explicit memory adapter restores late rows and touch cancels the pending target',()=>{
 const memory:any={saved:{'scroll:0':300},retained:{}},owner={memory,checkpoints:new Set<()=>void>(),scrollSlots:new Set<number>(),changed:()=>{}},[entries,setEntries]=createSignal<any[]>([]);let stop!:()=>void,scroller:any;
 createRoot(d=>{stop=d;return VariableList({height:100,get entries(){return entries();},gap:0,padding:0,restorationOwner:()=>owner,ref:v=>scroller=v.scroller});});frame();setEntries([{height:200,render:()=>null}]);frame();expect(scroller.offset()).toBe(100);gestures[0].onDown();scroller.scrollTo(40,{immediate:true});setEntries([{height:900,render:()=>null}]);frame();expect(scroller.offset()).toBe(40);stop();expect(owner.checkpoints.size).toBe(0);expect(owner.scrollSlots.size).toBe(0);expect(memory.saved['scroll:0'].offset).toBe(40);
});

const children=(node:any):any[]=>{const v=typeof node==='function'?node():node;if(Array.isArray(v))return v.flatMap(children);if(!v||!v.props)return [];return [v,...children(v.props.children)];};
test('real default round list renders safe row tops and extends the scroll range to the final card',()=>{
 let dispose!:()=>void,scroller:any;const tree=createRoot(d=>{dispose=d;return VariableList({height:233,round:{width:233,height:233},padding:18,gap:6,entries:[{height:48,render:()=>null},{height:70,render:()=>null},{height:48,render:()=>null}],ref:v=>scroller=v.scroller});});
 const nodes=children(tree),canvas=nodes[1],first=nodes[2];expect(first.props.style.insetT).toBeGreaterThan(18);expect(canvas.props.style.height).toBeGreaterThan(233);
 scroller.scrollTo(1e5,{immediate:true});const max=scroller.offset();expect(max).toBeCloseTo(canvas.props.style.height-233,8);
 const last=children(tree).at(-1)!;expect(rectInsideCircle({x:18,y:last.props.style.insetT-max,width:197,height:48},{cx:116.5,cy:116.5,radius:116.5},2)).toBe(true);
 dispose();
});
test('round list restores exact offset/anchor, touch/refresh and settled range retain row indices',()=>{
 const memory:any={saved:{},retained:{}},owner={memory,checkpoints:new Set<()=>void>(),scrollSlots:new Set<number>(),changed:()=>{}};
 const entries=Array.from({length:12},(_,key)=>({key,height:48,render:()=>null}));let dispose!:()=>void,scroller:any,refresh=0,ranges:number[][]=[];
 const mount=()=>createRoot(d=>{dispose=d;return VariableList({height:233,round:{width:233,height:233},entries,padding:18,gap:6,restorationOwner:()=>owner,onRefresh:()=>refresh++,onSettledRange:(a,b)=>ranges.push([a,b]),ref:v=>scroller=v.scroller});});
 mount();scroller.scrollTo(140,{immediate:true});frame();dispose();expect(memory.saved['scroll:0'].offset).toBe(140);const saved=structuredClone(memory.saved['scroll:0']);
 mount();frame();expect(scroller.offset()).toBe(140);expect(memory.saved['scroll:0']).toEqual(saved);expect(ranges.at(-1)![0]).toBe(1);
 scroller.scrollTo(0,{immediate:true});const g=gestures[0];g.onDown();g.onPanStart();g.onPanMove({fdy:48});g.onPanEnd({vy:0});expect(refresh).toBe(1);dispose();expect(frames.size).toBe(0);
});
test('opted-in immutable entries preserve owners across loading, insertion and round padding changes',()=>{
 let dispose!:()=>void;
 const mounts:string[]=[],releases:string[]=[];
 const card=(name:string)=>({height:45,render:()=>{mounts.push(name);onCleanup(()=>releases.push(name));return null;}});
 const one=card('one'),two=card('two'),header=card('header'),spinner=card('spinner');
 const [rows,setRows]=createSignal([one,two]);
 const tree=createRoot(stop=>{dispose=stop;return VariableList({height:233,round:{width:233,height:233},reuseEntries:true,
  get entries(){return rows();},padding:18,gap:2});});
 const firstTop=children(tree)[2].props.style.insetT;
 setRows([one,two,spinner]);setRows([header,one,two]);
 expect(mounts).toEqual(['one','two','spinner','header']);
 expect(releases).toEqual(['spinner']);
 expect(children(tree)[3].props.style.insetT).toBeGreaterThan(firstTop);
 setRows([header,card('one-new'),two]);
 expect(mounts.at(-1)).toBe('one-new');
 expect(releases).toEqual(['spinner','one']);
 setRows([two,two]); // ambiguous entry identity, retain neither owner
 expect(mounts.slice(-2)).toEqual(['two','two']);
 dispose();expect(releases.length).toBe(mounts.length);
});

test('indexed round padding preserves keyed owners through layout revisions',()=>{
 let dispose!:()=>void,mounts=0,releases=0;const key={},scope={},render=()=>{mounts++;onCleanup(()=>releases++);return null;},[body,setBody]=createSignal([{key,top:0,height:48,render}]);
 const tree=createRoot(d=>{dispose=d;return VariableList({height:233,round:{width:233,height:233},entries:[],get indexedEntries(){return {entries:body(),indices:new Map([[key,0]]),scope};},padding:18,gap:0});});
 expect(children(tree)[2].props.style.insetT).toBeGreaterThan(18);for(let i=0;i<5;i++)setBody([{key,top:0,height:48+i,render}]);expect(mounts).toBe(1);expect(releases).toBe(0);dispose();expect(releases).toBe(1);
});
test('unkeyed round rows keep their owners while scrolling within the same visible window',()=>{
 let dispose!:()=>void,scroller:any,mounts=0,releases=0;const entries=Array.from({length:10},()=>({height:48,render:()=>{mounts++;onCleanup(()=>releases++);return null;}}));
 createRoot(d=>{dispose=d;return VariableList({height:233,round:{width:233,height:233},entries,padding:18,gap:6,ref:v=>scroller=v.scroller});});
 const before=mounts;scroller.scrollTo(5,{immediate:true});frame();expect(mounts).toBe(before);expect(releases).toBe(0);dispose();expect(releases).toBe(mounts);
});
test('round diagnostics require development opt-in and fixed/non-round geometry stays unchanged',()=>{
 const warn=spyOn(console,'warn').mockImplementation(()=>{});
 try {for(const round of [undefined,null,{width:233,height:233},{width:233,height:233,development:true}]){
  let dispose!:()=>void;const tree=createRoot(d=>{dispose=d;return VariableList({height:233,entries:[{height:180,render:()=>null}],padding:18,round});});
  expect(children(tree)[2].props.style.insetT).toBe(18);dispose();
 }expect(warn).toHaveBeenCalledTimes(1);
 let dispose!:()=>void;const tree=createRoot(d=>{dispose=d;return VariableList({height:233,entries:[{height:48,render:()=>null}],padding:18,round:{width:233,height:233},fixed:true});});expect(children(tree)[2].props.style.insetT).toBe(18);expect(children(tree)[1].props.style.height).toBe(84);dispose();
 }finally{warn.mockRestore();}
});

test('production round list places different-width endpoint rows safely and keeps declared hit targets on screen',()=>{
 let stop!:()=>void,scroller:any,handle:any;
 const entries=[
  {height:48,visibleBounds:{x:58.5,y:14,width:80,height:20},interactionBounds:{x:-18,y:0,width:233,height:48},render:()=>null},
  ...Array.from({length:12},()=>({height:48,bounds:{x:28.5,y:0,width:140,height:48},render:()=>null})),
  {height:48,visibleBounds:{x:0,y:0,width:197,height:48},interactionBounds:{x:0,y:0,width:197,height:48},render:()=>null},
 ];
 const tree=createRoot(d=>{stop=d;return VariableList({height:233,round:{width:233,height:233},padding:18,gap:6,entries,ref:v=>{handle=v;scroller=v.scroller;}});});
 const rowNodes=()=>children(tree).filter(n=>n.props.style?.insetR===18);
 const first=rowNodes()[0].props.style;
 expect(rectInsideCircle({x:76.5,y:first.insetT+14,width:80,height:20},{cx:116.5,cy:116.5,radius:116.5},2)).toBe(true);
 expect(first.insetT).toBeGreaterThanOrEqual(0);expect(first.insetT+48).toBeLessThanOrEqual(233);
 expect(handle.interactionBounds(0)).toEqual({x:0,y:first.insetT,width:233,height:48});
 scroller.scrollTo(1e6,{immediate:true});
 const last=rowNodes().at(-1)!.props.style,y=last.insetT-scroller.offset();
 expect(rectInsideCircle({x:18,y,width:197,height:48},{cx:116.5,cy:116.5,radius:116.5},2)).toBe(true);
 expect(handle.interactionBounds(0)).toBeUndefined();
 expect(handle.interactionBounds(entries.length-1)).toEqual({x:18,y,width:197,height:48});
 stop();
});


test('keyed row equality keeps the mounted text owner across equivalent layout revisions',()=>{
 let dispose!:()=>void,handle:any,created=0;const seen:unknown[]=[];
 const [body,setBody]=createSignal({entries:[{key:'line',top:0,height:40,data:{text:'same'},render:(current:any)=>{created++;createRenderEffect(()=>seen.push(current().data));return null;}}],indices:new Map([['line',0]]),scope:'doc'});
 createRoot(stop=>{dispose=stop;return VariableList({height:100,entries:[],get indexedEntries(){return body();},entryEquals:(a,b)=>a.top===b.top&&a.height===b.height&&(a.data as any).text===(b.data as any).text,ref:v=>handle=v});});
 expect(created).toBe(1);
 const revision=(height:number)=>({entries:[{key:'line',top:0,height,data:{text:'same'},render:()=>{created++;return null;}}],indices:new Map([['line',0]]),scope:'doc'});
 setBody(revision(40));expect(created).toBe(1);expect(seen).toHaveLength(1);
 setBody(revision(60));expect(created).toBe(1);expect(seen).toHaveLength(2);expect(handle.scroller.offset()).toBe(0);
 dispose();
});


test('a window row can own its press action without another native wrapper',()=>{
 let dispose!:()=>void,pressed=0;
 const tree=createRoot(stop=>{dispose=stop;return VariableList({height:100,padding:18,entries:[{height:40,onPress:()=>pressed++,render:()=>null}]});});
 const entry=children(tree).find(n=>n.props.style?.insetR===18)!;expect(entry).toBeDefined();entry.props.onPress();expect(pressed).toBe(1);dispose();
});

test('expanded row taps preserve visual press priority and follow the scroll offset',()=>{
 const slop=createListHitSlop({x:30,y:5,width:40,height:20},3);
 const node=(parent:ReturnType<typeof hitNode>=null)=>({id:1,type:0,parent,children:[]});
 const row=node(),button={...node(row),onPress:()=>{}},neighbor={...node(row),onPress:()=>{}};
 const label=node(neighbor);
 slop.ref(button);
 expect(slop.bounds.width*slop.bounds.height).toBeCloseTo(40*20*3);
 let dispose!:()=>void,scroller:any;
 createRoot(stop=>{
  dispose=stop;
  VariableList({height:100,padding:10,verticalPadding:0,hitSlopOrigin:{x:2,y:4},
   entries:[{height:80,render:()=>null},{height:120,hitSlop:slop,render:()=>null}],
   ref:v=>scroller=v.scroller});
 });
 try {
  scroller.scrollTo(50,{immediate:true});
  const gesture=gestures[0], centerX=62, centerY=49;
  const edgeX=centerX+slop.bounds.width/2,edgeY=centerY+slop.bounds.height/2;
  hitNode.mockImplementation((x,y)=>{
   if(y<=40&&x<70)return label;
   if(x>=42&&x<82&&y>=39&&y<59)return button;
   return null;
  });
  const tap=(x:number,y:number,startX=x,startY=y)=>{
   pressNode.mockClear();
   gesture.onTap({x,y,startX,startY,surface:'primary'});
   return pressNode.mock.calls[0]?.[0];
  };
  expect(tap(centerX,centerY)).toBe(button);
  expect(tap(82-.01,centerY)).toBe(button);
  expect(tap(82+20*.3,centerY)).toBe(button);
  expect(tap(edgeX-.01,centerY)).toBe(button);
  expect(tap(edgeX+.01,centerY)).toBeUndefined();
  expect(tap(72,edgeY-.01)).toBe(button);
  expect(tap(72,edgeY+.01)).toBeUndefined();
  expect(tap(62,38)).toBe(label);
  expect(tap(72,38,69,38)).toBeUndefined();
 }finally{
  hitNode.mockImplementation(()=>null);pressNode.mockClear();dispose();
 }
});

test('indexed list reuses its mounted window and height until the scroll crosses a row boundary', () => {
 const reads = mock((index: number) => entries.at(index));
 const render = mock(() => null);
 const entries = [0, 100, 200, 300].map(top => ({top, height: 80, key: top, render}));
 let dispose!: () => void;
 let scroller!: import('../src/variable-list.tsx').VariableListHandle['scroller'];
 const tree = createRoot(stop => {
  dispose = stop;
  return VariableList({
   height: 50, overscan: 0, entries: [],
   indexedEntries: {entries: {length: entries.length, at: reads}, indices: new Map(), scope: entries},
   ref: handle => scroller = handle.scroller,
  });
 });
 try {
  const [, canvas, first] = children(tree);
  expect(canvas.props.style.height).toBe(380);
  expect(first.props.style.insetT).toBe(0);
  reads.mockClear();
  for (const offset of [10, 20, 49]) {
   scroller.scrollTo(offset, {immediate: true});
   expect(canvas.props.style).toEqual({height: 380, translateY: -offset});
   const nodes = children(tree);
   expect(nodes).toHaveLength(3);
   expect(nodes[2]).toBe(first);
  }
  expect(reads).not.toHaveBeenCalled();
  expect(render).toHaveBeenCalledTimes(1);

  scroller.scrollTo(50, {immediate: true});
  const [, , retained, second] = children(tree);
  expect(retained).toBe(first);
  expect(second.props.style.insetT).toBe(100);
  expect(render).toHaveBeenCalledTimes(2);

  scroller.scrollTo(81, {immediate: true});
  expect(canvas.props.style.translateY).toBe(-81);
  expect(children(tree)).toHaveLength(3);
  expect(children(tree)[2]).toBe(second);
  expect(render).toHaveBeenCalledTimes(2);
 } finally {
  dispose();
 }
});

test('unrelated idle frames reuse a settled range until the viewport, key or revision changes',()=>{
 const rows=Array.from({length:500},(_,key)=>({top:20*key,height:20,key,render:()=>null}));
 const reads=mock((index:number)=>rows.at(index));
 const body=()=>({entries:{length:rows.length,at:reads},indices:new Map(),scope:rows});
 const [source,setSource]=createSignal(body());
 const [height,setHeight]=createSignal(80);
 const settled=mock((first:number,last:number)=>[first,last]);
 let key=0,active=true,dispose!:()=>void,scroller!:import('../src/variable-list.tsx').VariableListHandle['scroller'];
 createRoot(stop=>{
  dispose=stop;
  return VariableList({get height(){return height();},entries:[],get indexedEntries(){return source();},
   inputActive:()=>active, get settleKey(){return key;},onSettledRange:settled,ref:handle=>scroller=handle.scroller});
 });
 try{
  frame();expect(settled.mock.calls).toEqual([[0,3]]);
  reads.mockClear();
  for(let i=0;i<60;i++)frame();
  expect(reads).not.toHaveBeenCalled();
  key++;frame();
  scroller.scrollTo(10,{immediate:true});frame();
  scroller.scrollTo(15,{immediate:true});frame();
  setHeight(100);frame();
  setSource(body());frame();
  active=false;frame();active=true;frame();
  expect(settled.mock.calls).toEqual([[0,3],[0,3],[0,4],[0,5],[0,5],[0,5]]);
 }finally{dispose();}
});

test('a layout published after the frame hook schedules one settled range before sleeping',()=>{
 const row={height:24,render:()=>null};
 const [entries,setEntries]=createSignal([row]);
 const [height,setHeight]=createSignal(64);
 const settled=mock((first:number,last:number)=>[first,last]);
 let active=true,dispose!:()=>void;
 createRoot(stop=>{
  dispose=stop;
  return VariableList({get height(){return height();},get entries(){return entries();},
   inputActive:()=>active,onSettledRange:settled});
 });
 try{
  frame();expect(wantsFrame()).toBe(false);
  // A service reply can change the layout in the microtask drain after onFrame.
  setEntries([row,{...row}]);expect(wantsFrame()).toBe(true);
  frame();expect(wantsFrame()).toBe(false);
  expect(settled.mock.calls).toEqual([[0,0],[0,1]]);
  setEntries([]);expect(wantsFrame()).toBe(true);frame();expect(wantsFrame()).toBe(false);
  setHeight(0);setEntries([row]);frame();expect(wantsFrame()).toBe(false);
  setHeight(64);expect(wantsFrame()).toBe(true);frame();expect(wantsFrame()).toBe(false);
  active=false;setEntries([row,{...row}]);expect(wantsFrame()).toBe(false);
  frame();active=true;expect(wantsFrame()).toBe(true);frame();expect(wantsFrame()).toBe(false);
  expect(settled.mock.calls).toEqual([[0,0],[0,1],[0,0],[0,1]]);
 }finally{dispose();}
 expect(wantsFrame()).toBe(false);
});

test('immediate list input defers range work, checkpoints once and then lets the host sleep',async()=>{
 const {scrollListByInput}=await import('../src/windowed-list.ts');
 const memory:any={saved:{},retained:{}},changed=mock(()=>{});
 const owner={memory,checkpoints:new Set<()=>void>(),scrollSlots:new Set<number>(),changed};
 let stop!:()=>void,scroller!:import('@pocketjs/framework/kinetics').Scroller;
 const moving:boolean[]=[],ranges:number[]=[];
 createRoot(dispose=>{stop=dispose;return VariableList({height:80,restorationOwner:()=>owner,
  entries:Array.from({length:12},(_,key)=>({key,height:20,render:()=>null})),
  onScrollStateChange:active=>moving.push(active),onSettledRange:first=>ranges.push(first),
  ref:value=>{scroller=value.scroller;}});});
 try{
  frame();ranges.length=0;
  scrollListByInput(scroller,-48);frame();
  expect(moving).toEqual([]);expect(wantsFrame()).toBe(false);
  scrollListByInput(scroller,48);expect(scroller.offset()).toBe(48);
  frame();frame();expect(wantsFrame()).toBe(true);
  scrollListByInput(scroller,48);frame();
  expect(moving).toEqual([true]);expect(ranges).toEqual([]);
  frame();frame();
  expect(moving).toEqual([true,false]);expect(ranges).toHaveLength(1);
  expect(scroller.offset()).toBe(96);expect(wantsFrame()).toBe(false);
  expect(changed).toHaveBeenCalledTimes(1);expect(memory.saved['scroll:0'].offset).toBe(96);
  scroller.scrollTo(0,{immediate:true});frame();
  expect(moving).toEqual([true,false]);
  scrollListByInput(scroller,48);frame();
 }finally{stop();}
 expect(moving).toEqual([true,false,true,false]);expect(wantsFrame()).toBe(false);
});
