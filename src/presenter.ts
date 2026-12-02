/**
 * 上屏通道。
 *
 * 支付宝小游戏只允许第一个 canvas 上屏，而 Cocos 的 web-adapter 加载时就把这个
 * canvas 交给了 WebGL 渲染器。所以 my.createCanvas() 拿到的必然是离屏画布：
 * 2D 绘正常但永远不显示。
 *
 * 解决办法是把离屏 2D 画布当作纹理，通过 Cocos 场景里的一个全屏 Sprite 贴上去。
 * Cocos 3.x 构建产物里 cc 不挂全局，只能 System.import('cc') 异步获取。
 */
import type { ScreenSize } from './env';

const MAX_BOOT_RETRIES = 120;
const BOOT_RETRY_INTERVAL = 100;
/** 尺寸自检间隔：读几个属性做比较，开销可忽略 */
const SIZE_CHECK_INTERVAL = 500;
/** 顶层 Canvas 核对间隔：游戏新建更上层的 Canvas 后要把节点搬过去 */
const PARENT_CHECK_INTERVAL = 2000;
/**
 * 宽高比允许的偏差比例。
 * 超过说明「画布」和「逻辑屏幕」不是同一个比例，此时若还强行盖满会横向溢出、
 * 把面板自己的边距裁掉，所以改用较小的缩放因子。
 */
const MAX_ASPECT_DRIFT = 1.08;
/** 诊断最多打这么多轮，避免缩放被动画驱动时刷屏（每轮约 7 行） */
const MAX_REPORTS = 4;
/** 往上找父节点算累计缩放时最多走几层，够覆盖 Canvas / main / Scene */
const MAX_CHAIN_DEPTH = 6;

export interface Presenter {
  /** 把离屏 2D 画布内容贴到屏幕上 */
  present(canvas: any): void;
  resize(canvas: any, size: ScreenSize): void;
  /** 面板打开时挡住触摸，避免点击穿透到游戏 UI */
  setBlocking(active: boolean): void;
  destroy(): void;
  /** Cocos 通道就绪后回调，用于触发一次重绘 */
  onReady?: () => void;
  /** 首次算出面板尺寸时回报一次实测数值，便于在真机上核对 */
  onMeasure?: (text: string) => void;
  /** 重新回报一次尺寸诊断（面板每次打开时调用，免得被后来的日志挤掉） */
  refreshMeasure?(): void;
}

class CocosPresenter implements Presenter {
  onReady?: () => void;
  onMeasure?: (text: string) => void;

  private cc: any = null;
  private node: any = null;
  private sprite: any = null;
  private texture: any = null;
  private transform: any = null;
  private blocker: any = null;
  private sceneHandler: any = null;
  /** 场景里的 Canvas 组件，用它拿相机来换算整屏 UI 尺寸 */
  private canvasComp: any = null;
  /** 每帧校正层级的回调（挂在 Director.EVENT_BEFORE_DRAW 上） */
  private drawHandler: any = null;
  /** 顶层 Canvas 核对定时器 */
  private parentTimer: any = null;

  private size: ScreenSize;
  private canvas: any = null;
  private blocking = false;
  private textureWidth = 0;
  private textureHeight = 0;
  /** 上一次设置的 UI 尺寸，没变就不重复 setContentSize（会触发 UI 重算） */
  private uiWidth = 0;
  private uiHeight = 0;
  private booting = false;
  private destroyed = false;
  private retries = 0;
  private timer: any = null;
  /** 游戏改分辨率/缩放后不一定触发重绘，靠这个定时器把尺寸跟上 */
  private sizeTimer: any = null;
  /** 上一次回报过的尺寸，避免重复刷日志 */
  private reportedKey = '';
  /** 回报次数上限：缩放被动画驱动时不会刷屏 */
  private reportCount = 0;

  constructor(size: ScreenSize) {
    this.size = size;
  }

