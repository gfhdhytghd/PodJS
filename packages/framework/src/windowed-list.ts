import {createMemo,type Accessor} from 'solid-js';
import type {Scroller} from '@pocketjs/framework/kinetics';
import {createWindowRows,type WindowRow,type WindowRowList} from './windowed-rows.ts';
import {createLiveWindowRows} from './live-window-rows.ts';
export {createWindowRows,createLiveWindowRows};
export type {WindowRow,WindowRowList};

// Immediate input has no kinetic state. Only user-driven movement should
// suspend list work, never restoration, reflow or a turn against a bound.
const directInputs=new WeakSet<object>();
const immediate={immediate:true} as const;
export function scrollListByInput(scroller:Pick<Scroller,'offset'|'scrollBy'>,delta:number):void {
 const before=scroller.offset();
 scroller.scrollBy(delta,immediate);
 if(scroller.offset()!==before)directInputs.add(scroller);
}
export function consumeListInput(scroller:Scroller):boolean {
 return directInputs.delete(scroller);
}

export interface IndexedWindowInput<T extends WindowRow,Key=unknown> {
 /** Immutable random access, including negative indices as in Array.at(). */
 entries:Pick<readonly T[],'length'|'at'>;
 indices:Pick<ReadonlyMap<Key,number>,'get'>;
 /** Same immutable scope across layout revisions, different for a new document. */
 scope:unknown;
 /** Optional separation between the final body row and the footer. */
 trailingGap?:number;
}
/** Materialized snapshots also expose array traversal and the full key map. */
export interface IndexedWindowEntries<T extends WindowRow,Key=unknown> extends IndexedWindowInput<T,Key> {
 entries:readonly T[];
 indices:ReadonlyMap<Key,number>;
}
export interface WindowItem<T> {key:unknown;value:Accessor<T>}
/** Reactive object view for the data owned by a mounted window item. */
export function createWindowValue<T extends object>(value:Accessor<T>):T {
 return new Proxy({} as T,{get:(_target,key)=>Reflect.get(value(),key),ownKeys:()=>Reflect.ownKeys(value()),
  getOwnPropertyDescriptor:(_target,key)=>Reflect.has(value(),key)?{enumerable:true,configurable:true,value:Reflect.get(value(),key)}:undefined});
}
function sameFields<T extends object>(a:T,b:T):boolean {
 if(a===b)return true;
 const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(key=>Object.is(Reflect.get(a,key),Reflect.get(b,key)));
}
/** A keyed Solid window. Source changes reconcile only the visible rows and
 * bounded retained history using indexOfKey; equal rows do not notify owners.
 * Unkeyed arrays keep source replacement invalidation and object identity.
 * The immutable source and its index must agree and keys must be unique.
 */
export function createWindowedList<T extends WindowRow>(options:{source:Accessor<readonly T[]|WindowRowList<T>>;lower:Accessor<number>;upper:Accessor<number>;retainRows?:number;/** Count from the first row in the overscanned range, before retention. */ minRows?:number|((first:number)=>number);recycleBufferRows?:number; /** Treat minimum-only rows as movable padding. */ reuseMinimum?:boolean;recycleKey?:(row:T)=>unknown;equals?:(a:T,b:T)=>boolean}):Accessor<WindowItem<T>[]> {
 const select=createWindowRows<T>(options.retainRows,options.minRows,options.recycleKey?options.recycleBufferRows:0,options.reuseMinimum);
 const mount=createLiveWindowRows<T,WindowItem<T>>(read=>options.recycleKey?({get key(){return read().key??read();},value:read}):({key:read().key??read(),value:read}),options.equals??sameFields,options.recycleKey);
 // Bounds change with every scroll tick. Only reconcile owners when the
 // selector publishes a new set of rows, or when the source scope changes.
 const selected=createMemo(()=>select(options.source(),options.lower(),options.upper()));
 const scope=createMemo(()=>{
  const source=options.source() as WindowRowList<T>;
  return source.indexOfKey?source.scope:source;
 });
 return createMemo(()=>mount(selected(),scope()));
}
/** Compose small headers/footers with pre-positioned body rows without copying
 * or remapping the full body. Body keys must agree with its index.
 */
export function createIndexedWindowSource<T extends WindowRow,Key>(body:IndexedWindowInput<T,Key>,header:readonly Omit<T,'top'>[]=[],footer:readonly Omit<T,'top'>[]=[],options:{padding?:number;gap?:number}={}):WindowRowList<T> {
 let top=options.padding??0;const gap=options.gap??0;
 const before=header.map(entry=>{const row={...entry,key:entry.key??entry,top} as T;top+=entry.height+gap;return row;});
 const bodyTop=top,last=body.entries.at(-1);top+=last?last.top+last.height+(body.trailingGap??0):0;
 const after=footer.map(entry=>{const row={...entry,key:entry.key??entry,top} as T;top+=entry.height+gap;return row;});
 const length=before.length+body.entries.length+after.length;
 return {length,scope:body.scope,
  at(index){if(index<0)index+=length;if(index<0||index>=length)return undefined;if(index<before.length)return before[index];index-=before.length;if(index<body.entries.length){const row=body.entries.at(index)!;return {...row,top:bodyTop+row.top};}return after[index-body.entries.length];},
  indexOfKey(key){const index=body.indices.get(key as Key);if(index!==undefined)return before.length+index;const h=before.findIndex(row=>row.key===key);if(h>=0)return h;const f=after.findIndex(row=>row.key===key);return f<0?undefined:before.length+body.entries.length+f;}
 };
}
/** Actual viewport intersection (exclusive end edges), without overscan. */
export function visibleWindowRange<T extends {top:number;height:number}>(rows:readonly T[]|WindowRowList<T>,offset:number,height:number):{first:number;last:number}|null {
 if(height<=0||!rows.length)return null;
 let low=0,high=rows.length;
 while(low<high){const mid=(low+high)>>>1,row=rows.at(mid)!;if(row.top+row.height<=offset)low=mid+1;else high=mid;}
 const first=low;high=rows.length;
 while(low<high){const mid=(low+high)>>>1;if(rows.at(mid)!.top<offset+height)low=mid+1;else high=mid;}
 return first<low?{first,last:low-1}:null;
}
