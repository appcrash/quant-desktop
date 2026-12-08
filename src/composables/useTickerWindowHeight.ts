// useTickerWindowHeight.ts — 让行情条窗口高度自适应内容，同时允许用户自由调整尺寸。
//
// === 历史背景（为什么要这个文件） ===
//
// 行情条窗口尺寸原本写在 tauri.conf.json 里（220×40），逻辑像素不随 DPI 变化，
// 但内容的 CSS 像素高度在变：两行文本 line-height:1.4 + 上下 padding ≈ 38.8px，
// 再叠上不同缩放下的子像素取整，固定数字总会在某些缩放下把内容裁掉。所以高度
// 不能靠猜，得量。
//
// 做法：量出内容真实需要多少逻辑像素，把窗口高度设成同一个值。逻辑像素 = webview
// 的 CSS 像素，量出来的数字直接喂给 `set_ticker_size` 命令。
//
// === 现在的变化 ===
//
// 窗口不再被钉死 min/max（见 lib.rs 的 set_ticker_size），用户可以自由拖拽边缘
// 调整宽高。所以这里的策略改成：
//
// 1. **高度只增不减**：内容驱动的 set_ticker_size 只在需要**长高**时才调用，
//    不会把用户手动拉高的窗口缩回去。
// 2. **宽度由用户决定**：set_ticker_size 不传 width —— 后端会从数据库读用户
//    上次保存的宽度（见 saved_ticker_width）。
// 3. **用户 resize 后保存**：监听 Resized 事件，把用户手动设置的宽高写回库，
//    下次启动用这个值。
import { onMounted, onUnmounted, watch, type Ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { PhysicalPosition, getCurrentWindow, type Window } from '@tauri-apps/api/window';

/** 兜底下限：内容还没渲染出来时别把窗口压成 0。 */
const MIN_HEIGHT = 24;

/** 高度变化超过这个值才真的改窗口，避免亚像素抖动引发 setSize 循环。 */
const EPSILON = 0.5;

/** 用户 resize 后保存尺寸的防抖间隔（毫秒）。 */
const RESIZE_PERSIST_DELAY = 500;

/** 缩放变化后的重试节奏：间隔毫秒数 × 次数（见 scheduleRetries 注释）。 */
const RETRY_INTERVAL_MS = 150;
const RETRY_COUNT = 4;

export interface TickerWindowHeightOptions {
  /**
   * 内容就绪开关：false 期间完全不动窗口尺寸。
   *
   * TickerBar 初始加载完成前渲染的是「暂无自选」占位行，量它会把窗口先
   * 压到占位高度、真内容渲染后再弹回去（启动时 40→24→39 的跳变）。调用方
   * 在自选列表首次加载完成或初始化失败后翻成 true。
   */
  ready?: Ref<boolean>;
}

/**
 * 观察 `content` 的自然高度，并把当前窗口的高度同步成它（只增不减）。
 * 同时监听用户手动 resize，保存宽高到数据库。
 *
 * `content` 必须是**内容高度不受窗口高度影响**的元素（自身不写 height:100%），
 * 否则「量高度 → 改窗口 → 再量」会自我循环。
 */
export function useTickerWindowHeight(
  content: Ref<HTMLElement | null>,
  options?: TickerWindowHeightOptions
) {
  // 非 Tauri 环境（纯浏览器里跑 vite dev、node 单测）没有 __TAURI_INTERNALS__，
  // getCurrentWindow() 在这一步就会同步抛错。高度同步完全建立在窗口 API
  // 之上，拿不到窗口就整体停用，绝不能把组件的 setup 炸掉。
  let current: Window | null = null;
  try {
    current = getCurrentWindow();
  } catch {
    // 落到下面判空统一退出
  }
  if (!current) return;
  const appWindow = current;

  const ready = options?.ready;
  const isReady = () => ready === undefined || ready.value;

  let unlistenScale: UnlistenFn | null = null;
  let unlistenResize: UnlistenFn | null = null;
  let observerRef: ResizeObserver | null = null;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let retryTicks = 0;
  let syncRaf = 0;
  let lastApplied = 0;
  /** 已写回 `ticker_height` 的高度，避免强制同步时重复写库。 */
  let lastPersisted = 0;
  /** 已写回 `ticker_width` 的宽度，避免 resize 事件防抖期间重复写库。 */
  let lastWidthPersisted = 0;
  let disposed = false;
  /** resize 事件防抖定时器 */
  let resizePersistTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * apply 的串行化状态。
   *
   * 一条 apply 链要跨好几次异步 IPC（outerSize → set_ticker_size →
   * outerSize/outerPosition → setPosition，见下）。重试定时器、
   * `visibilitychange`、ResizeObserver/rAF 会从不同路径同时进来；两条链若在
   * 「读到旧高度、还没看到新尺寸」的窗口里交错，就会各自补偿一次 y —— 底边
   * 被多推一次，而 window_bounds 的去抖 worker 会把这个位置存进库，又变回跨重启漂移。
   * 同一时刻只跑一条链，其余合并成一次尾随调用（保留 force，重试不会被吞掉）。
   */
  let applying = false;
  let pending = false;
  let pendingForce = false;

  function measure(): number {
    const el = content.value;
    if (!el) return 0;
    // scrollHeight 取的是内容撑出来的高度，即使元素被压扁也拿得到真实值。
    return Math.max(MIN_HEIGHT, Math.ceil(el.scrollHeight));
  }

  /**
   * 串行化入口：同一时刻只跑一条 apply 链，期间到达的调用合并成一次尾随调用。
   *
   * 尾随调用保留 force —— 缩放变化那几轮重试的目标高度没变，靠 force 才能
   * 绕过 `lastApplied` 的「无变化」判断。
   */
  async function apply(force = false) {
    if (applying) {
      pending = true;
      pendingForce = pendingForce || force;
      return;
    }
    applying = true;
    try {
      await applyOnce(force);
    } finally {
      applying = false;
      if (pending && !disposed) {
        const nextForce = pendingForce;
        pending = false;
        pendingForce = false;
        void apply(nextForce);
      }
    }
  }

  /**
   * 把窗口高度设成当前内容高度，但只增不减 —— 用户手动拉高的窗口不会被
   * 自动缩回去。
   *
   * 行情条贴在屏幕右下角，但改尺寸以左上角为锚伸缩：长高会把下边缘
   * 推出屏幕，压矮则让窗口悬在半空。所以改完尺寸后按「物理高度差」把
   * y 反向挪回去，把下边缘钉在原地（新位置会被 window_bounds 的去抖 worker
   * 照常存进 SQLite）。行情条无窗口装饰（inner == outer），outerSize 量
   * 到的就是命令设的那个高度。
   */
  async function applyOnce(force = false) {
    const target = measure();
    if (target <= 0) return;
    if (!isReady()) return;
    if (!force && Math.abs(target - lastApplied) < EPSILON) return;

    // 读当前窗口高度（物理像素），用来判断是不是需要长高
    let prevHeight: number | null = null;
    let currentScale = 1;
    try {
      const outerSize = await appWindow.outerSize();
      prevHeight = outerSize.height;
      currentScale = await appWindow.scaleFactor();
    } catch {
      // 读不到就继续，但放弃锚定
    }

    // 高度只增不减：目标高度（内容需要） <= 当前高度（用户设的）时，
    // 除非是 force（缩放变化等必须同步的场景），否则跳过。
    if (!force && prevHeight !== null) {
      const currentLogicalHeight = prevHeight / currentScale;
      if (target <= currentLogicalHeight + EPSILON) {
        // 内容不需要更高 —— 不缩矮用户的窗口
        lastApplied = target;
        return;
      }
    }

    try {
      // 只传 height，不传 width —— 后端从数据库读用户上次保存的宽度。
      await invoke('set_ticker_size', { height: Math.round(target) });
      lastApplied = target;
    } catch (e) {
      // IPC 层面失败（比如窗口正在销毁），静默跳过
      console.debug('[ticker] height sync skipped:', e);
      return;
    }

    if (prevHeight !== null) {
      try {
        // 用改尺寸之后的真实高度差，而不是 target × scale 的估算：
        // 125%/150% 下取整方向未必一致，估算值会累积出 1px 漂移。
        let afterHeight = (await appWindow.outerSize()).height;
        if (afterHeight === prevHeight) {
          // 个别平台读回来的仍是旧值，退回按缩放估算（与旧实现一致）。
          afterHeight = Math.round(target * currentScale);
        }
        const growth = afterHeight - prevHeight;
        if (growth !== 0) {
          const pos = await appWindow.outerPosition();
          await appWindow.setPosition(new PhysicalPosition(pos.x, pos.y - growth));
        }
      } catch (e) {
        console.debug('[ticker] bottom-edge anchor skipped:', e);
      }
    }

    // 高度写回库：下次启动/显示前先按它设尺寸，位置才不会因为
    // 「先按配置高度建窗、再按内容长高」而每次重启向上漂移。
    // 放在锚定之后：这条写库是一次额外的异步 IPC，夹在 set_ticker_size 和
    // setPosition 之间只会拉长并发的危险窗口。
    if (Math.abs(target - lastPersisted) >= EPSILON) {
      try {
        await invoke('set_setting', { key: 'ticker_height', value: String(target) });
        lastPersisted = target;
      } catch (e) {
        console.debug('[ticker] height persist skipped:', e);
      }
    }
  }

  /**
   * 用户手动 resize 窗口后，防抖保存宽高到数据库。
   *
   * Resized 事件每帧触发，直接写库会造成大量 IPC。用定时器防抖，等用户
   * 停止调整 RESIZE_PERSIST_DELAY 毫秒后再统一写一次。
   */
  async function onUserResize() {
    if (resizePersistTimer) clearTimeout(resizePersistTimer);
    resizePersistTimer = setTimeout(async () => {
      resizePersistTimer = null;
      if (disposed) return;
      try {
        const outer = await appWindow.outerSize();
        const scale = await appWindow.scaleFactor();
        const logicalW = Math.round(outer.width / scale);
        const logicalH = Math.round(outer.height / scale);
        // 宽度：如果和上次保存的不一样就写回
        if (Math.abs(logicalW - lastWidthPersisted) >= 1) {
          await invoke('set_setting', { key: 'ticker_width', value: String(logicalW) });
          lastWidthPersisted = logicalW;
        }
        // 高度也写回（用户可能手动拉高了，我们需要记住）
        if (Math.abs(logicalH - lastPersisted) >= 1) {
          await invoke('set_setting', { key: 'ticker_height', value: String(logicalH) });
          lastPersisted = logicalH;
          // 更新 lastApplied 防止下次 applyOnce 误判
          lastApplied = logicalH;
        }
      } catch (e) {
        console.debug('[ticker] resize persist skipped:', e);
      }
    }, RESIZE_PERSIST_DELAY);
  }

  function scheduleSync() {
    if (disposed || syncRaf) return;
    syncRaf = requestAnimationFrame(() => {
      syncRaf = 0;
      if (disposed) return;
      void apply();
    });
  }

  /**
   * 缩放变化后重复下发几次窗口尺寸。
   *
   * 实测（Windows 10，125%/150% 切换）：setSize 之后系统还会在几百毫秒内二次
   * 调整窗口矩形，只调一次会被覆盖掉，所以按固定节奏补几次。每次都带 force，
   * 因为目标高度没变、缓存的 lastApplied 会把重试当成无变化而跳过。
   */
  function scheduleRetries() {
    if (retryTimer) clearInterval(retryTimer);
    retryTicks = 0;
    retryTimer = setInterval(() => {
      retryTicks += 1;
      void apply(true);
      if (retryTicks >= RETRY_COUNT) stopRetries();
    }, RETRY_INTERVAL_MS);
  }

  function stopRetries() {
    if (!retryTimer) return;
    clearInterval(retryTimer);
    retryTimer = null;
  }

  const onWindowResize = () => scheduleSync();
  const onViewportResize = () => scheduleSync();

  /**
   * 窗口从隐藏变回可见时强制同步一次。
   *
   * 隐藏期间 ResizeObserver/rAF 可能被暂停，而 apply() 已经把 lastApplied
   * 记成目标高度；不强制重来一次的话，重新显示时窗口可能仍是旧尺寸。
   */
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') void apply(true);
  };

  if (ready) {
    // 就绪翻转那一刻内容高度未必变化（不会触发 ResizeObserver），主动补一次。
    watch(ready, (v) => {
      if (v) scheduleSync();
    });
  }

  onMounted(() => {
    // 内容自身尺寸变化（字体加载完成、从"暂无自选"切到两行行情等）
    observerRef = new ResizeObserver(() => scheduleSync());
    const el = content.value;
    if (el) observerRef.observe(el);

    // 窗口/viewport 尺寸变化，含缩放切换后 webview 重排带来的变化
    window.addEventListener('resize', onWindowResize);
    window.visualViewport?.addEventListener('resize', onViewportResize);
    document.addEventListener('visibilitychange', onVisibilityChange);

    // 监听用户手动 resize 窗口 —— 保存宽高到数据库
    appWindow
      .listen<void>('resize', () => {
        onUserResize();
        // 同时让内容驱动也检查一下（缩放变化等）
        scheduleSync();
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenResize = unlisten;
      })
      .catch((e) => {
        console.debug('[ticker] resize listener unavailable:', e);
      });

    // 缩放因子变化是最直接的信号，收到就先重试一轮，再按常规路径同步一次
    appWindow
      .onScaleChanged(() => {
        scheduleRetries();
        scheduleSync();
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenScale = unlisten;
      })
      .catch((e) => {
        console.debug('[ticker] scale-change listener unavailable:', e);
      });

    void apply(true);
  });

  onUnmounted(() => {
    disposed = true;
    if (resizePersistTimer) { clearTimeout(resizePersistTimer); resizePersistTimer = null; }
    observerRef?.disconnect();
    observerRef = null;
    window.removeEventListener('resize', onWindowResize);
    window.visualViewport?.removeEventListener('resize', onViewportResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    unlistenScale?.();
    unlistenScale = null;
    unlistenResize?.();
    unlistenResize = null;
    stopRetries();
    if (syncRaf) cancelAnimationFrame(syncRaf);
    pending = false;
    pendingForce = false;
    lastApplied = 0;
  });
}
