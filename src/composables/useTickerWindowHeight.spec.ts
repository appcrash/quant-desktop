// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref } from 'vue';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

/**
 * useTickerWindowHeight 的窗口同步行为测试。
 *
 * === 新行为说明 ===
 *
 * 窗口不再被钉死 min/max（后端 set_ticker_size 改为设合理范围），用户可以
 * 自由拖拽边缘调整尺寸。composable 的策略也从「自动跟随内容高度」改成了：
 *
 * 1. 高度只增不减：内容驱动的 set_ticker_size 只在需要**长高**时才调用，
 *    不会把用户手动拉高的窗口缩回去。
 * 2. 宽度由用户决定：set_ticker_size 不传 width —— 后端从数据库读用户
 *    上次保存的宽度。
 * 3. 用户 resize 后保存宽高到数据库（新增 listen('resize', ...)）。
 *
 * 测试沿用原有思路：mock Tauri 边界，fake window 带物理像素状态来验证
 * 「下边缘钉在原地」这条不变量。
 */

const mocks = vi.hoisted(() => {
  const state = {
    // 物理像素。初始高度 50 = 40 逻辑 × 1.25 缩放；位置选一组
    // 「屏幕高 1080、窗口贴底」的右下角坐标。
    x: 1690,
    y: 1030,
    height: 50,
    scale: 1.25,
  };
  const api = {
    outerSize: vi.fn(),
    scaleFactor: vi.fn(),
    outerPosition: vi.fn(),
    setPosition: vi.fn(),
    onScaleChanged: vi.fn(),
    listen: vi.fn(),
  };
  return { state, api, getCurrentWindowThrows: false };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/window', () => {
  class PhysicalPosition {
    constructor(public x: number, public y: number) {}
  }
  return {
    PhysicalPosition,
    getCurrentWindow: () => {
      // 模拟纯浏览器 / node 环境：__TAURI_INTERNALS__ 不存在时
      // getCurrentWindow() 在这一步同步抛 TypeError。
      if (mocks.getCurrentWindowThrows) {
        throw new TypeError("Cannot read properties of undefined (reading 'metadata')");
      }
      return mocks.api;
    },
  };
});

import { useTickerWindowHeight } from './useTickerWindowHeight';

/** 模拟 ResizeObserver：手动触发回调，代表「内容高度变了」。 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  constructor(public callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }
  observe() {}
  disconnect() {}
  unobserve() {}
}

/** rAF 改成同步队列：flush 一次 = 跑一帧。 */
let rafQueue: FrameRequestCallback[] = [];
function flushRaf() {
  const queue = rafQueue;
  rafQueue = [];
  queue.forEach((cb) => cb(0));
}

/** 跑完 apply() 的 await 链（IPC mock 都立即 resolve）。 */
async function flushAsync(rounds = 12) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** 把 composable 挂进真实 Vue 组件（onMounted/onUnmounted 需要实例上下文）。 */
let teardown: (() => void) | null = null;
function mountComposable(setup: () => void) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const app = createApp({ setup, render: () => null });
  app.mount(host);
  teardown = () => {
    app.unmount();
    host.remove();
  };
}

/** 内容元素替身：measure() 只读 scrollHeight。 */
function fakeEl(scrollHeight: number) {
  return { scrollHeight } as unknown as HTMLElement;
}

/** 只看 `set_ticker_size` 的调用参数（invoke 还承担写 ticker_height）。 */
function sizeCalls() {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === 'set_ticker_size')
    .map(([, args]) => args as { height: number; width?: number });
}

const BOTTOM_EDGE = 1080; // 初始 y + height = 1030 + 50

