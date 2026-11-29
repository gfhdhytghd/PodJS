import { createSignal } from "solid-js";
import { mount } from "@pocketjs/framework/solid";
import { Text, View } from "@pocketjs/framework/components";

function ButtonsPreview() {
  const [clicks, setClicks] = createSignal(0);
  const [saved, setSaved] = createSignal(false);
  const [message, setMessage] = createSignal("点击按钮，查看真实交互反馈");
  function add(curve: "circular" | "continuous") {
    const next = clicks() + 1;
    setClicks(next);
    setMessage(`${curve === "continuous" ? "Continuous" : "Circular"} 已响应 · ${next} 次`);
  }
  return <View style={{ width: 240, height: 400, bgColor: "#131117" }}>
    <Text style={{ posType: 1, insetL: 18, insetT: 14, fontSlot: 35, textColor: "#f7f3fa" }}>按钮实测</Text>
    <Text style={{ posType: 1, insetL: 173, insetT: 23, fontSlot: 33, textColor: "#b5a9bd" }}>WatchRSS</Text>
    <Text style={{ posType: 1, insetL: 18, insetT: 43, fontSlot: 33, textColor: "#b5a9bd" }}>同尺寸 132×44 · 同圆角 22</Text>

    <View style={{ posType: 1, insetL: 16, insetT: 72, width: 208, height: 88, radius: 16, cornerCurve: "continuous", bgColor: "#211e28" }} />
    <Text style={{ posType: 1, insetL: 28, insetT: 82, fontSlot: 33, textColor: "#c8bdce" }}>CIRCULAR</Text>
    <Text style={{ posType: 1, insetL: 166, insetT: 82, fontSlot: 33, textColor: "#9c91a4" }}>标准圆弧</Text>
    <View focusable accessibilityLabel="circular-add-button" class="items-center justify-center active:scale-96"
      onPress={() => add("circular")}
      style={{ posType: 1, insetL: 54, insetT: 104, width: 132, height: 44, radius: 22, cornerCurve: "circular", bgColor: "#f24f80", shadow: 2 }}>
      <Text style={{ fontSlot: 2, textColor: "#ffffff" }}>+ 添加订阅</Text>
    </View>

    <View style={{ posType: 1, insetL: 16, insetT: 170, width: 208, height: 88, radius: 16, cornerCurve: "continuous", bgColor: "#211e28" }} />
    <Text style={{ posType: 1, insetL: 28, insetT: 180, fontSlot: 33, textColor: "#c8bdce" }}>CONTINUOUS</Text>
    <Text style={{ posType: 1, insetL: 166, insetT: 180, fontSlot: 33, textColor: "#9c91a4" }}>连续曲率</Text>
    <View focusable accessibilityLabel="continuous-add-button" class="items-center justify-center active:scale-96"
      onPress={() => add("continuous")}
      style={{ posType: 1, insetL: 54, insetT: 202, width: 132, height: 44, radius: 22, cornerCurve: "continuous", bgColor: "#f24f80", shadow: 2 }}>
      <Text style={{ fontSlot: 2, textColor: "#ffffff" }}>+ 添加订阅</Text>
    </View>

    <View focusable accessibilityLabel="continuous-favorite-button" class="items-center justify-center active:scale-96"
      onPress={() => { const next = !saved(); setSaved(next); setMessage(next ? "已收藏这个样式" : "已取消收藏"); }}
      style={{ posType: 1, insetL: 16, insetT: 275, width: 208, height: 38, radius: 19, cornerCurve: "continuous", bgColor: saved() ? "#4a2439" : "#2b2635", borderWidth: 1, borderColor: saved() ? "#f24f80" : "#5b526a" }}>
      <Text style={{ fontSlot: 2, textColor: saved() ? "#ffb5cf" : "#e8dfef" }}>{saved() ? "已收藏 · 点按取消" : "+ 收藏这个样式"}</Text>
    </View>
    <View style={{ posType: 1, insetL: 16, insetT: 328, width: 208, height: 36, radius: 12, cornerCurve: "continuous", bgColor: "#211e28" }} />
    <Text style={{ posType: 1, insetL: 28, insetT: 338, fontSlot: 33, textColor: "#c8bdce" }}>{message()}</Text>
    <Text style={{ posType: 1, insetL: 40, insetT: 379, fontSlot: 33, textColor: "#8c8296" }}>原生 PodJS · 按住可看缩放</Text>
  </View>;
}
mount(() => <ButtonsPreview />);
