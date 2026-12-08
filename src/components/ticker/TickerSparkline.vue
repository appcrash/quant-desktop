<script setup lang="ts">
// 行情条每行右侧的迷你分时线单元格。
//
// 每行右侧那块图：88×30 基准（见 utils/tickerSparkline），按 `--ticker-scale`
// 整体缩放 —— 基准字号 12px 对应 scale=1，字号越大图越大。缩放走 CSS
// `transform: scale()`，绘制代码完全不动（SPARKLINE_* 常量的数值空间不变）。
// 外层 `.sparkline-wrapper` 根据 scale 调整布局尺寸，让 transform 不影响 flex。
import { computed, ref, toRef } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { useTickerSparkline } from '@/composables/useTickerSparkline';
import { SPARKLINE_CANVAS_HEIGHT, SPARKLINE_CANVAS_WIDTH } from '@/utils/tickerSparkline';
import type { TickerChartStyle } from '@/utils/prefs';
import { tickerFontScale } from '@/utils/prefs';

const props = defineProps<{
  code: string;
  market: string;
  /** 画法：带 x 轴线与刻度 / 只有虚线与曲线。
   *  不叫 `style` —— 那是 Vue 特殊处理的保留名，声明成 prop 收不到值。 */
  chartStyle: TickerChartStyle;
  /** 实时行情给的兜底昨收（price - change） */
  prevClose?: number;
  /** 实时报价：在曲线末端追加一个点，让末端跟着报价的 2s 节奏动 */
  price?: number | null;
  /** 报价时间（Unix 秒）：同一天的旧报价才允许接到今天的曲线上 */
  quoteTime?: number;
}>();

const settings = useSettingsStore();
const canvasRef = ref<HTMLCanvasElement | null>(null);

/** 按当前字号算 scale factor。基准字号 12 对应 1.0。 */
const scale = computed(() => tickerFontScale(settings.tickerFontSize));

// canvas 保持 88×30 绘制，外层 wrapper 根据 scale 调布局尺寸，
// canvas 自身用 transform: scale(scale) 放大 —— 这样绘图代码完全不动。
const wrapperStyle = computed(() => ({
  width: `${SPARKLINE_CANVAS_WIDTH * scale.value}px`,
  height: `${SPARKLINE_CANVAS_HEIGHT * scale.value}px`,
}));

const canvasStyle = computed(() => ({
  width: `${SPARKLINE_CANVAS_WIDTH}px`,
  height: `${SPARKLINE_CANVAS_HEIGHT}px`,
  transform: `scale(${scale.value})`,
  transformOrigin: 'top left',
}));

useTickerSparkline({
  canvas: canvasRef,
  code: toRef(props, 'code'),
  market: toRef(props, 'market'),
  style: toRef(props, 'chartStyle'),
  prevClose: toRef(props, 'prevClose'),
  price: toRef(props, 'price'),
  quoteTime: toRef(props, 'quoteTime'),
});
</script>

<template>
  <div class="sparkline-wrapper" :style="wrapperStyle">
    <canvas ref="canvasRef" :style="canvasStyle" class="ticker-sparkline" aria-hidden="true"></canvas>
  </div>
</template>

<style scoped>
/* 外层容器：按 scale 撑开 flex 布局的占位，让 canvas 的 transform 不溢出 */
.sparkline-wrapper {
  display: block;
  flex: none;
  position: relative;
}
/* canvas：用 transform: scale 放大绘制内容。实际 CSS 尺寸固定 88×30，
   transform-origin: top left 保证缩放时左上角对齐 wrapper 的左上角。 */
.ticker-sparkline {
  display: block;
  pointer-events: none;
}
</style>
