import {textParagraphs} from "./text-paragraphs.ts";
export interface LayoutOptions {width:number;measure:(text:string)=>number;maxLines?:number}
import {lazyRegExpTest} from "./regexp.ts";
const cjk = lazyRegExpTest('[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303f]','u');
// Same small cluster set on hosts without Intl.Segmenter. Keep indices
// into the original paragraph instead of allocating every unseen cluster.
function clusterEnd(value:string,start:number):number {
  let code=value.codePointAt(start)!;
  let end=start+(code>0xffff?2:1);
  while(end<value.length){
    const next=value.codePointAt(end)!;
    if(code!==0x200d&&next!==0x200d&&next!==0xfe0f&&
      !(next>=0x300&&next<=0x36f||next>=0x1ab0&&next<=0x1aff||
        next>=0x1dc0&&next<=0x1dff||next>=0x20d0&&next<=0x20ff))break;
    code=next;end+=code>0xffff?2:1;
  }
  return end;
}

export function layoutText(text:string,options:LayoutOptions):string[]{
  const lines:string[]=[];
  // Zero means unlimited, negative values retain Array.slice semantics.
  const limit=options.maxLines?Math.trunc(options.maxLines):Infinity;
  if(limit===0)return lines;
  for(const paragraph of textParagraphs(text)){
    // [start,committed) is the line, [committed,at) the pending spaces.
    let start=0,committed=0;
    for(let at=0;at<paragraph.length;){
      const end=clusterEnd(paragraph,at);
      if(options.measure(paragraph.slice(start,end))>options.width&&committed>start){
        lines.push(paragraph.slice(start,committed));
        if(lines.length===limit)return lines;
        start=committed;committed=end;
      }else{
        const cluster=paragraph.slice(at,end);
        if(!/\s/u.test(cluster)||cjk(cluster))committed=end;
      }
      at=end;
    }
    lines.push(paragraph.slice(start));
    if(lines.length===limit)return lines;
  }
  return limit<0?lines.slice(0,limit):lines;
}

export interface AtlasWrapOptions {width:number;fontSlot:number;scale?:number;tracking?:number;measure:(text:string)=>number}
/** Native fast path is bounded; arbitrary measurers keep the portable layout. */
export function wrapAtlasText(text:string,options:AtlasWrapOptions):string[]{
 const native=(globalThis as {pod?:{wrapAtlasTextChunk?:(text:string,slot:number,width:number,scale:number,tracking:number)=>string[]|null|undefined}}).pod?.wrapAtlasTextChunk;
 if(typeof native==='function'&&text.length<=4096){const lines=native(text,options.fontSlot,options.width,options.scale??1,options.tracking??0);if(Array.isArray(lines))return lines;}
 return layoutText(text,{width:options.width,measure:options.measure});
}
