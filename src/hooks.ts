/**
 * console 之外的补充拦截通道。
 *
 * 游戏自带的日志系统通常会接管 console（甚至整块换掉），我们那层代理就收不到了。
 * 这里补两条跟 console 完全无关的路：
 * 1. my.onError 与未处理的 Promise 拒绝 —— 报错本来就不经过 console，代理永远抓不到；
 * 2. 游戏自己的日志总线（Logger.subscribe）—— 业务代码直接写 Logger 的那部分日志
 *    根本不经过 console，只有订阅才拿得到。这是最彻底的一种共存方式：只读副本，
 *    不抢全局 console，也不重复包装网络请求。
 */
import { formatConsoleArgs, LogLevel, LogStore } from './console';
import type { TextRun } from './console';

export interface HookPatch {
  restore(): void;
}

/**
 * 订阅游戏自带的日志总线。
 *
 * 「统一日志总线 + 保存原函数」这种架构下，业务代码 `Logger.scope('x').info(...)`
 * 的日志根本不经过 console，总线打印时用的又是它自己保存的原生函数，
 * 任何后装的 console 代理都收不到。唯一拿得到的一条路就是订阅：
 * 它把处理好的文本副本推给我们，我们只读、不改它的输出。
 *
 * 总线长什么样各家不同，这里只依赖 `subscribe(fn)` 一个约定，
 * 记录字段按常见命名宽松识别（level/type、text/message/msg、args、scope/module/tag）。
 */
export interface LogBusOptions {
  /** 直接指定总线对象；不传就在 globalThis 上按名字找 */
  bus?: any;
  /** 自定义候选全局名，默认 Logger / RuntimeLogger / GameLogger / __LOGGER__ */
  names?: string[];
  /**
   * 是否要跟 console 代理去重。传函数是为了跟随运行时的开关：
   * console 代理一旦关掉，总线就是唯一通道，这时不能再按内容去重，
   * 否则「每帧都打同一句」的日志会被吃掉大半。
   */
  dedupe?: () => boolean;
}

/** 自动找总线时依次尝试的全局名 */
const DEFAULT_BUS_NAMES = ['Logger', 'RuntimeLogger', 'GameLogger', '__LOGGER__', '__LOG_PANEL_LOG_BUS__'];

/**
 * 总线常常是游戏代码里 `import Logger from './RuntimeLogger'` 进来的，不会挂到全局，
 * 那就只能靠宿主把它递过来：Logger 创建后写一句 `globalThis.__LOG_PANEL_LOG_BUS__ = Logger`。
 * 插件加载在最前面（game.js 第一行），等它创建出来才是常态，所以重试窗口给到 60 秒。
 */
const BUS_RETRY_INTERVAL = 200;
const BUS_MAX_RETRIES = 300;

/** 总线的级别名不一定和我们一样，统一收敛成四种 */
const LEVEL_ALIASES: Record<string, LogLevel> = {
  log: 'log',
  debug: 'log',
  trace: 'log',
  verbose: 'log',
  info: 'info',
  notice: 'info',
  warn: 'warn',
  warning: 'warn',
  error: 'error',
  err: 'error',
  fatal: 'error',
  assert: 'error',
  exception: 'error',
};

function toLevel(value: any): LogLevel {
  const key = typeof value === 'string' ? value.toLowerCase() : '';
  return LEVEL_ALIASES[key] || 'log';
}

/** 从一条总线记录里抠出级别、正文和富文本分段 */
function describeRecord(rec: any): { level: LogLevel; text: string; runs?: TextRun[] } | null {
  if (rec === null || rec === undefined) return null;
  if (typeof rec === 'string') return { level: 'log', text: rec };
  if (typeof rec !== 'object') return { level: 'log', text: String(rec) };

  const level = toLevel(rec.level !== undefined ? rec.level : rec.type !== undefined ? rec.type : rec.severity);

  // 有参数数组就说明正文还没格式化，交给我们自己的格式化器（顺便保住 %c 样式）
  if (Array.isArray(rec.args) && rec.args.length) {
    const formatted = formatConsoleArgs(rec.args);
    return { level, text: formatted.text, runs: formatted.runs };
  }

  let body = '';
  if (typeof rec.text === 'string') body = rec.text;
  else if (typeof rec.message === 'string') body = rec.message;
  else if (typeof rec.msg === 'string') body = rec.msg;
  else if (rec.payload !== undefined) {
    const formatted = formatConsoleArgs([rec.payload]);
    return { level, text: formatted.text, runs: formatted.runs };
  }
  // 认不出来的记录（心跳、flush 之类的控制消息）直接跳过，不要往面板里灌垃圾
  if (!body) return null;

  const scope = rec.scope || rec.module || rec.tag || rec.category;
  if (typeof scope === 'string' && scope && body.indexOf(scope) !== 0) body = '[' + scope + '] ' + body;
  return { level, text: body };
}

