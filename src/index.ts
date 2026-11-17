/**
 * 对外入口（UMD）。
 *
 * 插进来就完事，没有任何需要调用的 API，也不提供卸载：
 *   1. 脚本一加载立即接管 console / my.request / 游戏日志总线，把最早的日志全部缓存下来；
 *   2. 等宿主（如 Cocos 的 web-adapter）建好自己的上屏 canvas 之后，再创建离屏画布
 *      挂出可拖拽悬浮按钮，避免抢占“第一个 canvas 即上屏画布”的名额。
 *
 * 所有可调项都在面板标题栏的「设置」里，且会写进本地存储；全局只保留一个实例，
 * 同一份脚本被加载两次时第二份直接静默退出，不会把 console 包两遍。
 */
import { bindResize, bindTouch, createOverlayCanvas, getMyApi, getScreenSize, readStorage, resizeCanvas, writeStorage } from './env';
import { LogStore, interceptConsole } from './console';
import type { ConsolePatch } from './console';
import { LogPanelView } from './ui';
import { createPresenter } from './presenter';
import type { Presenter } from './presenter';
import { interceptNetwork, NetStore } from './network';
import { interceptErrors, subscribeLogBus } from './hooks';
import { DEFAULT_SETTINGS, loadSettings } from './settings';
import type { PanelSettings } from './settings';

export interface LogPanelApi {
  /** 产物版本号，构建时从 package.json 注入，真机上用它确认跑的是哪一次构建 */
  readonly version: string;
}

/** 等待宿主上屏 canvas 的最长时间：超过就认为没有引擎占位，自己直接建 canvas */
const HOST_WAIT_TIMEOUT = 1000;
const HOST_POLL_INTERVAL = 50;
/** 排除词存在本地存储里的 key，重启后自动读回来 */
const IGNORE_STORAGE_KEY = '__LOG_PANEL_IGNORE_KEYWORDS__';

/** 读本地存过的排除词；null 表示从没存过（用内置默认词） */
function loadIgnoreKeywords(): string[] | null {
  const raw = readStorage(IGNORE_STORAGE_KEY);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return null;
    const words: string[] = [];
    for (let i = 0; i < data.length; i++) {
      if (typeof data[i] === 'string' && data[i]) words.push(data[i]);
    }
    // 空数组也要认：用户把词全删了，下次启动就该保持不排除
    return words;
  } catch (e) {
    return null;
  }
}

function saveIgnoreKeywords(words: string[]): void {
  writeStorage(IGNORE_STORAGE_KEY, JSON.stringify(words || []));
}

/** 构建时由 rollup 从 package.json 注入，运行时可以通过 LogPanel.version 读到 */
const VERSION = '__LOG_PANEL_VERSION__';

let store: LogStore | null = null;
let netStore: NetStore | null = null;
let view: LogPanelView | null = null;
let presenter: Presenter | null = null;
let consolePatch: ConsolePatch | null = null;

let started = false;
let attachTimer: any = null;
/** 当前生效的设置：本地存过就整体以本地为准，否则用内置默认值 */
let settings: PanelSettings = { ...DEFAULT_SETTINGS };
/** 面板画布，像素比改动后要按新尺寸重建 */
let panelCanvas: any = null;

/** 首次启动时的设置来源：本地记录优先，没有记录才用内置默认值 */
function resolveSettings(): PanelSettings {
  return loadSettings() || { ...DEFAULT_SETTINGS };
}

/**
 * 设置变化后真正落地：容量类作用到仓库，像素比变化要按新尺寸重建画布。
 * 显示类（字号 / 折叠行数 / 时间戳 / 跟随最新）由 ui 自己应用。
 */
function applySettings(next: PanelSettings): void {
  const pixelRatioChanged = next.maxPixelRatio !== settings.maxPixelRatio;
  settings = next;
  if (store) {
    store.setMaxLogs(next.maxLogs);
    store.setDisplayLimit(next.displayLimit);
  }
  if (netStore) netStore.setMaxRecords(next.maxNetRecords);
  if (pixelRatioChanged && panelCanvas) {
    const size = getScreenSize(next.maxPixelRatio);
    if (presenter) presenter.resize(panelCanvas, size);
    if (view) view.resize(size);
  }
}

/** 宿主已经建好的上屏 canvas（Cocos 的 web-adapter 会挂在 window/GameGlobal 上） */
function hostCanvas(): any {
  const g: any = globalThis as any;
  return g.canvas || (g.window && g.window.canvas) || (g.GameGlobal && g.GameGlobal.canvas) || null;
}

/**
 * 立即开始拦截，但不碰 canvas。
 * 这样 game.js 最开头加载本文件时，引擎初始化、SDK、资源加载的日志都能抓到。
 */
function startIntercept(): void {
  if (started) return;
  started = true;

  settings = resolveSettings();
  const logs = new LogStore(settings.maxLogs);
  logs.displayLimit = settings.displayLimit;
  const net = new NetStore(settings.maxNetRecords);
  // 本地存的排除词优先恢复，这样引擎启动阶段最早的日志就能被过滤掉
  const savedKeywords = loadIgnoreKeywords();
  if (savedKeywords) logs.setIgnoreKeywords(savedKeywords);
  // 之后面板里的增删都写回本地，重启仍然生效
  logs.onIgnoreKeywordsChange = saveIgnoreKeywords;
  store = logs;
  netStore = net;

  consolePatch = interceptConsole(logs);
  interceptNetwork(logs, net);
  // 报错不经过 console，单独监听
  interceptErrors(logs);
  // 游戏自带日志总线：订阅它的文本副本，跟 console / 网络都不抢
  subscribeLogBus(logs, { dedupe: () => !!consolePatch });
}

