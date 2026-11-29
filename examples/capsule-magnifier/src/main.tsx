import { createSignal } from "solid-js";
import { mount } from "@pocketjs/framework/solid";
import { Text, View } from "@pocketjs/framework/components";

type Curve = "circular" | "continuous";
interface CapsuleProps {
  curve: Curve;
  x: number;
  y: number;
  width?: number;
  height?: number;
  zoom?: number;
  onPress?: () => void;
}

// One application-level Capsule for both originals and magnified contours.
// The local radius is always half the shorter dimension.
function Capsule(props: CapsuleProps) {
  const width = props.width ?? 132, height = props.height ?? 44;
  const transform = props.zoom ? { scale: props.zoom, originX: -0.5, originY: -0.5 } : {};
  return <View focusable={!!props.onPress} onPress={props.onPress}
    accessibilityLabel={props.onPress ? `${props.curve}-capsule` : undefined}
    class="items-center justify-center active:scale-96"
    style={{ posType: 1, insetL: props.x, insetT: props.y, width, height,
      radius: Math.min(width, height) / 2, cornerCurve: props.curve,
      bgColor: "#f24f80", overflow: 1, ...transform }}>
    {props.zoom ? <View style={{posType:1,insetL:0,insetT:0,width,height,bgColor:"#f24f80",hitPass:1}} /> : null}
    <Text style={{ fontSlot: 2, textColor: "#ffffff" }}>Capsule</Text>
  </View>;
}

function Magnifier(props: { curve: Curve; buttonY: number; lensY: number; lensX?: number; sampleX?: number }) {
  const size = 70, zoom = 32;
  const lensX = props.lensX ?? 156;
  // Focus near the straight/curved transition. Quantize to 1/zoom so the
  // enlarged bounds stay integral in the existing clip command format.
  const sampleX = props.sampleX ?? 113.03125, sampleY = 0.375;
  const markerX = 18+sampleX, markerY = props.buttonY+sampleY;
  const lineX = markerX+4, lineY = markerY;
  const dx = lensX-lineX, dy = props.lensY+35-lineY;
  return <>
    <View style={{ posType: 1, insetL: markerX-4, insetT: markerY-4,
      width: 8, height: 8, radius: 4, borderWidth: 0.8, borderColor: "#fbe2ef", hitPass: 1 }} />
    <View style={{ posType: 1, insetL: lineX, insetT: lineY,
      width: Math.hypot(dx,dy), height: 0.8, rotate: Math.atan2(dy,dx)*180/Math.PI,
      originX: -0.5, originY: -0.5, bgColor: "#b9a8c5", hitPass: 1 }} />
    <View style={{ posType: 1, insetL: lensX+58, insetT: props.lensY + 59,
      width: 20, height: 4, radius: 2, rotate: 45, originX: -0.5, originY: -0.5, bgColor: "#81738e", hitPass: 1 }} />
    <View style={{ posType: 1, insetL: lensX, insetT: props.lensY,
      width: size, height: size, radius: size / 2, cornerCurve: "circular",
      overflow: 1, bgColor: "#302936", hitPass: 1 }}>
      <Capsule curve={props.curve} x={size / 2 - sampleX * zoom}
        y={size / 2 - sampleY * zoom} zoom={zoom} />
    </View>
    <View style={{posType:1,insetL:lensX,insetT:props.lensY,width:size,height:size,radius:size/2,borderWidth:1,borderColor:"#bfb0ca",hitPass:1}} />
    <View style={{posType:1,insetL:lensX+31,insetT:props.lensY+34.75,width:8,height:0.5,bgColor:"#ffffff90",hitPass:1}} />
    <View style={{posType:1,insetL:lensX+34.75,insetT:props.lensY+31,width:0.5,height:8,bgColor:"#ffffff90",hitPass:1}} />
    <View style={{ posType: 1, insetL: lensX+36, insetT: props.lensY + 57,
      width: 32, height: 16, radius: 8, bgColor: "#4b2a40", hitPass: 1 }} />
    <Text style={{ posType: 1, insetL: lensX+41, insetT: props.lensY + 58, fontSlot: 33, textColor: "#ffd9e8", hitPass: 1 }}>32×</Text>
  </>;
}

function Comparison() {
  const [count, setCount] = createSignal(0);
  const [message, setMessage] = createSignal("点击 Capsule 可测试反馈");
  function clicked(curve: Curve) {
    const next = count() + 1; setCount(next);
    setMessage(`${curve} · 已点击 ${next} 次`);
  }
  return <View style={{ width: 240, height: 400, bgColor: "#131117" }}>
    <Text style={{ posType: 1, insetL: 16, insetT: 12, fontSlot: 35, textColor: "#f7f3fa" }}>Capsule 对比</Text>
    <Text style={{ posType: 1, insetL: 18, insetT: 45, fontSlot: 33, textColor: "#b9acbf" }}>132 × 44 / radius 22 / zoom 32×</Text>

    <View style={{ posType: 1, insetL: 12, insetT: 70, width: 216, height: 108, radius: 16, cornerCurve: "continuous", bgColor: "#211e28" }} />
    <Text style={{ posType: 1, insetL: 20, insetT: 79, fontSlot: 33, textColor: "#c8bdce" }}>CIRCULAR · 标准圆弧</Text>
    <Capsule curve="circular" x={18} y={104} onPress={() => clicked("circular")} />
    <Magnifier curve="circular" buttonY={104} lensY={93} lensX={146} sampleX={111.03125} />

    <View style={{ posType: 1, insetL: 12, insetT: 195, width: 216, height: 108, radius: 16, cornerCurve: "continuous", bgColor: "#211e28" }} />
    <Text style={{ posType: 1, insetL: 20, insetT: 204, fontSlot: 33, textColor: "#c8bdce" }}>CONTINUOUS · 连续曲率</Text>
    <Capsule curve="continuous" x={18} y={229} onPress={() => clicked("continuous")} />
    <Magnifier curve="continuous" buttonY={229} lensY={218} />

    <Text style={{ posType: 1, insetL: 18, insetT: 319, fontSlot: 33, textColor: "#b9acbf" }}>同一组件 · 同尺寸 · 同颜色</Text>
    <Text style={{ posType: 1, insetL: 18, insetT: 341, fontSlot: 33, textColor: "#8f839b" }}>32× 局部放大连接处</Text>
    <Text style={{ posType: 1, insetL: 18, insetT: 374, fontSlot: 33, textColor: "#d6c6df" }}>{message()}</Text>
  </View>;
}
mount(() => <Comparison />);