export function subscribeLogBus(store: LogStore, options?: LogBusOptions): HookPatch {
  const g: any = globalThis as any;
  const opts = options || {};
  const names = opts.names && opts.names.length ? opts.names : DEFAULT_BUS_NAMES;
  const explicit = opts.bus && typeof opts.bus === 'object' ? opts.bus : null;

  let active = true;
  let destroyed = false;
  let attached = false;
  let retries = 0;
  let timer: any = null;
  let unsubscribe: (() => void) | null = null;
  /** 我们自己的 push 会触发监听，万一监听里又打日志会绕回来，挡一层 */
  let recording = false;

  const ingestOne = (rec: any): void => {
    if (!active || recording) return;
    const described = describeRecord(rec);
    if (!described || !described.text) return;
    recording = true;
    try {
      if (store.isIgnoredText(described.text)) return;
      // 总线通常自己也接了一层 console，同一条日志我们两边都会收到；
      // 只在我们确实也拦着 console 时才去重，否则会把正常的重复日志吞掉
      const dedupe = opts.dedupe;
      if (dedupe && dedupe()) {
        const plain = described.text.replace(/^\[[^\]]*\]\s*/, '');
        if (store.wasRecordedRecently(described.level, described.text) || store.wasRecordedRecently(described.level, plain)) {
          return;
        }
      }
      store.push(described.level, described.text, described.runs);
    } catch (e) {
      // 记不进去也不能影响总线自己的流程
    } finally {
      recording = false;
    }
  };

  const ingest = (payload: any): void => {
    if (!active) return;
    // 有的总线一次推一批，有的是 { records: [...] } 包了一层
    if (Array.isArray(payload)) {
      for (let i = 0; i < payload.length; i++) ingestOne(payload[i]);
      return;
    }
    if (payload && typeof payload === 'object' && Array.isArray(payload.records)) {
      const list = payload.records;
      for (let i = 0; i < list.length; i++) ingestOne(list[i]);
      return;
    }
    ingestOne(payload);
  };

  /** 认不出是日志总线就别订阅：有的库里 Logger 只是个带 subscribe 的事件器 */
  const looksLikeLogger = (cand: any): boolean =>
    !!cand &&
    typeof cand.subscribe === 'function' &&
    (typeof cand.write === 'function' || typeof cand.log === 'function' || typeof cand.info === 'function');

  const findBus = (): any => {
    if (explicit) return explicit;
    for (let i = 0; i < names.length; i++) {
      const cand = g[names[i]];
      if (looksLikeLogger(cand)) return cand;
    }
    return null;
  };

  const attach = (bus: any): boolean => {
    if (attached || destroyed) return true;
    try {
      const ret = bus.subscribe(ingest);
      attached = true;
      // 退订接口各家不同：subscribe 直接返回函数最省事，其次 unsubscribe / off
      if (typeof ret === 'function') unsubscribe = ret;
      else if (ret && typeof ret.unsubscribe === 'function') unsubscribe = () => ret.unsubscribe();
      else if (typeof bus.unsubscribe === 'function') unsubscribe = () => bus.unsubscribe(ingest);
      else if (typeof bus.off === 'function') unsubscribe = () => bus.off(ingest);
      return true;
    } catch (e) {
      // 总线可能还没初始化完，隔一会儿再试
      return false;
    }
  };

  const retry = (): void => {
    if (destroyed || attached || retries >= BUS_MAX_RETRIES) return;
    if (typeof g.setTimeout !== 'function') return;
    retries++;
    timer = g.setTimeout(() => {
      timer = null;
      boot();
    }, BUS_RETRY_INTERVAL);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  const boot = (): void => {
    if (destroyed || attached) return;
    const bus = findBus();
    if (bus && attach(bus)) return;
    retry();
  };

  boot();

  return {
    restore() {
      active = false;
      destroyed = true;
      if (timer !== null) {
        if (typeof g.clearTimeout === 'function') g.clearTimeout(timer);
        timer = null;
      }
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch (e) {
          // 退订失败也无所谓，active 已经是 false，后续推过来一律忽略
        }
        unsubscribe = null;
      }
      attached = false;
    },
  };
}

/**
 * 拦截运行时错误。
 * 这类信息不经过 console，任何 console 代理都抓不到，跟游戏日志系统也没有交集。
 */
export function interceptErrors(store: LogStore): HookPatch {
  const g: any = globalThis as any;
  const my = g && g.my;
  const cleanups: Array<() => void> = [];
  let active = true;
  /** push 内部万一抛错又被错误钩子接住，会无限递归，这里挡一层 */
  let recording = false;

  const record = (text: string): void => {
    if (!active || recording) return;
    recording = true;
    try {
      if (!store.isIgnoredText(text)) store.push('error', text);
    } catch (e) {
      // ignore
    } finally {
      recording = false;
    }
  };

  const describe = (err: any): string => {
    if (err === null || err === undefined) return '未知错误';
    if (typeof err === 'string') return err;
    if (typeof err !== 'object') return String(err);
    const message = err.message || err.errMsg || err.errorMessage || err.reason || err.error;
    const stack = err.stack ? '\n' + String(err.stack) : '';
    if (message) return String(message) + stack;
    try {
      return JSON.stringify(err) + stack;
    } catch (e) {
      return String(err) + stack;
    }
  };

  if (my && typeof my.onError === 'function') {
    const handler = (err: any) => record(describe(err));
    try {
      my.onError(handler);
      cleanups.push(() => {
        if (typeof my.offError === 'function') my.offError(handler);
      });
    } catch (e) {
      // 宿主没实现就当没有
    }
  }

  if (typeof g.addEventListener === 'function') {
    const onRejection = (event: any) => {
      const reason = event && event.reason;
      record('未处理的 Promise 拒绝：' + describe(reason));
    };
    try {
      g.addEventListener('unhandledrejection', onRejection);
      cleanups.push(() => {
        if (typeof g.removeEventListener === 'function') g.removeEventListener('unhandledrejection', onRejection);
      });
    } catch (e) {
      // ignore
    }
  }

  return {
    restore() {
      active = false;
      for (let i = 0; i < cleanups.length; i++) {
        try {
          cleanups[i]();
        } catch (e) {
          // ignore
        }
      }
      cleanups.length = 0;
    },
  };
}