  /** 异步拿 cc 并建节点；拿不到就静默退出，保持原来的直接上屏行为 */
  boot(): void {
    if (this.booting || this.cc || this.destroyed) return;
    const g: any = globalThis as any;
    const system = g.System;
    if (!system || typeof system.import !== 'function') {
      // 脚本可能被很早加载（引擎还没起来），隔一会儿再试
      this.scheduleRetry();
      return;
    }

    this.booting = true;
    system
      .import('cc')
      .then((mod: any) => {
        this.booting = false;
        if (this.destroyed) return;
        const cc = mod && mod.Texture2D ? mod : mod && mod.default;
        if (!cc || !cc.Texture2D || !cc.Sprite || !cc.Node) {
          this.scheduleRetry();
          return;
        }
        this.cc = cc;
        this.retries = 0;
        this.watchScene();
        this.rebuild();
        // 就绪前可能已经绘制过（那时纹理还没建），这里补一次重绘
        if (this.onReady) this.onReady();
      })
      .catch(() => {
        // 引擎还没加载完时 import 可能失败，继续重试
        this.booting = false;
        this.scheduleRetry();
      });
  }

  private scheduleRetry(): void {
    if (this.retries >= MAX_BOOT_RETRIES || this.destroyed) return;
    const g: any = globalThis as any;
    if (typeof g.setTimeout !== 'function') return;
    this.retries++;
    this.timer = g.setTimeout(() => {
      this.timer = null;
      this.boot();
    }, BOOT_RETRY_INTERVAL);
  }

  /** 切换场景会销毁节点，需要重建 */
  private watchScene(): void {
    const cc = this.cc;
    if (!cc.director || !cc.Director) return;
    const event = cc.Director.EVENT_AFTER_SCENE_LAUNCH;
    this.sceneHandler = () => this.rebuild();
    cc.director.on(event, this.sceneHandler);
  }

  private rebuild(): void {
    if (this.node && this.node.isValid !== false) return;
    this.node = null;
    this.createNodes();
    if (this.canvas) this.present(this.canvas);
  }

  private createNodes(): void {
    const cc = this.cc;
    const scene = cc.director && cc.director.getScene ? cc.director.getScene() : null;
    if (!scene) return;

    const canvasComp = this.pickTopCanvas(scene);
    const parent = canvasComp && canvasComp.node ? canvasComp.node : scene;
    this.canvasComp = canvasComp;

    const node = new cc.Node('LogPanelOverlay');
    node.layer = parent.layer;
    parent.addChild(node);

    this.transform = node.addComponent(cc.UITransform);
    this.sprite = node.addComponent(cc.Sprite);
    if (cc.Sprite.SizeMode) this.sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
    if (cc.Sprite.Type) this.sprite.type = cc.Sprite.Type.SIMPLE;
    // 同层里还有按 priority 排序的渲染器，给个足够大的值保证最后绘制
    if (typeof this.sprite.priority === 'number') this.sprite.priority = 1000000;

    this.texture = new cc.Texture2D();

    if (cc.BlockInputEvents) {
      this.blocker = node.addComponent(cc.BlockInputEvents);
      this.blocker.enabled = this.blocking;
    }

    this.node = node;
    // 节点是新建的，UI 尺寸必须重新设一次
    this.uiWidth = 0;
    this.uiHeight = 0;
    this.ensureOnTop();
    this.applySize();
    this.watchSize();
    this.watchTop();
    this.watchParent();
  }