function clearAttachTimer(): void {
  const g: any = globalThis as any;
  if (attachTimer !== null) {
    if (typeof g.clearTimeout === 'function') g.clearTimeout(attachTimer);
    attachTimer = null;
  }
}

/** 真正创建画布、挂出按钮。之前缓存的日志会在首帧一次性画出来 */
function attachView(): void {
  clearAttachTimer();
  if (view || !store || !netStore) return;

  const logs = store;
  const net = netStore;

  const canvas = createOverlayCanvas();
  if (!canvas) {
    logs.push('error', '[log-panel] 创建 canvas 失败，无法显示日志面板');
    return;
  }
  panelCanvas = canvas;

  const size = getScreenSize(settings.maxPixelRatio);
  resizeCanvas(canvas, size);

  // 小游戏里第一个 canvas 通常被引擎占用，这里建一条“离屏 2D → 屏幕”的通道
  const screen = createPresenter(size);
  presenter = screen;

  const panelView = new LogPanelView(logs, net, canvas, size, {
    version: VERSION,
    onFrame: screen ? () => screen.present(canvas) : undefined,
    onOpenChange: screen ? (open) => {
      screen.setBlocking(open);
      // 打开面板时补打尺寸诊断：初始化那几条早被游戏日志挤出列表了
      if (open && screen.refreshMeasure) screen.refreshMeasure();
    } : undefined,
    settings,
    onSettingsChange: applySettings,
  });
  view = panelView;

  if (!panelView.ready) {
    logs.push('error', '[log-panel] canvas 取不到 2d 上下文（可能已被游戏引擎作为 WebGL 使用），面板无法绘制');
    return;
  }

  if (screen) screen.onReady = () => panelView.invalidate();
  if (screen) screen.onMeasure = (text) => {
    const lines = text.split('\n');
    // 列表按行宽截断，所以诊断是一条一句的短句，没装 console 拦截时直接逐条入面板
    if (!consolePatch) lines.forEach((line) => logs.push('log', line));
    // 顺手 echo 一遍原生 console，真机日志里也能看到。
    // 逐行 echo 而不是拼成一行：装了 console 拦截时这些行会被自己的包装各记一条，
    // 拼成一行的话面板里就变成用 | 连起来的长文本，分行诊断白拆了
    try {
      const raw = (globalThis as any).console;
      if (raw && typeof raw.log === 'function') lines.forEach((line) => raw.log(line));
    } catch (e) {
      // 宿主 console 不可用就算了
    }
  };

  logs.onChange(() => panelView.onStoreChange());
  net.onChange(() => panelView.onNetChange());
  bindTouch(canvas, (x, y, phase) => panelView.handleTouch(x, y, phase));
  bindResize(() => {
    const next = getScreenSize(settings.maxPixelRatio);
    if (screen) screen.resize(canvas, next);
    panelView.resize(next);
  });

  panelView.render();
}

/**
 * 决定什么时候可以安全地建 canvas：
 * - 浏览器 / 有 DOM：直接建，不会跟引擎抢
 * - 小游戏：先等一个宏任务，看宿主（Cocos 的 web-adapter 等）有没有先把上屏 canvas 建好；
 *   有就马上挂载，没有且也没有适配层痕迹，就当作纯小游戏自己建
 */
function scheduleAttach(): void {
  if (attachTimer !== null || view) return;

  const my = getMyApi();
  if (!my || typeof my.createCanvas !== 'function') {
    attachView();
    return;
  }

  const g: any = globalThis as any;
  const begin = Date.now();
  let firstTick = true;

  const tick = () => {
    attachTimer = null;
    if (view) return;

    if (hostCanvas()) {
      attachView();
      return;
    }

    // 已经跑过一轮宏任务：既没有宿主 canvas，也没有适配层的 document，
    // 说明这个环境里没人占第一个 canvas，可以自己建
    if (!firstTick && !g.document) {
      attachView();
      return;
    }

    if (!firstTick && Date.now() - begin >= HOST_WAIT_TIMEOUT) {
      attachView();
      return;
    }

    firstTick = false;
    attachTimer = typeof g.setTimeout === 'function' ? g.setTimeout(tick, HOST_POLL_INTERVAL) : null;
    if (attachTimer === null) attachView();
  };

  attachTimer = typeof g.setTimeout === 'function' ? g.setTimeout(tick, 0) : null;
  if (attachTimer === null) attachView();
}

/**
 * 启动：立即开始拦截，再择机把按钮挂出去。
 * 没有参数也没有开关，脚本加载时由文件底部无条件调用一次。
 */
function boot(): void {
  startIntercept();
  scheduleAttach();
}

const api: LogPanelApi = {
  version: VERSION,
};

// 无论宿主用 require 还是直接加载，都保证能通过 globalThis.LogPanel 查到版本
const globalScope: any = typeof globalThis !== 'undefined' ? globalThis : undefined;
// 同一份脚本可能被加载两次（game.js 里手动 require + 引擎插件列表各加载一次），
// 这时直接复用第一份实例，避免 console 被重复包装导致日志翻倍
const existing: LogPanelApi | null = globalScope && globalScope.__LOG_PANEL_API__ ? globalScope.__LOG_PANEL_API__ : null;

if (globalScope && !existing) {
  globalScope.__LOG_PANEL_API__ = api;
  globalScope.LogPanel = api;
}

// 加载即启动，没有开关也没有二次调用；重复加载时第二份直接退出
if (!existing && globalScope) {
  try {
    boot();
  } catch (e) {
    // 启动失败不能影响游戏本身
  }
}

export default existing || api;
