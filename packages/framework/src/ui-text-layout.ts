import type {LayoutOptions} from "./text-wrap.ts";
import {lazyRegExpTest} from "./regexp.ts";
import {textParagraphs} from "./text-paragraphs.ts";
const forbiddenStart=lazyRegExpTest("^[\\p{Mark}\\u200d\\ufe0f，。！？：；、）》】」』”’…％%.,!?;:)/\\]}]","u");
const forbiddenEnd=/^[（《【「『“‘(\[{]$/u;
const word=/^[A-Za-z0-9]$/;
const nextPoint=(text:string,at:number)=>at+(text.codePointAt(at)!>0xffff?2:1);
function previousPoint(text:string,at:number){
 const last=text.charCodeAt(at-1);
 return last>=0xdc00&&last<=0xdfff&&text.codePointAt(at-2)!>0xffff?at-2:at-1;
}
/** Android-style UI wrapping: keep closing punctuation off the next line and Latin words together. */
export function watchUiLines(text:string,options:LayoutOptions):string[]{
 const lines:string[]=[];
 const max=options.maxLines;
 const limit=max&&max>0?Math.trunc(max):Infinity;
 if(!limit)return lines;
 for(const paragraph of textParagraphs(text)){
  if(!paragraph.length){
   lines.push("");
   if(lines.length>=limit)return lines;
   continue;
  }
  for(let start=0;start<paragraph.length;){
   // Measure the exact same candidates by UTF-16 range, including an
   // over-wide first point. Only ASCII can be part of a word here.
   const firstEnd=nextPoint(paragraph,start);
   let end=firstEnd;
   while(end<paragraph.length){
    const next=nextPoint(paragraph,end);
    if(!(options.measure(paragraph.slice(start,next))<=options.width))break;
    end=next;
   }
   if(end<paragraph.length){
    while(end>firstEnd&&(forbiddenStart(paragraph.slice(end,nextPoint(paragraph,end)))||forbiddenEnd.test(paragraph[end-1]!)))end=previousPoint(paragraph,end);
    if(word.test(paragraph[end-1]!)&&word.test(paragraph[end]!)){
     let boundary=end-1;
     while(boundary>start&&word.test(paragraph[boundary-1]!))boundary--;
     if(boundary>start)end=boundary;
    }
   }
   lines.push(paragraph.slice(start,end).trimEnd());
   if(lines.length>=limit)return lines;
   start=end;
   while(start<paragraph.length&&(paragraph[start]===" "||paragraph[start]==="\t"))start++;
  }
 }
 return max&&max<0?lines.slice(0,max):lines;
}