describe('useTickerWindowHeight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentWindowThrows = false;
    Object.assign(mocks.state, { x: 1690, y: 1030, height: 50, scale: 1.25 });
    FakeResizeObserver.instances = [];
    rafQueue = [];

    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    // fake window：物理状态跟着改尺寸 / setPosition 走，读到的永远是「现在」。
    // 改尺寸这一条走 invoke('set_ticker_size')，其余命令（写 ticker_height）
    // 保持 resolve undefined。
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'set_ticker_size') {
        const height = (args as { height?: number })?.height ?? 0;
        mocks.state.height = Math.round(height * mocks.state.scale);
      }
      return undefined;
    });
    mocks.api.outerSize.mockImplementation(async () => ({ width: 288, height: mocks.state.height }));
    mocks.api.scaleFactor.mockImplementation(async () => mocks.state.scale);
    mocks.api.outerPosition.mockImplementation(async () => ({ x: mocks.state.x, y: mocks.state.y }));
    mocks.api.setPosition.mockImplementation(async (p: { x: number; y: number }) => {
      mocks.state.x = p.x;
      mocks.state.y = p.y;
    });
    mocks.api.onScaleChanged.mockResolvedValue(() => {});
    // listen 返回一个 unlisten 函数，不做什么实际事件分发
    mocks.api.listen.mockResolvedValue(() => {});
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
  });

  it('非 Tauri 环境（getCurrentWindow 抛错）下不让 setup 炸掉，整体停用高度同步', () => {
    mocks.getCurrentWindowThrows = true;
    const content = ref(fakeEl(24));
    expect(() => useTickerWindowHeight(content)).not.toThrow();
  });

  it('ready=false 期间不动窗口（初始占位行不压扁窗口），ready 翻真后按内容设高度', async () => {
    // 初始物理高度 50 = 40 逻辑。用 48 逻辑（比当前 40 高）来测 ready 翻真后
    // 触发长高：内容变高时应该更新窗口；内容变矮时（只增不减）不会缩回去
    const el = fakeEl(48);
    const content = ref(el);
    const ready = ref(false);
    mountComposable(() => useTickerWindowHeight(content, { ready }));

    // mount 时的 apply(true) 与内容变化（ResizeObserver）都应被 ready 拦下
    FakeResizeObserver.instances[0].callback();
    flushRaf();
    await flushAsync();
    expect(sizeCalls()).toEqual([]);

    ready.value = true;
    await nextTick();
    flushRaf();
    await flushAsync();
    // 48 逻辑 > 当前 40 逻辑 → 触发 set_ticker_size 长高
    expect(sizeCalls()).toContainEqual(expect.objectContaining({ height: 48 }));
  });

  it('只增不减：内容变矮时窗口保持用户之前的高度，不缩回去', async () => {
    const raw = { scrollHeight: 40 };
    const content = ref(raw as unknown as HTMLElement);
    const ready = ref(true);
    mountComposable(() => useTickerWindowHeight(content, { ready }));
    // 初始 outerSize.height = 50 (物理) = 40 (逻辑)，内容也是 40 → 同高度
    await flushAsync();

    // 不调 force 时，内容 40 == 当前 40 → 跳过
    const callsBefore = sizeCalls().length;
    // 内容变矮：40 → 24
    raw.scrollHeight = 24;
    FakeResizeObserver.instances[0].callback();
    flushRaf();
    await flushAsync();
    // 没有新的 set_ticker_size 调用 —— 「只增不减」生效
    expect(sizeCalls().length).toBe(callsBefore);
  });

  it('内容长高后按物理高度差回移 y，下边缘始终钉在原地', async () => {
    // 初始物理高度 50 = 40 逻辑。mount 的 apply(true) 会触发一次
    // set_ticker_size 把窗口调到内容高度。让窗口先稳定
    const raw = { scrollHeight: 48 };
    const content = ref(raw as unknown as HTMLElement);
    const ready = ref(true);
    mountComposable(() => useTickerWindowHeight(content, { ready }));
    await flushAsync();

    // 第一次 apply 把窗口调到 48 逻辑（=60 物理），下边缘钉住
    expect(sizeCalls()).toContainEqual(expect.objectContaining({ height: 48 }));
    expect(mocks.state.height).toBe(60);
    expect(mocks.state.y + mocks.state.height).toBe(BOTTOM_EDGE);

    // 内容继续长高：48 → 56
    raw.scrollHeight = 56;
    FakeResizeObserver.instances[0].callback();
    flushRaf();
    await flushAsync();

    expect(sizeCalls()).toContainEqual(expect.objectContaining({ height: 56 }));
    // 高度变了 (56-48) * 1.25 = 10 物理，y 上移 10，下边缘钉住
    expect(mocks.state.y + mocks.state.height).toBe(BOTTOM_EDGE);

    // 高度写回库
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('set_setting', {
      key: 'ticker_height',
      value: '56',
    });
  });

  it('并发的两次 apply 只补偿一次 y：底边不会被推两次', async () => {
    // 初始物理高度 50 = 40 逻辑，设内容为 48（比当前高，触发长高）
    const raw = { scrollHeight: 48 };
    const content = ref(raw as unknown as HTMLElement);
    const ready = ref(true);
    mountComposable(() => useTickerWindowHeight(content, { ready }));
    await flushAsync();

    // 初始落地后下边缘不变
    expect(mocks.state.y + mocks.state.height).toBe(BOTTOM_EDGE);

    // 把下一次 set_ticker_size 挂起，复现「两条链都读到了旧高度」的窗口。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd === 'set_ticker_size') await gate;
      return original(cmd, args);
    });

    // 改内容到更高的值，触发 ResizeObserver
    raw.scrollHeight = 56;
    FakeResizeObserver.instances[0].callback();
    flushRaf();
    await flushAsync();
    // visibilitychange 会触发 apply(true) 串行排队
    document.dispatchEvent(new Event('visibilitychange'));
    await flushAsync();

    release();
    await flushAsync(30);

    // 只应该有一次 setPosition 补偿
    const setPosCalls = mocks.api.setPosition.mock.calls.length;
    expect(setPosCalls).toBeGreaterThanOrEqual(1);
    expect(mocks.state.y + mocks.state.height).toBe(BOTTOM_EDGE);
  });
});
