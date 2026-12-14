import {batch,createSignal,untrack} from 'solid-js';
/** Only mounted/retained entries own signals. A new layout updates their data
 * without changing the objects used by Solid's For. A new document scope starts
 * new owners. Optional recycling requires compatible, stateless renderers whose
 * row-dependent values all read the accessor; required keyed rows are never spares.
 */
export function createLiveWindowRows<T extends {key?:unknown},Value=T>(wrap:(read:()=>T)=>Value,equals:(a:T,b:T)=>boolean,recycleKey?:(row:T)=>unknown) {
 type Slot={write:(row:T)=>unknown;row:Value;entry:T;keep:boolean};
 let previousScope:unknown,previousSelection:readonly T[]|undefined,result:Value[]=[];
 const mounted=new Map<unknown,Slot>();
 return (selected:readonly T[],scope:unknown):Value[]=>batch(()=>{
  if(previousSelection===selected&&previousScope===scope)return result;
  previousSelection=selected;
  if(previousScope!==scope){mounted.clear();previousScope=scope;}
  // Mark surviving slots before making spares. A row entering at the
  // front must never steal a keyed owner needed later in the selection.
  for(const entry of selected){
   const slot=mounted.get(entry.key??entry);
   if(slot)slot.keep=true;
  }
  let spare:Map<unknown,Slot[]>|undefined;
  for(const [key,slot] of mounted){
   if(slot.keep){slot.keep=false;continue;}
   mounted.delete(key);
   const group=recycleKey?.(slot.entry);
   if(group===undefined||group===null)continue;
   spare??=new Map();
   const list=spare.get(group);
   if(list)list.push(slot);else spare.set(group,[slot]);
  }
  const next:Value[]=[];
  let changed=result.length!==selected.length;
  for(const entry of selected){
   const key=entry.key??entry;
   let slot=mounted.get(key);
   if(!slot&&spare){
    const group=recycleKey!(entry);
    if(group!==undefined&&group!==null)slot=spare.get(group)?.pop();
    if(slot)mounted.set(key,slot);
   }
   if(!slot){
    const [read,write]=createSignal(entry,{equals});
    slot={write,row:untrack(()=>wrap(read)),entry,keep:false};
    mounted.set(key,slot);
   }else if(slot.entry!==entry){slot.write(entry);slot.entry=entry;}
   if(slot.row!==result[next.length])changed=true;
   next.push(slot.row);
  }
  if(changed)result=next;
  return result;
 });
}
