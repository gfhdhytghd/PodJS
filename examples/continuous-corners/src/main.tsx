import { createSignal, Show } from "solid-js";
import { mount } from "@pocketjs/framework/solid";
import { Text, View, Image } from "@pocketjs/framework/components";
import { getOps } from "@pocketjs/framework/host";
import type { NodeMirror } from "@pocketjs/framework/renderer";

function Preview() {
  const [page,setPage]=createSignal(0), [taps,setTaps]=createSignal(0), [probe,setProbe]=createSignal("Tap probe to compare ink / bounds");
  let target: NodeMirror | undefined;
  const text=(label:string,x:number,y:number,slot=33,color="#d1d1dc")=><Text style={{posType:1,insetL:x,insetT:y,fontSlot:slot,textColor:color}}>{label}</Text>;
  const box=(curve:"circular"|"continuous",x:number,y:number,w:number,h:number,r:number,color="#ab98ff")=><View style={{posType:1,insetL:x,insetT:y,width:w,height:h,radius:r,cornerCurve:curve,bgColor:color}}/>;
  return <View style={{width:240,height:400,bgColor:"#15151d"}}>
    {text("Continuous corners",14,12,35,"#ffffff")}
    {text("Android Vulkan / quartic curve / local preview",14,38)}
    {["Shape","Paint","Clip","Input"].map((label,index)=><View focusable accessibilityLabel={`page-${index}`} onPress={()=>setPage(index)} style={{posType:1,insetL:12+index*57,insetT:61,width:51,height:28,radius:8,bgColor:page()===index?"#6954d1":"#2a2a38"}}>{text(label,9,6)}</View>)}
    <Show when={page()===0}>
      {text("circular   132 x 44, radius 22",26,105)}
      {box("circular",26,124,132,44,22)}
      {text("continuous   same size and radius",26,184)}
      {box("continuous",26,203,132,44,22)}
      {text("square + vertical: circular / continuous",14,267)}
      {box("circular",16,290,44,44,22)}{box("continuous",72,290,44,44,22)}
      {box("circular",145,284,28,64,14)}{box("continuous",190,284,28,64,14)}
      {text("u^4 + v^4 <= 1; not an Apple curve clone",14,369)}
    </Show>
    <Show when={page()===1}>
      {text("gradient + semi-transparent border",18,105)}
      <View style={{posType:1,insetL:26,insetT:125,width:184,height:52,radius:26,cornerCurve:"continuous",gradDir:3,gradFrom:"#ff9770",gradTo:"#8c77ff",borderWidth:2,borderColor:"#ffffff88"}}/>
      {text("transparent ring (centre stays transparent)",18,193)}
      <View style={{posType:1,insetL:26,insetT:214,width:184,height:52,radius:26,cornerCurve:"continuous",borderWidth:3,borderColor:"#b9aaff"}}/>
      {text("shadow + 0.96 press scale",18,282)}
      <View focusable class="active:scale-96" onPress={()=>setTaps(taps()+1)} style={{posType:1,insetL:26,insetT:304,width:184,height:44,radius:22,cornerCurve:"continuous",bgColor:"#ab98ff",shadow:3}}/>
      {text(`Presses: ${taps()}`,18,370)}
    </Show>
    <Show when={page()===2}>
      {text("image inside continuous overflow clip",18,104)}
      <View style={{posType:1,insetL:26,insetT:126,width:184,height:64,radius:32,cornerCurve:"continuous",overflow:1}}><Image src="checker.png" style={{width:184,height:64}}/></View>
      {text("nested clip / partially outside parent",18,207)}
      <View style={{posType:1,insetL:26,insetT:228,width:184,height:78,radius:28,cornerCurve:"continuous",overflow:1,bgColor:"#30294f"}}>
        <View style={{posType:1,insetL:-14,insetT:-8,width:148,height:68,radius:30,cornerCurve:"continuous",overflow:1}}><Image src="checker.png" style={{width:160,height:80}}/></View>
      </View>
      {text("nonuniform scale 0.75 x 1.0",18,327)}
      <View style={{posType:1,insetL:26,insetT:346,width:184,height:32,radius:16,cornerCurve:"continuous",scaleX:0.75,bgColor:"#ab98ff"}}/>
    </Show>
    <Show when={page()===3}>
      {text("Touch bounds remain rectangular",18,108,33)}
      {text("Tap near a corner, or press and hold",18,136)}
      <View focusable accessibilityLabel="continuous-touch-target" ref={n=>{target=n;}} class="active:scale-96" onPress={()=>setTaps(taps()+1)} style={{posType:1,insetL:26,insetT:168,width:132,height:44,radius:22,cornerCurve:"continuous",bgColor:"#ab98ff"}}/>
      {text(`Touch count: ${taps()}`,18,230,33)}
      <View focusable accessibilityLabel="probe-hit-test" onPress={()=>{
        const ops=getOps();const ink=ops.hitTest(26.5,168.5);const bounds=ops.hitTestBounds(26.5,168.5);
        setProbe(`corner: ink=${ink===target?.id?"yes":"no"}, bounds=${bounds===target?.id?"yes":"no"}`);
      }} style={{posType:1,insetL:18,insetT:266,width:204,height:38,radius:12,bgColor:"#3c355a"}}>{text("Probe corner (0.5, 0.5)",16,10)}</View>
      <Text style={{posType:1,insetL:18,insetT:326,fontSlot:33,textColor:"#d1d1dc"}}>{probe()}</Text>
      {text("Precise ink excludes the empty corner",18,362)}
    </Show>
  </View>;
}
mount(()=><Preview/>);
