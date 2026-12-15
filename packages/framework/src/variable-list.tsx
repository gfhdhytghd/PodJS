import type {RouteStateMemory} from './route-state.ts';
/** Caller selects whether this list owns restoration, independent of page names. */
export interface ListRestorationOwner {memory:RouteStateMemory;checkpoints:Set<()=>void>;scrollSlots:Set<number>;changed:()=>void}
import {consumeListInput,createIndexedWindowSource,createWindowedList,visibleWindowRange,type IndexedWindowEntries,type IndexedWindowInput} from "./windowed-list.ts";
import {ScrollRestoration,validScrollSnapshot} from './scroll-restoration.ts';
import {roundListInsets,roundRowInteractionBounds,type RoundListOptions} from './round-list.ts';
import type {QrRect} from './safe-qr-layout.ts';
import { For, createMemo, onCleanup, untrack, type JSX } from "solid-js";
import { View, type NodeMirror } from "@pocketjs/framework/components";
import { createGesture, type GestureContact } from "@pocketjs/framework/gesture";
import { createScroller, bindDpadScroll, type Scroller } from "@pocketjs/framework/kinetics";
import { onFrame } from "@pocketjs/framework/lifecycle";
import { pressNode, hitNode } from "@pocketjs/framework/input";

import { containsTap, hitControl, type ListHitSlop } from "./list-hit-slop.ts";

