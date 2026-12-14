import { layoutUiText as layoutText } from "./line-break.ts";
import {lazyRegExpTest} from "./regexp.ts";

export type TextMeasurer = (text:string)=>number;

type AtlasLines=(text:string,slot:number,width:number,limit:number,indent:number)=>string[]|null;

/** Optional short-label path for callers using ui.measureText with this slot.
 * Leave custom providers and unsupported input to measuredLines. */
export function tryAtlasLines(text:string,width:number,slot:number,limit:number,indent=0):string[]|undefined {
  const host=(globalThis as {pod?:{measureAtlasLines?:AtlasLines}}).pod;
  if(typeof host?.measureAtlasLines!=="function" || text.length>256 ||
    !Number.isInteger(slot)||slot<0||slot>255||!Number.isInteger(limit)||limit<1||limit>4 ||
    !(width>=1&&width<=1024&&indent>=0&&indent<=1024))return;
  try {
    const lines=host.measureAtlasLines(text,slot,width,limit,indent);
    if(!Array.isArray(lines)||!lines.length||lines.length>limit)return;
    for(const line of lines)if(typeof line!=="string"||line.length>text.length+1)return;
    return lines;
  } catch {
    return;
  }
}

/** Whole-prefix inline shaping with ui.measureText. Pairs are UTF-16 end
 * and width, with an optional initial [0,0] to move past an occupied line. */
export function tryAtlasRun(text:string,width:number,slot:number,left:number):number[]|undefined {
  const host=(globalThis as {pod?:{measureAtlasRun?:(text:string,slot:number,width:number,left:number)=>unknown}}).pod;
  if(typeof host?.measureAtlasRun!=='function'||!text||text.length>512||/[\r\n]/.test(text)||
    !Number.isInteger(slot)||slot<0||slot>255||!(width>=1&&width<=1024&&left>=0&&left<=1024))return;
  try{
    const pairs=host.measureAtlasRun(text,slot,width,left);
    if(!Array.isArray(pairs)||pairs.length<2||pairs.length>256||pairs.length%2)return;
    let start=0;
    for(let i=0;i<pairs.length;i+=2){
      const end=pairs[i],size=pairs[i+1];
      if(!Number.isInteger(end)||end>text.length||!Number.isFinite(size)||size<0)return;
      if(end===0&&i===0&&left>0&&size===0)continue;
      if(end<=start)return;
      const code=text.charCodeAt(end);
      if(code>=0xdc00&&code<=0xdfff&&text.charCodeAt(end-1)>=0xd800&&text.charCodeAt(end-1)<=0xdbff)return;
      start=end;
    }
    if(start===text.length)return pairs;
  }catch{return;}
}

/** Truncate only after wrapping with the same font provider used to paint. */
export function measuredLines(text:string,width:number,measure:TextMeasurer,maxLines=Infinity,firstIndent=0):string[] {
  const limit = Math.max(1, Math.trunc(maxLines)) + 1;
  let all:string[];
  if(firstIndent>0){
    const first=layoutText(text,{width:Math.max(1,width-firstIndent),measure,maxLines:1})[0]??"";
    // The first line contains no line separator, so its length also
    // indexes the original source. Let the next lazy pass handle its tail.
    const rest=text.slice(first.length);
    const skip=rest.startsWith("\r\n")?2:rest.startsWith("\r")||rest.startsWith("\n")?1:0;
    all=[first,...(rest.length?layoutText(rest.slice(skip),{width:Math.max(1,width),measure,maxLines:limit}):[])];
  } else all=layoutText(text,{width:Math.max(1,width),measure,maxLines:limit});
  if(all.length<=maxLines)return all;
  const result=all.slice(0,Math.max(1,maxLines));
  const last=Array.from(result[result.length-1]);
  while(last.length && measure(last.join("")+"…")>width-(result.length===1?firstIndent:0))last.pop();
  result[result.length-1]=last.join("")+"…";
  return result;
}
const cjk=lazyRegExpTest('[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]','u');
const mostlyCjk=(text:string)=>{const chars=Array.from(text.replace(/\s/g,""));const count=chars.filter(cjk).length;return count>=4&&count*2>=chars.length;};
export function normalizeCjkTitle(title:string):string {
  const normalized=title.replace(/\s+/g," ").trim();
  if(!mostlyCjk(normalized))return normalized;
  return normalized.replace(/ /g,(_space,offset:number)=>/[\w\-/]/.test(normalized[offset-1]??"")&&/[\w\-/]/.test(normalized[offset+1]??"")?" ":"");
}
/** Android WatchTitleFormatting first-line/other-line limits and orphan balancing. */
export function* balancedTitleMeasurements(title:string,width:number,firstWidth:number,otherWidth:number,protectedSuffix?:string,minPrefixCharsBeforeSuffix=0,normalize:(title:string)=>string=value=>value):Generator<string,string[],number> {
  const chars=Array.from(normalize(title)), result:string[]=[];
  const limits=[Math.max(1,Math.min(width,firstWidth)),Math.max(1,Math.min(width,otherWidth))];
  for(let start=0;start<chars.length;){
    const limit=limits[result.length?1:0];
    let low=start,high=chars.length;
    while(low<high){const mid=Math.floor((low+high+1)/2);if((yield chars.slice(start,mid).join(""))<=limit)low=mid;else high=mid-1;}
    const end=Math.max(start+1,low);result.push(chars.slice(start,end).join(""));start=end;
  }
  for(let index=1;index<result.length;index++){
    if(Array.from(result[index]).length!==1)continue;
    const prev=result[index-1],limit=limits[index===1?0:1];
    if((yield prev+result[index])<=limit){result[index-1]+=result[index];result.splice(index,1);index--;continue;}
    const prefix=Array.from(prev);
    if(prefix.length>1){const last=prefix.pop()!;if((yield last+result[index])<=limits[1]){result[index-1]=prefix.join("");result[index]=last+result[index];if(index>1)index-=2;}}
  }
  // Native balanceProtectedSuffixLines: keep at least N visible title chars before the hint.
  const normalized=normalize(title),last=result.length-1;
  if(protectedSuffix&&minPrefixCharsBeforeSuffix>1&&result.length>=2&&mostlyCjk(normalized.slice(0,normalized.length-protectedSuffix.length))&&result[last].endsWith(protectedSuffix)){
    const visible=(line:string)=>Array.from(line.slice(0,line.length-protectedSuffix.length).trimEnd()).filter(ch=>!/\s/.test(ch)).length;
    while(visible(result[last])<minPrefixCharsBeforeSuffix){
      const prev=Array.from(result[last-1]);if(prev.length<=1)break;
      const shifted=prev[prev.length-1]+result[last];
      if((yield shifted)>limits[last===0?0:1])break;
      prev.pop();result[last-1]=prev.join("");result[last]=shifted;
    }
  }
  return result.length?result:[""];
}

export function balancedTitleLines(title:string,width:number,measure:TextMeasurer,firstWidth:number,otherWidth:number,protectedSuffix?:string,minPrefixCharsBeforeSuffix=0,normalize:(title:string)=>string=value=>value):string[] {
 const plan=balancedTitleMeasurements(title,width,firstWidth,otherWidth,protectedSuffix,minPrefixCharsBeforeSuffix,normalize);let step=plan.next();
 while(!step.done)step=plan.next(measure(step.value));return step.value;
}