  /**
   * 选最上层的 Canvas。
   *
   * 场景里往往不止一个 Canvas（主场景、常驻 HUD、新手引导、弹窗层各一个），
   * 挂在靠下那个里，无论怎么调兄弟顺序都会被上面那层的画面盖住。
   * Cocos 的 Canvas 各带一台正交相机，相机 priority 越大越晚渲染、越在上面，
   * 所以按 priority 取最大的；拿不到 priority 时退回遍历顺序里最后一个。
   */
  private pickTopCanvas(scene: any): any {
    const cc = this.cc;
    if (!scene || !cc.Canvas) return null;
    let list: any[] = [];
    try {
      list = (scene.getComponentsInChildren && scene.getComponentsInChildren(cc.Canvas)) || [];
    } catch (e) {
      return null;
    }
    if (!list.length) return null;

    let best: any = null;
    let bestPriority = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const comp = list[i];
      if (!comp || comp.enabled === false) continue;
      const parent = comp.node;
      if (!parent || parent.isValid === false) continue;
      const cam = comp.cameraComponent;
      const priority = cam && typeof cam.priority === 'number' ? cam.priority : 0;
      if (priority >= bestPriority) {
        bestPriority = priority;
        best = comp;
      }
    }
    return best || list[list.length - 1];
  }

  /**
   * 把节点顶到父节点的最后一个兄弟。
   *
   * Cocos 先画前面的兄弟，后画的盖在上面；但游戏每帧都可能往这个 Canvas 里
   * addChild 新东西（HUD、飘字、弹窗），插到我们后面就把按钮盖住了，所以每帧校正。
   */
  private ensureOnTop(): void {
    const node = this.node;
    const parent = node && node.parent;
    if (!node || !parent || node.isValid === false) return;

    const siblings = parent.children;
    if (siblings && siblings.length && siblings[siblings.length - 1] !== node) {
      // 父节点带 Layout 时改兄弟顺序会被排版逻辑重排，反而把节点挪走，跳过
      const layout = this.cc.Layout && typeof parent.getComponent === 'function'
        ? parent.getComponent(this.cc.Layout)
        : null;
      if (!layout && typeof node.setSiblingIndex === 'function') {
        node.setSiblingIndex(siblings.length - 1);
      }
    }
  }

  /** 每帧开始绘制前校正一次层级，游戏这一帧新建的兄弟节点也能被及时压下去 */
  private watchTop(): void {
    const cc = this.cc;
    if (!cc.director || !cc.Director || this.drawHandler) return;
    const event = cc.Director.EVENT_BEFORE_DRAW;
    if (!event) return;
    this.drawHandler = () => {
      if (this.destroyed || !this.node || this.node.isValid === false) return;
      this.ensureOnTop();
    };
    cc.director.on(event, this.drawHandler);
  }

  /**
   * 定期核对是否还挂在最上层 Canvas 里。
   *
   * 游戏可能在我们之后才建更上层的 Canvas（加载层、活动层）。那时只调兄弟顺序
   * 已经没用——得把整个节点搬过去并同步 layer，否则新 Canvas 的相机会看不见我们。
   */
  private watchParent(): void {
    if (this.parentTimer !== null || this.destroyed) return;
    const g: any = globalThis as any;
    if (typeof g.setInterval !== 'function') return;
    this.parentTimer = g.setInterval(() => this.ensureParentCurrent(), PARENT_CHECK_INTERVAL);
    if (this.parentTimer && typeof this.parentTimer.unref === 'function') this.parentTimer.unref();
  }

  private ensureParentCurrent(): void {
    const cc = this.cc;
    const scene = cc && cc.director && cc.director.getScene ? cc.director.getScene() : null;
    const node = this.node;
    if (!scene || !node || node.isValid === false) return;

    const top = this.pickTopCanvas(scene);
    const target = top && top.node ? top.node : null;
    if (!target || node.parent === target) return;

    this.canvasComp = top;
    if (typeof target.layer === 'number') node.layer = target.layer;
    target.addChild(node);
    // 换了父节点，父链缩放可能也变了，尺寸要重算
    this.uiWidth = 0;
    this.uiHeight = 0;
    this.ensureOnTop();
    this.applySize();
  }

  /**
   * 定期核对一次节点尺寸。
   *
   * applySize 只在重绘时被调用，而游戏改设计分辨率、切适配策略、进出后台这些都不一定
   * 触发重绘，尺寸就会一直停在旧值上。这里几毫秒读几个属性、值没变就什么都不做。
   */
  private watchSize(): void {
    if (this.sizeTimer !== null || this.destroyed) return;
    const g: any = globalThis as any;
    if (typeof g.setInterval !== 'function') return;
    this.sizeTimer = g.setInterval(() => {
      if (this.destroyed || !this.node || this.node.isValid === false) return;
      this.applySize();
    }, SIZE_CHECK_INTERVAL);
    if (this.sizeTimer && typeof this.sizeTimer.unref === 'function') this.sizeTimer.unref();
  }

  /**
   * 重新回报一次尺寸诊断。
   *
   * 初始化时打的那几条会被后来的游戏日志挤出列表（默认只留 300 条），
   * 所以每次打开面板都补打一次，保证打开时就在最新几行里。
   */
  refreshMeasure(): void {
    if (!this.onMeasure || !this.texture || !this.transform) return;
    this.reportCount = 0;
    this.reportedKey = '';
    this.applySize();
  }

  /**
   * 父链上累计的缩放，X / Y 分开。
   *
   * 不用 `node.worldScale`：新建节点还没走过变换计算时它可能是旧值（1,1），
   * 而每层的 `scale` 是立刻生效的，连乘出来和世界缩放等价且一定是最新的。
   * 必须分轴——游戏的适配可能只缩一个方向（截图里就是 Canvas 的 scaleY = 0.8、scaleX = 1）。
   */
  private readWorldScale(): { x: number; y: number } {
    let sx = 1;
    let sy = 1;
    let cur: any = this.node;
    for (let i = 0; cur && i < MAX_CHAIN_DEPTH; i++) {
      const s = cur.scale;
      if (s && typeof s.x === 'number' && s.x !== 0) sx *= s.x;
      if (s && typeof s.y === 'number' && s.y !== 0) sy *= s.y;
      cur = cur.parent;
    }
    // 缩放到 0 或离谱到几十倍时按 1 处理，免得 contentSize 算成天文数字
    const sane = (n: number) => (n > 0.01 && n < 100 ? n : 1);
    return { x: sane(sx), y: sane(sy) };
  }

  private applySize(): void {
    const cc = this.cc;
    if (!this.texture || !this.transform) return;

    const width = Math.max(1, Math.round(this.size.width * (this.size.pixelRatio || 1)));
    const height = Math.max(1, Math.round(this.size.height * (this.size.pixelRatio || 1)));

    if (width !== this.textureWidth || height !== this.textureHeight) {
      this.textureWidth = width;
      this.textureHeight = height;
      const format = cc.Texture2D.PixelFormat ? cc.Texture2D.PixelFormat.RGBA8888 : undefined;
      this.texture.reset({ width, height, format, mipmapLevel: 1 });

      if (this.sprite) {
        const frame = new cc.SpriteFrame();
        frame.texture = this.texture;
        // 不设置 rect 的话 UV 会全 0，贴出来是错的
        if (cc.Rect) frame.rect = new cc.Rect(0, 0, width, height);
        this.sprite.spriteFrame = frame;
      }
    }

    // Cocos 的 UI 坐标是设计分辨率，不是屏幕逻辑像素
    let avail = this.computeAvailableArea();
    if (!avail && cc.view && typeof cc.view.getVisibleSize === 'function') {
      // 真拿不到相机时退回设计适配区：它至少是同一套 UI 单位，比逻辑像素靠谱
      const visible = cc.view.getVisibleSize();
      if (visible && visible.width > 0 && visible.height > 0) {
        avail = { width: visible.width, height: visible.height };
      }
    }
    const logicalWidth = Math.max(1, this.size.width);
    const logicalHeight = Math.max(1, this.size.height);
    let uiWidth: number;
    let uiHeight: number;
    if (avail) {
      // 纹理是按逻辑像素画的，节点必须和纹理同宽高比，否则内容会被拉伸。
      // 两个方向各算一个缩放，用大的那个保证盖满；差得太多就用小的，
      // 否则横向会溢出得离谱，把面板自己的边距和按钮裁到屏幕外。
      const cover = Math.max(avail.width / logicalWidth, avail.height / logicalHeight);
      const fill = Math.min(avail.width / logicalWidth, avail.height / logicalHeight);
      const fit = cover / fill > MAX_ASPECT_DRIFT ? fill : cover;
      // 上面算的是「想在屏幕上占多大」，但父链还会再缩一次，所以按轴各除回去：
      // 父节点缩 0.8 时 contentSize 要放大 1/0.8，否则面板只能占 80% 屏。
      // 必须分 X / Y，游戏只缩一个方向时（比如只改 Canvas 的 scaleY）用一个标量会补坏另一个轴。
      const world = this.readWorldScale();
      uiWidth = (logicalWidth * fit) / world.x;
      uiHeight = (logicalHeight * fit) / world.y;
    } else {
      uiWidth = logicalWidth;
      uiHeight = logicalHeight;
    }
    // 每帧都设一遍会一直把 UI 标脏、反复重算顶点，没变化就跳过
    this.reportSize(avail, uiWidth, uiHeight);
    if (uiWidth === this.uiWidth && uiHeight === this.uiHeight) return;
    this.uiWidth = uiWidth;
    this.uiHeight = uiHeight;
    this.transform.setContentSize(uiWidth, uiHeight);
    if (typeof this.node.setPosition === 'function') this.node.setPosition(0, 0, 0);
  }

  /** 真机上尺寸仍然不对时，这行数字就是唯一可信的线索 */
  private reportSize(avail: { width: number; height: number } | null, uiWidth: number, uiHeight: number): void {
    if (!this.onMeasure || this.reportCount >= MAX_REPORTS) return;
    const lines = this.buildMeasureLines(avail, uiWidth, uiHeight);
    const text = lines.join('\n');
    if (text === this.reportedKey) return;
    this.reportedKey = text;
    this.reportCount++;
    try {
      this.onMeasure(text);
    } catch (e) {
      // 回报失败不影响显示
    }
  }

  /**
   * 拼出诊断信息。
   *
   * 关键是把「缩放」摊开：面板显示尺寸 = 节点 contentSize × 父链世界缩放 × 相机换算比例，
   * 中间任何一环不是 1，尺寸就会跟着游戏的设计分辨率/适配策略变。所以既报每一环的原始值，
   * 也报按这些值推算出来的最终屏幕像素，跟画布尺寸一比就知道差在哪。
   * 列表显示会截断长行，所以拆成几条短句，保证每一句都能完整看到。
   */
  private buildMeasureLines(avail: { width: number; height: number } | null, uiWidth: number, uiHeight: number): string[] {
    const cc = this.cc;
    const round = (n: number) => Math.round(n * 100) / 100;
    const canvasEl = cc.game && cc.game.canvas;
    const pxW = canvasEl && canvasEl.width > 0 ? canvasEl.width : 0;
    const pxH = canvasEl && canvasEl.height > 0 ? canvasEl.height : 0;
    const cam = this.findRenderCamera();
    const ortho = cam && typeof cam.orthoHeight === 'number' ? cam.orthoHeight : 0;

    // 父链上每一层的 scale，以及（能拿到时）累计后的 worldScale
    const chain: string[] = [];
    let cur: any = this.node;
    for (let i = 0; cur && i < 6; i++) {
      const s = cur.scale || {};
      const sx = typeof s.x === 'number' ? s.x : 1;
      const sy = typeof s.y === 'number' ? s.y : 1;
      const ws = cur.worldScale;
      let name = cur.name || '?';
      if (name.length > 10) name = name.slice(0, 10) + '…';
      let item = name + ' ' + round(sx) + ',' + round(sy);
      if (ws && typeof ws.x === 'number') item += ' ~ ' + round(ws.x) + ',' + round(ws.y);
      chain.push(item);
      cur = cur.parent;
    }

    const ws = this.readWorldScale();

    // 相机把 UI 单位换成屏幕像素的比例：orthoHeight×2 覆盖 pxH 个像素，两个轴同一个比例
    const ppu = ortho > 0 && pxH > 0 ? pxH / (ortho * 2) : 0;
    const shownH = ppu > 0 ? uiHeight * ws.y * ppu : 0;
    const shownW = ppu > 0 ? uiWidth * ws.x * ppu : 0;

    let viewScale = '?';
    try {
      if (cc.view && typeof cc.view.getScaleX === 'function' && typeof cc.view.getScaleY === 'function') {
        viewScale = round(cc.view.getScaleX()) + ',' + round(cc.view.getScaleY());
      }
    } catch (e) {
      // 某些版本没有这两个方法
    }

    // 一句一事实：列表按像素宽度截断，长行会被砍掉，短行才能保证都看到
    const lines = [
      '[log-panel] 屏幕 ' + this.size.width + 'x' + this.size.height + ' dpr' + (this.size.pixelRatio || 1),
      '画布 ' + (pxW || '?') + 'x' + (pxH || '?'),
      '可见区 ' + (avail ? round(avail.width) + 'x' + round(avail.height) : '未知'),
      '节点 ' + round(uiWidth) + 'x' + round(uiHeight) + ' 正交 ' + (ortho || '?'),
      'view ' + viewScale + ' 世界缩放 ' + round(ws.x) + ',' + round(ws.y),
      '显示 ' + (shownH ? round(shownW) + 'x' + round(shownH) : '?'),
    ];
    for (let i = 0; i < chain.length; i++) lines.push('链' + (i + 1) + ' ' + chain[i]);
    return lines;
  }

  /**
   * 找出真正渲染我们这个节点的相机。
   *
   * Canvas 组件上没绑相机（或者游戏换了自定义 UI 相机）时，cameraComponent 是空的，
   * 之前就直接退回 getVisibleSize，等于没修。这里退一步在场景里找：优先选能覆盖本节点
   * layer 的正交相机，那才是决定我们最终显示范围的相机。
   */
  private findRenderCamera(): any {
    const cc = this.cc;
    const bound = this.canvasComp && this.canvasComp.cameraComponent;
    if (bound && typeof bound.orthoHeight === 'number' && bound.orthoHeight > 0) return bound;

    const scene = cc.director && cc.director.getScene ? cc.director.getScene() : null;
    if (!scene || typeof scene.getComponentsInChildren !== 'function' || !cc.Camera) return null;

    let cameras: any[] | null = null;
    try {
      cameras = scene.getComponentsInChildren(cc.Camera);
    } catch (e) {
      return null;
    }
    if (!cameras || !cameras.length) return null;

    const layer = this.node && typeof this.node.layer === 'number' ? this.node.layer : 0;
    // 0 是正交投影（UI 相机都是这个），优先用
    const ORTHO = 0;
    let fallback: any = null;
    for (let i = 0; i < cameras.length; i++) {
      const cam = cameras[i];
      if (!cam || cam.enabled === false) continue;
      if (!(typeof cam.orthoHeight === 'number') || !(cam.orthoHeight > 0)) continue;
      const visibility = cam.visibility;
      // 相机不渲染这个 layer，就肯定不会显示我们的节点
      if (layer && typeof visibility === 'number' && (visibility & layer) === 0) continue;
      if (cam.projection === ORTHO || cam.projection === undefined) return cam;
      if (!fallback) fallback = cam;
    }
    return fallback;
  }

  /**
   * 换算「整块可见区」在 UI 单位下的尺寸。
   *
   * getVisibleSize() 是设计适配区，不是屏幕：用固定宽度这类策略时它比真实屏幕小，
   * 面板贴上去又扁又偏，还会跟着游戏改分辨率一起变。相机正交高度的一半正好是 UI
   * 单位下的屏幕半高，再按视口宽高比补出宽度。真拿不到相机才退回适配尺寸。
   */
  private computeAvailableArea(): { width: number; height: number } | null {
    const cc = this.cc;
    const camera = this.findRenderCamera();
    const orthoHeight = camera && typeof camera.orthoHeight === 'number' ? camera.orthoHeight : 0;

    const canvasEl = cc.game && cc.game.canvas;
    const pxWidth = canvasEl && canvasEl.width > 0 ? canvasEl.width : 0;
    const pxHeight = canvasEl && canvasEl.height > 0 ? canvasEl.height : 0;

    if (orthoHeight > 0) {
      const height = orthoHeight * 2;
      // 相机只定了竖向范围，横向由视口宽高比推出来
      const vp = camera.viewportRect;
      let aspect = 0;
      if (pxWidth && pxHeight) {
        const vw = vp && typeof vp.width === 'number' && vp.width > 0 && vp.width <= 1 ? vp.width : 1;
        const vh = vp && typeof vp.height === 'number' && vp.height > 0 && vp.height <= 1 ? vp.height : 1;
        aspect = (pxWidth * vw) / (pxHeight * vh);
      }
      if (!(aspect > 0)) {
        // 拿不到画布尺寸时，用逻辑像素的宽高比兜底（与纹理同比例，不会拉伸）
        aspect = Math.max(1, this.size.width) / Math.max(1, this.size.height);
      }
      return { width: height * aspect, height };
    }

    return null;
  }

  present(canvas: any): void {
    this.canvas = canvas;
    if (!this.cc || !this.texture) return;
    if (this.node && this.node.isValid === false) this.node = null;
    if (!this.node) this.createNodes();
    if (!this.texture) return;

    this.applySize();
    try {
      this.texture.uploadData(canvas, 0);
    } catch (e) {
      // 某些版本 uploadData 对 canvas 有限制，退回到 ImageAsset 重建纹理
      this.uploadViaImageAsset(canvas);
    }
  }

  private uploadViaImageAsset(canvas: any): void {
    const cc = this.cc;
    if (!cc.ImageAsset || !this.sprite) return;
    try {
      const image = new cc.ImageAsset(canvas);
      const texture = new cc.Texture2D();
      texture.image = image;
      const frame = new cc.SpriteFrame();
      frame.texture = texture;
      this.sprite.spriteFrame = frame;
      this.texture = texture;
      this.textureWidth = 0;
      this.textureHeight = 0;
    } catch (e) {
      // 贴不上去就放弃，避免影响游戏本身
    }
  }

  resize(canvas: any, size: ScreenSize): void {
    this.size = size;
    this.canvas = canvas;
    this.textureWidth = 0;
    this.textureHeight = 0;
    this.uiWidth = 0;
    this.uiHeight = 0;
    this.reportedKey = '';
    if (this.texture) this.applySize();
  }

  setBlocking(active: boolean): void {
    this.blocking = active;
    if (this.blocker) this.blocker.enabled = active;
  }

  destroy(): void {
    this.destroyed = true;
    const cc = this.cc;
    const g: any = globalThis as any;
    if (this.timer !== null && typeof g.clearTimeout === 'function') {
      g.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.sizeTimer !== null) {
      if (typeof g.clearInterval === 'function') g.clearInterval(this.sizeTimer);
      this.sizeTimer = null;
    }
    if (this.parentTimer !== null) {
      if (typeof g.clearInterval === 'function') g.clearInterval(this.parentTimer);
      this.parentTimer = null;
    }
    if (cc && cc.director && this.sceneHandler) {
      cc.director.off(cc.Director.EVENT_AFTER_SCENE_LAUNCH, this.sceneHandler);
    }
    if (cc && cc.director && this.drawHandler) {
      cc.director.off(cc.Director.EVENT_BEFORE_DRAW, this.drawHandler);
    }
    this.drawHandler = null;
    if (this.node && this.node.isValid !== false && typeof this.node.destroy === 'function') {
      this.node.destroy();
    }
    this.sceneHandler = null;
    this.node = null;
    this.sprite = null;
    this.texture = null;
    this.transform = null;
    this.blocker = null;
    this.canvasComp = null;
    this.cc = null;
  }
}

/**
 * 创建上屏通道。
 * 返回 null 表示不需要：canvas 自己就是上屏画布（浏览器 / 非 Cocos 小游戏）。
 */
export function createPresenter(size: ScreenSize): Presenter | null {
  const g: any = globalThis as any;
  const my = g.my;
  // 只有小游戏环境才可能出现"第一个 canvas 被引擎占用"的问题
  const isMiniGame = !!my && typeof my.createCanvas === 'function';
  const system = g.System;

  if (!isMiniGame || !system || typeof system.import !== 'function') return null;

  const presenter = new CocosPresenter(size);
  presenter.boot();
  return presenter;
}