export interface ScrollEntry { height: number; onPress?:()=>void; render: (current?:()=>ScrollEntry) => JSX.Element; retain?:boolean; key?:unknown; data?:unknown; /** Legacy visible content bounds relative to the row's padded left/top. */ bounds?:QrRect; /** Preferred explicit visible bounds; overrides bounds. */ visibleBounds?:QrRect; /** Existing child hit targets: may extend outside the circle, but must fit the viewport/screen. */ interactionBounds?:QrRect; /** Optional expanded touch target for a child button. */ hitSlop?:ListHitSlop }
export interface PositionedScrollEntry extends ScrollEntry {top:number}
export type IndexedScrollEntries=IndexedWindowEntries<PositionedScrollEntry,unknown>;
export interface VariableListHandle {scroller:Scroller;/** Additional layout whitespace, for caller-owned hit tests and overlays. */ roundInsets:()=>{start:number;end:number};/** Round-list touch rectangle in display coordinates at the current offset; independent of visible bounds. */ interactionBounds:(index:number)=>QrRect|undefined}
/** Variable-height, windowed column; the clipping viewport never translates. */
export function VariableList(props: { height: number; round?:RoundListOptions|null; /** Origin in logical display coordinates for hit slop when it differs from the round viewport origin. */ hitSlopOrigin?:{x:number;y:number}; entries: ScrollEntry[]; /** Keep owners across array revisions for unique immutable unkeyed entries. Replace the entry object when its renderer or captured values change. */ reuseEntries?:boolean; indexedEntries?:IndexedWindowInput<PositionedScrollEntry>; footerEntries?:ScrollEntry[]; gap?: number; padding?: number; verticalPadding?: number; retainRows?:number; /** Count from the first row in the overscanned range, before retention. */ minRows?:number|((first:number)=>number); recycleBufferRows?:number; /** Treat minimum-only rows as movable padding. */ reuseMinimum?:boolean; recycleKey?:(row:PositionedScrollEntry)=>unknown; /** Equality for immutable keyed row revisions; the original keyed renderer remains mounted. */ entryEquals?:(a:PositionedScrollEntry,b:PositionedScrollEntry)=>boolean; fixed?: boolean; controller?: Scroller; inputActive?: () => boolean; accessibilityLabel?:string; onRefresh?: () => void; onManualScroll?:()=>void; onTap?:(contact:GestureContact)=>boolean|void; onLongPress?: (contact: GestureContact) => void; onScrollStateChange?:(scrolling:boolean)=>void; onOffsetChange?:(previous:number,current:number)=>void; onSettledRange?:(first:number,last:number)=>void; settleKey?:unknown; restorationOwner?:()=>ListRestorationOwner|undefined; overscan?:number;refreshDistance?:number; ref?: (handle: VariableListHandle) => void }) {
  let viewport: NodeMirror | undefined;
  const entryScope={};
  const rawRows = createMemo(() => {
    if(props.indexedEntries)return createIndexedWindowSource(props.indexedEntries,props.entries,props.footerEntries??[],{padding:props.verticalPadding??props.padding??0,gap:props.gap??0});
    let top = props.verticalPadding ?? props.padding ?? 0;
    const entries=props.entries,gap=props.gap??0;
    const rows=entries.map(entry=>{const row={...entry,top};top+=entry.height+gap;return row;});
    if(!props.reuseEntries)return rows;
    // Reconcile only the same immutable object. A key with a replacement
    // renderer, or a repeated object, must never inherit another row's owner.
    const indices=new Map<unknown,number>();
    for(let i=0;i<entries.length;i++){
      const entry=entries[i]!;
      if(rows[i]!.key!=null||indices.has(entry))return rows;
      indices.set(entry,i);
    }
    for(let i=0;i<rows.length;i++)rows[i]!.key=entries[i];
    return {length:rows.length,scope:entryScope,at:(index:number)=>rows.at(index),
      indexOfKey:(key:unknown)=>indices.get(key)};
  });
  // Inline canvas style is reevaluated on every offset change. Keep its height
  // lookup tied to the source geometry so scroll ticks do not read the index.
  const rawTotal = createMemo(() => {
    const last = rawRows().at(-1);
    return last ? last.top + last.height + (props.verticalPadding ?? props.padding ?? 0) : 0;
  });
  const warned=new Set<string>();
  const insets=createMemo(()=>{
    if(!props.round||props.fixed)return {start:0,end:0,unfit:[]};
    const value=roundListInsets(rawRows(),rawTotal(),props.height,props.round,props.padding??0);
    if(props.round.development)for(const index of value.unfit){
      const row=rawRows().at(index)!,key=JSON.stringify([index,row.height,row.visibleBounds,row.bounds,row.interactionBounds,props.round,props.height,props.padding]);
      if(!warned.has(key)){warned.add(key);console.warn(`[VariableList] round row ${index} cannot fit completely in the safe circle and viewport; reduce/split its visible bounds.`,row.visibleBounds??row.bounds??{width:(props.round.viewport?.width??props.round.width)-2*(props.padding??0),height:row.height});}
    }
    return value;
  });
  const rows=createMemo(()=>{
    const source=rawRows(),shift=insets().start;if(!shift)return source;
    // Unkeyed arrays use object identity. Keep shifted row objects stable while
    // scrolling, just like the original positioned array.
    if(Array.isArray(source))return source.map(row=>({...row,top:row.top+shift}));
    const indexed=source as import('./windowed-rows.ts').WindowRowList<PositionedScrollEntry>;
    return {length:source.length,scope:indexed.scope,indexOfKey:indexed.indexOfKey?.bind(indexed),at(index:number){const row=source.at(index);return row?{...row,top:row.top+shift}:undefined;}};
  });
  const total = () => rawTotal()+insets().start+insets().end;
  const scroller = props.controller ?? createScroller({ max: () => Math.max(0, total() - props.height) });
  const activity=props.restorationOwner?.();
  const memory=activity?.memory;
  let scrollSlot=0;
  if(memory){while(activity!.scrollSlots.has(scrollSlot))scrollSlot++;activity!.scrollSlots.add(scrollSlot);}
  const scrollKey=memory?`scroll:${scrollSlot}`:undefined;
  const saved=scrollKey?memory!.saved[scrollKey]:undefined;
  const restoration=new ScrollRestoration(validScrollSnapshot(saved)?saved:typeof saved==='number'&&Number.isFinite(saved)&&saved>=0?saved:undefined);
  const checkpoint=()=>{if(scrollKey)memory!.saved[scrollKey]=restoration.snapshot(scroller.offset(),rows());};
  if(memory){activity!.checkpoints.add(checkpoint);onCleanup(()=>{checkpoint();activity!.checkpoints.delete(checkpoint);activity!.scrollSlots.delete(scrollSlot);});}
  const takeScroll=()=>restoration.cancel();
  const visible=createWindowedList({source:rows,lower:()=>scroller.offset()-(props.overscan??60),upper:()=>scroller.offset()+props.height+(props.overscan??60),retainRows:props.retainRows,minRows:props.minRows,recycleBufferRows:props.recycleBufferRows,reuseMinimum:props.reuseMinimum,recycleKey:props.recycleKey,equals:props.entryEquals});
  const active=()=>props.inputActive?.()??true;
  const expandedTarget = (contact: GestureContact, hit: NodeMirror | null) => {
    if (hitControl(hit)) return;
    const origin = props.hitSlopOrigin ?? props.round?.viewport;
    const left = (origin?.x ?? 0) + (props.padding ?? 0);
    const offset = props.fixed ? 0 : scroller.offset();
    const top = (origin?.y ?? 0) - offset;
    for (const item of visible()) {
      const row = item.value();
      const slop = row.hitSlop;
      if (!slop || !containsTap(slop.bounds, contact.x - left, contact.y - top - row.top) ||
        !containsTap(slop.bounds, contact.startX - left, contact.startY - top - row.top)) continue;
      const visualTop = row.top + slop.visual.y - offset;
      if (visualTop >= props.height || visualTop + slop.visual.height <= 0) continue;
      const target = slop.target();
      if (!target?.parent || !target.onPress) continue;
      const moved = contact.startX !== contact.x || contact.startY !== contact.y;
      const startControl = moved ? hitControl(hitNode(contact.startX, contact.startY, contact.surface)) : null;
      if (!startControl || startControl === target) return target;
    }
  };
  let refreshEligible=false,pullDistance=0;
  createGesture({ region: {node: () => viewport}, axis: "y",
    onLongPress: props.onLongPress ? contact => { if(active())props.onLongPress?.(contact); } : undefined,
    onDown: () => {if(!active())return;takeScroll();scroller.stop();refreshEligible=scroller.offset()<=0;pullDistance=0;},
    onPanStart: () => {if(!active())return;props.onManualScroll?.();if(!props.fixed)scroller.beginDrag();},
    onPanMove: c => {if(!active())return;if(refreshEligible)pullDistance=Math.max(0,pullDistance+c.fdy);if(!props.fixed)scroller.drag(-c.fdy);},
    onPanEnd: c => {if(!active())return;if(!props.fixed)scroller.endDrag(-c.vy);if(refreshEligible&&pullDistance>=(props.refreshDistance??48))props.onRefresh?.();refreshEligible=false;pullDistance=0;},
    onTap: c => {
      if (!active() || props.onTap?.(c)) return;
      const hit = hitNode(c.x, c.y, c.surface);
      const target = expandedTarget(c, hit) ?? hit;
      if (target) pressNode(target);
    },
    onCancel: () => { refreshEligible=false;pullDistance=0;if (scroller.state() === "tracking") scroller.endDrag(0); }
  });
  bindDpadScroll(scroller,{active:()=>active()&&!props.fixed});
  let wasScrolling=false,directFrames=0;
  let lastOffset=scroller.offset(),restoredOffset:number|undefined;
  let settledOffset=NaN,settledHeight=NaN;
  let settledRows:unknown,settledKey:unknown,settledFirst=-1,settledLast=-1;
  onFrame(() => {
    // Keep nearby direct inputs in one gesture. Only the settle notification
    // is delayed; the list translation was already updated in the input frame.
    const direct=consumeListInput(scroller);
    if(direct||directFrames)directFrames=!active()?0:direct?2:Math.max(0,directFrames-1);
    if(memory){
      if(direct||scroller.state()!=='idle'||restoredOffset!==undefined&&scroller.offset()!==restoredOffset){takeScroll();restoredOffset=undefined;}
      const target=restoration.target(Math.max(0,total()-props.height),rows());
      if(target!==undefined){scroller.scrollTo(target,{immediate:true});restoredOffset=target;checkpoint();}
    }
    scroller.step();
    const currentOffset=scroller.offset();if(currentOffset!==lastOffset){props.onOffsetChange?.(lastOffset,currentOffset);lastOffset=currentOffset;}
    const scrolling=directFrames>0||active()&&scroller.state()!=="idle";if(scrolling!==wasScrolling){wasScrolling=scrolling;props.onScrollStateChange?.(scrolling);if(!scrolling&&memory){checkpoint();activity!.changed();}}
    if(!active()||scrolling) {settledRows=undefined;return;}
    if(!props.onSettledRange){settledRows=undefined;return;}
    // Other components (e.g. audio meters) can keep the frame loop alive
    // while this list is stationary. Its indexed layout is immutable.
    const list=rows(),offset=scroller.offset(),height=props.height,key=props.settleKey;
    const same=list===settledRows&&key===settledKey;
    if(same&&offset===settledOffset&&height===settledHeight)return;
    const range=visibleWindowRange(list,offset,height);
    settledOffset=offset;settledHeight=height;
    if(!range){
      // An empty list or a zero-size viewport has also been checked.
      settledRows=list;settledKey=key;settledFirst=settledLast=-1;
      return;
    }
    if(same&&range.first===settledFirst&&range.last===settledLast)return;
    settledRows=list;settledKey=key;settledFirst=range.first;settledLast=range.last;
    props.onSettledRange(range.first,range.last);
  // A service reply can publish new rows in the job drain after onFrame.
  // Give the new viewport one observation before the host goes idle.
  }, () => directFrames>0 || scroller.state()!=="idle" || (!!props.onSettledRange && active()
    && (rows()!==settledRows || !Object.is(props.height,settledHeight))));
  onCleanup(() => {consumeListInput(scroller);scroller.stop();if(wasScrolling)props.onScrollStateChange?.(false);});
  props.ref?.({scroller,roundInsets:insets,interactionBounds(index){
    const row=rows().at(index);
    return row&&props.round?roundRowInteractionBounds(row,row.top-scroller.offset(),props.round,props.height,props.padding??0):undefined;
  }});
  return <View ref={n => viewport = n} class="relative w-full overflow-hidden" style={{height: props.height}}
    accessibilityLabel={props.accessibilityLabel} accessibilityRole={props.accessibilityLabel?"list":undefined}
    accessibilityState={props.accessibilityLabel?{disabled:!active()}:undefined}
    accessibilityActions={props.accessibilityLabel&&!props.fixed&&total()>props.height?["increment","decrement"]:undefined}
    onAccessibilityAction={props.accessibilityLabel?event=>{
      if(!active()||props.fixed||(event.actionName!=="increment"&&event.actionName!=="decrement"))return;
      takeScroll();props.onManualScroll?.();scroller.scrollBy((event.actionName==="increment"?1:-1)*Math.max(1,props.height*.8),{durMs:120});
    }:undefined}>
    <View class="absolute left-[0] right-[0] top-[0]" style={{height:total(), translateY:props.fixed?0:-scroller.offset()}}>
      <For each={visible()}>{item => {const render=untrack(()=>item.value().render);return <View onPress={item.value().onPress} class="absolute" style={{insetL:props.padding ?? 0,insetR:props.padding ?? 0,insetT:item.value().top,height:item.value().height}}>{render(item.value)}</View>;}}</For>
    </View>
  </View>;
}
