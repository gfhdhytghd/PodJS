export interface WindowRow {top:number;height:number;retain?:boolean;key?:unknown}
export interface WindowRowList<T> {readonly length:number;at(index:number):T|undefined;indexOfKey?:(key:unknown)=>number|undefined;scope?:unknown}
const at=<T>(rows:readonly T[]|WindowRowList<T>,index:number):T=>rows.at(index)!;

interface Boundary {index:number;before:number;after:number}

/** The first included bottom and the first excluded top use opposite ties.
 * Probe the neighbor of the previous cut first. A jump still costs O(log n).
 * Store the raw cuts, independently of minimum-row padding and retention. */
function boundary<T extends WindowRow>(rows:readonly T[]|WindowRowList<T>,point:number,bottom:boolean,previous?:Boundary):Boundary {
 let lo=0,hi=rows.length,before=-Infinity,after=Infinity;
 let probe:number|undefined;
 if(previous){
  if(bottom ? point>previous.after : point>=previous.after){
   if(previous.index===hi)return previous;
   lo=previous.index+1;
   before=previous.after;
   probe=lo;
  }else if(bottom ? point<=previous.before : point<previous.before){
   if(!previous.index)return previous;
   hi=previous.index-1;
   after=previous.before;
   probe=hi-1;
  }else if(!Number.isNaN(point))return previous;
 }
 while(lo<hi){
  const mid=probe??((lo+hi)>>>1),row=at(rows,mid);
  probe=undefined;
  const value=bottom?row.top+row.height:row.top;
  if(bottom?value<point:value<=point){lo=mid+1;before=value;}
  else{hi=mid;after=value;}
 }
 return {index:lo,before,after};
}

/** Retain a bounded keyed history across indexed layouts of the same document.
 * Unkeyed lists retain their original source-replacement invalidation semantics.
 * recycleBufferRows lets a shrinking window keep contiguous mounted rows
 * for the next recycle. It never fetches unseen rows or crosses a revision.
 */
export function createWindowRows<T extends WindowRow>(extraRows=0,minRows:number|((first:number)=>number)=0,recycleBufferRows=0,reuseMinimum=false) {
 const limit=Number.isFinite(extraRows)?Math.max(0,Math.floor(extraRows)):0;
 const normalized=(value:number)=>Number.isSafeInteger(value)?Math.max(0,value):0;
 let minimum=typeof minRows==='number'?normalized(minRows):0;
 const buffer=Number.isSafeInteger(recycleBufferRows)?Math.max(0,recycleBufferRows):0;
 let source:readonly T[]|WindowRowList<T>|undefined,first=-1,end=-1,result:T[]=[];
 let startCut:Boundary|undefined,endCut:Boundary|undefined,visible:T[]=[];
 type Retained={key:unknown;row:T;index:number};
 const recent=new Map<unknown,Retained>();
 const outside:Retained[]=[];
 return (rows:readonly T[]|WindowRowList<T>,lower:number,upper:number):T[]=>{
  // A reader can fill its spare rows after first paint. Changing the
  // minimum invalidates the range even without a scroll or layout change.
  const previousMinimum=minimum,same=source===rows;
  const start:Boundary=same&&startCut&&lower>startCut.before&&lower<=startCut.after
   ?startCut:boundary(rows,lower,true,same?startCut:undefined);
  if(typeof minRows==='function')minimum=normalized(minRows(start.index));
  if(start===startCut&&previousMinimum===minimum&&endCut&&upper>=endCut.before&&upper<endCut.after)return result;
  startCut=start;
  endCut=boundary(rows,upper,false,same?endCut:undefined);
  let nextEnd=Math.min(rows.length,Math.max(endCut.index,startCut.index+minimum));
  let nextFirst=Math.max(0,Math.min(startCut.index,nextEnd-minimum));
  if(reuseMinimum&&minimum&&same&&previousMinimum===minimum&&nextEnd-nextFirst===minimum&&endCut.index-startCut.index<minimum){
   // The minimum adds rows beyond overscan. Only shift this padding when
   // needed to cover an edge, especially after a small direction reversal.
   // New layouts, jumps and a changed reserve use leading-edge alignment.
   const earliest=Math.max(0,endCut.index-minimum);
   if(first<endCut.index&&end>startCut.index){
    nextFirst=Math.min(nextFirst,Math.max(first,earliest));
    nextEnd=nextFirst+minimum;
   }
  }
  if(buffer&&same&&nextFirst<nextEnd&&nextFirst<end&&nextEnd>first){
   // The two overscan edges often cross a row on different frames. Keep
   // its owner alive so the entering row can reuse it on the next tick.
   const missing=Math.min(buffer,end-first-(nextEnd-nextFirst));
   if(missing>0){
    const before=Math.min(missing,Math.max(0,nextFirst-first));
    nextFirst-=before;
    nextEnd+=Math.min(missing-before,Math.max(0,end-nextEnd));
   }
  }
  if(same&&first===nextFirst&&end===nextEnd)return result;
  if(!same){
   const indexed=rows as WindowRowList<T>,old=source as WindowRowList<T>|undefined;
   if(indexed.indexOfKey&&old?.indexOfKey&&indexed.scope===old.scope){
    for(const key of recent.keys()){
     const index=indexed.indexOfKey(key);
     const row=index===undefined?undefined:at(rows,index);
     if(row?.retain&&index!==undefined)recent.set(key,{key,row,index});
     else recent.delete(key);
    }
   }else recent.clear();
   source=rows;
  }
  // Indexed sources can construct a positioned entry on every at(). Only
  // reuse rows within the same immutable layout, never across revisions.
  const next:T[]=[];
  let retainedIndex=0;
  for(let i=nextFirst;i<nextEnd;i++){
   if(same&&i>=first&&i<end)next.push(visible[i-first]!);
   else{
    while(retainedIndex<outside.length&&outside[retainedIndex]!.index<i)retainedIndex++;
    const retained=outside[retainedIndex];
    next.push(same&&retained?.index===i?retained.row:at(rows,i));
   }
  }
  first=nextFirst;end=nextEnd;visible=next;
  if(!limit)return result=visible;

  for(let i=first;i<end;i++){
   const row=visible[i-first]!;
   if(row.retain){
    const key=row.key??row;
    recent.delete(key);
    recent.set(key,{key,row,index:i});
   }
  }
  outside.length=0;
  for(const item of recent.values())if(item.index<first||item.index>=end)outside.push(item);
  // Map iteration is recency order. Only sort the bounded offscreen rows.
  const discard=outside.length-limit;
  for(let i=0;i<discard;i++)recent.delete(outside[i]!.key);
  if(discard>0)outside.splice(0,discard);
  outside.sort((a,b)=>a.index-b.index);
  const kept:T[]=[];
  let i=0;
  while(i<outside.length&&outside[i]!.index<first)kept.push(outside[i++]!.row);
  for(const row of visible)kept.push(row);
  while(i<outside.length)kept.push(outside[i++]!.row);
  if(result.length!==kept.length||kept.some((row,index)=>row!==result[index]))result=kept;
  return result;
 };
}
