/** Same paragraphs as normalizing CRLF/CR to LF and splitting on LF.
 * Keep both cursors so a missing delimiter is never searched for again.
 * A bounded preview need not allocate strings for every hidden line. */
export function* textParagraphs(text:string):Generator<string> {
  let from=0,cr=text.indexOf("\r"),lf=text.indexOf("\n");
  while(cr>=0||lf>=0){
    const end=lf<0||cr>=0&&cr<lf?cr:lf;
    yield text.slice(from,end);
    from=end+1;
    if(end===cr){
      if(lf===from)from++;
      cr=text.indexOf("\r",from);
    }
    if(lf>=0&&lf<from)lf=text.indexOf("\n",from);
  }
  yield text.slice(from);
}
