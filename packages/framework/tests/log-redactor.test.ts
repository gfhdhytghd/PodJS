import {expect,test} from 'bun:test';
import {createLogRedactor,FileLogger} from '../src/logging.ts';

const options={sensitivePattern:'password|key|auth_v1|[A-Za-z0-9_-]*token'};
const redact=createLogRedactor(options);
const time='[2026-12-13 01:02:03.456] [D] [App] ';
const many=(time+'开始，已读取 120 条消息。\n').repeat(360);

test('the fast path never bypasses an applicable rule',()=>{
 const reference=createLogRedactor({sensitivePattern:'(?:'+options.sensitivePattern+')'});
 const values=['','无异常','a-b.C+d://host/path?query','/path?query','notBearer a','BEARER b','Key: v',
  'sEt-CoOkIE: value','pAsSwOrD="v"','foo-Bar_tOkEn: value','Åcookie : one','AUTH_v1=value',
  'proxy-authorization: x','{"key":"a"}','userTOKEN \t = \nvalue','Cookie:\nvalue\nnext','url://me@server/path'];
 for(const a of values)for(const b of values)for(const sep of ['',' ', '\n','\r\n']){
  const s=time+a+sep+b;
  expect(redact(s)).toBe(reference(s));
 }
 const custom=createLogRedactor({sensitivePattern:'na(?:me|mes)|id\\d+',headerPattern:'x-[ab]'});
 expect(custom('x-b: one\nid8=two names=three')).toBe('x-b:<redacted>\nid8=<redacted> names=<redacted>');
 expect(custom.redactStored).toBeUndefined();
});

test('file slices match whole input across multiline assignments, CRLF and partial records',async()=>{
 const stored=redact.redactStored!;
 for(const sep of ['\n','\r\n']){
  for(const tail of ['cookie:','schedule','Bearer','key=', 'auth_v1 :   ','url://host/a?x','"password"','key="left','[','../path?foo','\uD834']){
   const text=many+tail+sep+time+'KEY="next" foo-token=1\n'+many+tail+sep+'[no timestamp] key=x'+sep+many;
   expect(await stored(text)).toBe(redact(text));
  }
 }
 const long='x'.repeat(50000)+' cookie: value\nkey =\n[body]';
 expect(await stored(long)).toBe(redact(long));
});

test('migration yields to input and stays ahead of queued writes and reads',async()=>{
 let text=many.repeat(4)+'password=synthetic\n';
 const trace:string[]=[];
 const logger=new FileLogger({
  async size(){return text.length;},async read(){return text;},
  async replace(s){trace.push('replace');text=s;},async append(s){trace.push('append');text+=s;},
 },{redact,maxBytes:1<<20,trim:()=>'',writeFailureMessage:'failed'});
 const ready=logger.init();
 logger.i('Test','key=value');
 const result=logger.readLogs();
 setTimeout(()=>trace.push('input'),0);
 await ready;
 expect(await result).toBe(text);
 expect(trace).toEqual(['input','replace','append']);
 expect(text).not.toContain('synthetic');
 expect(text).toEndWith('key=<redacted>\n');
});
