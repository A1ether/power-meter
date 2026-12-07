/**
 * 调试 Chrome 的 CDP 客户端：探活 / 拉起浏览器 / 打开页面 / 采集**真实请求头里的 Cookie**。
 *
 * 为什么不复用 `src/cli/capture.ts`：
 *   那个文件是「手工抓取」的 CLI —— 末尾是裸 `main();`（引入即执行整个脚本）、
 *   中途有 `process.exit(1)`、依赖阻塞的 `execFileSync` 与外部 `curl`，
 *   还把 `process.argv` 解析成**模块级常量**。服务端引入它会直接跑一遍 CLI 并卡住事件循环。
 *   这里只实现服务端需要的那部分：全异步、零第三方依赖（Node 内置 `fetch` + `WebSocket`）。
 *
 * 为什么取「浏览器真实发出的 Cookie 头」而不是拼 cookie jar：
 *   jar 里可能含平台无关的超大 Cookie（CodeBuddy 的 Keycloak 一组约 9KB），
 *   全拼上会超过 nginx 的 client header 上限而直接 401；
 *   浏览器只发送当前域 + 当前路径真正需要的那部分，那才是对的。
 *   （同 `src/cli/capture.ts:445-452` 的踩坑记录。）
 */
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  statSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';

/** CDP 端点：与 `src/cli/capture.ts` 保持同一默认值，便于共用同一个调试 Chrome */
export const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';

const DEFAULT_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEFAULT_PROFILE_DIR = `${homedir()}/.power-meter/chrome-profile`;

/** 单条 CDP 报文的形状（事件无 id，响应有 id） */
interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { message?: string };
}

type CdpEventHandler = (params: Record<string, unknown>, sessionId: string | null) => void;

/**
 * 一条到 CDP 的 WebSocket 连接：请求/响应按自增 id 配对，事件按 method 分发。
 *
 * 用 Node 内置 `WebSocket`（Node 22+ 提供，本项目 `@types/node` 已声明），
 * 因此不需要 playwright / puppeteer 这类运行时依赖。
 */
class CdpConnection {
  private seq = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly listeners = new Map<string, Set<CdpEventHandler>>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    this.ws.addEventListener('message', (event) => {
      const raw = (event as { data?: unknown }).data;
      const text = typeof raw === 'string' ? raw : '';
      if (!text) return;
      let message: CdpMessage;
      try {
        message = JSON.parse(text) as CdpMessage;
      } catch {
        return; // 非 JSON 报文直接忽略，不让脏数据打断采集
      }
      if (typeof message.id === 'number') {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message ?? 'CDP 调用失败'));
        else entry.resolve(message.result);
        return;
      }
      if (!message.method) return;
      const handlers = this.listeners.get(message.method);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          handler(message.params ?? {}, message.sessionId ?? null);
        } catch {
          // 单个订阅者抛错不影响其他订阅者
        }
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      // 连接断开时把在途请求全部拒绝，避免调用方永久挂起
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP 连接已断开'));
        this.pending.delete(id);
      }
    });
  }

  /** 连上 WebSocket 并等待 open；超时或失败即抛错（不静默降级，由调用方决定文案） */
  static connect(url: string, timeoutMs: number): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch (error) {
        reject(new Error(`无法连接 CDP：${(error as Error).message}`));
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error('连接调试 Chrome 超时'));
        try {
          socket.close();
        } catch {
          // 关闭失败无所谓：已经准备放弃了
        }
      }, timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpConnection(socket));
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('无法连接调试 Chrome（WebSocket 打开失败）'));
      });
    });
  }

  /** 发一条 CDP 命令；`sessionId` 存在时发给目标会话（flatten 模式） */
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 10_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.seq;
    this.seq += 1;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP 命令发送失败：${(error as Error).message}`));
      }
    });
  }

  /** 订阅事件；返回取消订阅函数 */
  on(method: string, handler: CdpEventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // 已断开
    }
  }
}

/** 从 `http://127.0.0.1:9222` 这类端点里取端口，供拉起 Chrome 时复用 */
function portOf(endpoint: string): string {
  const matched = /:(\d+)\/?$/.exec(endpoint.trim());
  return matched?.[1] ?? '9222';
}

/** 端点解析：显式入参 → 环境变量 → 默认 9222 */
function resolveEndpoint(explicit?: string): string {
  return (explicit ?? process.env.CDP_ENDPOINT ?? DEFAULT_CDP_ENDPOINT).replace(/\/+$/, '');
}

/** 读一个「毫秒」环境变量；非法 / 非正值回落到默认值 */
function envMs(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 单次调用最多等多久（HTTP 请求侧的等待上限）。
 *
 * 原实现写死 15 秒。本机实测出现过「Chrome 14:01 启动、14:03 才开放调试端口」的
 * 分钟级冷启动（见 docs/fixes/凭证抓取-调试Chrome启动超时误报-修复方案.md §1），
 * 15 秒会把「只是慢」误判成「起不来」。
 */
const READY_TIMEOUT_MS = 60_000;

/**
 * 一次「拉起任务」的总寿命。
 *
 * 调用方超时**不会取消**任务：它在后台继续等到这个上限。用户看到提示后再点一次
 * 「网页端登录」，会直接命中这个正在跑的任务，而不是从头再等一轮。
 */
const LAUNCH_TTL_MS = 180_000;

/**
 * Chromium 系浏览器的常见安装位置。
 *
 * 桌面版是随包 sidecar，用户没法在 Finder 里注入 `CHROME_BIN`，所以把常见位置都列上：
 * Chrome 优先，其次同族的 Chromium / Edge / Brave（都能开 CDP）。
 */
function chromeCandidates(): string[] {
  const home = homedir();
  const programFiles = process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
  const localAppData = process.env['LOCALAPPDATA'] ?? '';
  return [
    DEFAULT_CHROME_PATH,
    `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    `${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
    localAppData ? `${localAppData}\\Google\\Chrome\\Application\\chrome.exe` : '',
  ].filter(Boolean);
}

/** 定位浏览器可执行文件：显式入参 → `CHROME_BIN` → 常见路径；都没有返回空串 */
function resolveChromePath(explicit?: string): string {
  const wanted = [explicit, process.env.CHROME_BIN, ...chromeCandidates()].filter(
    (item): item is string => Boolean(item && item.trim()),
  );
  for (const candidate of wanted) if (existsSync(candidate)) return candidate;
  return '';
}

/** `GET {endpoint}/json/version` 探活；返回浏览器描述，失败返回 null */
async function probeChrome(endpoint: string, timeoutMs = 3_000): Promise<string | null> {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const body = (await response.json()) as { Browser?: unknown };
    return typeof body.Browser === 'string' ? body.Browser : 'Chrome';
  } catch {
    return null;
  }
}

/** 进程是否还活着（EPERM 说明活着但无权发信号） */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 读 Chrome 的 profile 单例锁（`SingletonLock` → `<hostname>-<pid>`）。
 *
 * 锁被一个**还活着**的 Chrome 持有时，新拉起的进程只会把命令行转发给它然后 exit 0，
 * 调试端口永远不会开——这正是「等满超时也起不来」最常见的真实原因，值得单独识别。
 */
function parseProfileLock(profileDir: string): { host: string; pid: number; alive: boolean } | null {
  try {
    const target = readlinkSync(`${profileDir}/SingletonLock`).trim();
    const matched = /^(.*)-(\d+)$/.exec(target);
    if (!matched) return null;
    const pid = Number(matched[2]);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    return { host: matched[1] ?? '', pid, alive: isProcessAlive(pid) };
  } catch {
    return null;
  }
}

/** 端口是否有进程在 listen（区分「CDP 没起来」与「端口被别人占了」） */
async function portAcceptsConnection(port: string, timeoutMs = 800): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: Number(port) });
    const done = (value: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** 读日志尾部，作为报错里的实际证据 */
function readLogTail(logPath: string, maxBytes = 4_000): string {
  try {
    const size = statSync(logPath).size;
    return readFileSync(logPath).subarray(Math.max(0, size - maxBytes)).toString('utf8').trim();
  } catch {
    return '';
  }
}

/** 把日志尾部压成一行，避免把整个 stderr 塞进界面文案 */
function shortenTail(tail: string, maxChars = 600): string {
  const lines = tail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    // 更新器 / crashpad 的噪声与本次启动无关，先剔掉
    .filter((line) => !/GoogleUpdater|crashpad|RLZ|update_service|event_history/i.test(line));
  // 有信号的行优先（是否 DevTools 就绪、报错、profile 冲突），没有就退回最后几行
  const signals = lines.filter((line) =>
    /DevTools listening|ERROR|FATAL|SingletonLock|profile|user-data-dir|Cannot|failed|cannot/i.test(line),
  );
  const picked = (signals.length > 0 ? signals : lines).slice(-4).join(' / ');
  return picked.length > maxChars ? `…${picked.slice(-maxChars)}` : picked;
}

export interface EnsureChromeResult {
  /** 是否本次由我们拉起（用于提示用户「可以关掉那个窗口了」） */
  started: boolean;
  /** 浏览器自述版本串 */
  browser: string;
}

/** 一次拉起任务的上下文：报错文案要靠它说清楚「谁、在哪、为什么」 */
interface LaunchContext {
  endpoint: string;
  port: string;
  chromePath: string;
  profileDir: string;
  logPath: string;
  pid: number | null;
}

interface LaunchTask {
  promise: Promise<EnsureChromeResult>;
  context: LaunchContext;
}

/**
 * 同一个 endpoint 只允许一个拉起任务在跑。
 *
 * 连点两次「网页端登录」、或两个平台同时登录时，第二次 spawn 只会撞上 profile 单例；
 * 更糟的是它会从零再等满一轮。这里把它合并成同一个任务。
 */
const LAUNCH_TASKS = new Map<string, LaunchTask>();

/** 给共享任务套一个「本次调用最多等多久」的外壳；超时不取消任务本身 */
async function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 超时文案：说清楚仍在后台续跑，重试即可，而不是让用户以为彻底失败 */
function timeoutError(context: LaunchContext, readyMs: number): Error {
  const lock = parseProfileLock(context.profileDir);
  const lockHint = lock
    ? lock.alive
      ? `；profile 锁被 PID ${lock.pid} 的 Chrome 持有（它没有开放调试端口，请先退出那个窗口）`
      : `；profile 锁指向已退出的 PID ${lock.pid}（残留锁，Chrome 会自动接管）`
    : '';
  const tail = readLogTail(context.logPath);
  return new Error(
    `已拉起 Chrome${context.pid ? `（PID ${context.pid}）` : ''}但调试端口 ${context.port} 在 ` +
      `${Math.round(readyMs / 1000)} 秒内未就绪${lockHint}。启动任务仍在后台继续，` +
      '稍后再点一次「网页端登录」即可直接连上，无需重启应用。' +
      (tail ? ` Chrome 日志（${context.logPath}）尾部：${shortenTail(tail)}` : ''),
  );
}

/** 拉起失败文案：spawn 失败 / 立刻退出 / 单例转发，都给出可执行的处置办法 */
function launchFailed(
  context: LaunchContext,
  kind: 'error' | 'exit',
  cause: Error | null,
  code: number | null,
  signal: NodeJS.Signals | null,
): Error {
  const lock = parseProfileLock(context.profileDir);
  const tail = readLogTail(context.logPath);
  const parts: string[] = [];
  if (kind === 'error') {
    parts.push(`无法启动 Chrome（${context.chromePath}）：${cause?.message ?? '未知错误'}。`);
  } else if (code === 0) {
    parts.push(
      `调试 Chrome 启动后立即退出（code=0）：同一 profile（${context.profileDir}）已有另一个 Chrome 在运行，` +
        `新进程把参数转发给它就退出了，而那个实例没有开放调试端口 ${context.port}。` +
        (lock?.alive ? `占用者 PID ${lock.pid}。` : '') +
        '请先退出那个 Chrome 窗口再重试；或用 POWER_METER_CHROME_PROFILE 换一个 profile 目录。',
    );
  } else {
    parts.push(
      `调试 Chrome 启动后立即退出（code=${code ?? 'null'}${signal ? `，signal=${signal}` : ''}）：${context.chromePath}。`,
    );
  }
  if (kind === 'error' && lock?.alive) parts.push(`profile 锁被 PID ${lock.pid} 的 Chrome 持有。`);
  parts.push('可用 CHROME_BIN 指定浏览器路径。');
  if (tail) parts.push(`Chrome 日志（${context.logPath}）尾部：${shortenTail(tail)}`);
  return new Error(parts.join(' '));
}

/**
 * 真正拉起 Chrome 并等到调试端口可用（最长 `ttlMs`）。
 *
 * 与 `tools/chrome-debug.sh` 同款参数：独立 profile + 固定调试端口。
 * Chrome 136+ 禁止对默认 user-data-dir 开启 `--remote-debugging-port`（传了会被静默忽略），
 * 因此这里的 profile 必须与用户日常浏览器完全隔离。
 *
 * stderr **落文件而不是管道**：Chrome 会持续往 stderr 打日志，管道读端一旦关闭，
 * Chrome 就可能因 SIGPIPE 退出；文件既能长期收集证据，也不影响它。
 */
function launchDebugChrome(context: LaunchContext, ttlMs: number): Promise<EnsureChromeResult> {
  return new Promise<EnsureChromeResult>((resolve, reject) => {
    try {
      mkdirSync(context.profileDir, { recursive: true });
    } catch {
      // profile / 日志不可写不致命：Chrome 自己也会重建 profile，最多丢诊断日志
    }

    let logFd: number | null = null;
    try {
      // 每次拉起都重写日志：只保留**这一次**的 stderr，避免上一次的
      // 「DevTools listening」残留在本次报错里张冠李戴
      logFd = openSync(context.logPath, 'w');
    } catch {
      logFd = null;
    }

    let child;
    try {
      child = spawn(
        context.chromePath,
        [
          `--remote-debugging-port=${context.port}`,
          `--user-data-dir=${context.profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-features=Translate,OptimizationHints',
          'about:blank',
        ],
        // detached + unref：服务端不持有浏览器生命周期，用户可随时关掉那个窗口
        { detached: true, stdio: ['ignore', 'ignore', logFd ?? 'ignore'] },
      );
    } catch (error) {
      if (logFd !== null) closeSync(logFd);
      reject(launchFailed(context, 'error', error as Error, null, null));
      return;
    }
    // 子进程已继承自己的 fd，父进程这份可以关掉了
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        // 忽略：fd 已交出去或已关闭
      }
    }

    context.pid = typeof child.pid === 'number' ? child.pid : null;
    child.unref();

    let spawnError: Error | null = null;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    child.on('error', (error) => {
      spawnError = error;
      exited = true;
    });
    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exited = true;
    });

    const deadline = Date.now() + ttlMs;
    void (async () => {
      for (;;) {
        const browser = await probeChrome(context.endpoint, 1_500);
        if (browser) {
          resolve({ started: true, browser });
          return;
        }
        if (spawnError) {
          reject(launchFailed(context, 'error', spawnError, exitCode, exitSignal));
          return;
        }
        if (exited) {
          // 退出前最后再探一次：极端情况下端口可能在退出瞬间才就绪（已被别的实例接管）
          const lastChance = await probeChrome(context.endpoint, 1_000);
          if (lastChance) resolve({ started: true, browser: lastChance });
          else reject(launchFailed(context, 'exit', null, exitCode, exitSignal));
          return;
        }
        if (Date.now() >= deadline) {
          reject(timeoutError(context, ttlMs));
          return;
        }
        await sleep(300);
      }
    })();
  });
}

/**
 * 确保调试 Chrome 在跑：先探活，没跑就按 `tools/chrome-debug.sh` 同款参数拉起。
 *
 * 失败策略（这里每一处都对应一次真实误报，见 docs/fixes/凭证抓取-调试Chrome启动超时误报-修复方案.md）：
 *   1. spawn 失败 / 进程立刻退出 → **立即**报错并带上 Chrome 日志，不空等；
 *   2. 端口被非 CDP 程序占用 → 立即说清楚，而不是等满超时后说「未就绪」；
 *   3. 只是慢 → 单次最多等 60 秒，且任务在后台续跑到 180 秒，用户重试即命中。
 */
export async function ensureDebugChrome(options?: {
  endpoint?: string;
  chromePath?: string;
  profileDir?: string;
  timeoutMs?: number;
}): Promise<EnsureChromeResult> {
  const endpoint = resolveEndpoint(options?.endpoint);

  // ① 已经在跑：直接复用（每次先探活，避免缓存住一个已经退出的实例）
  const already = await probeChrome(endpoint);
  if (already) return { started: false, browser: already };

  const port = portOf(endpoint);
  const readyMs = options?.timeoutMs ?? envMs('POWER_METER_CHROME_READY_TIMEOUT_MS', READY_TIMEOUT_MS);
  const ttlMs = Math.max(readyMs, envMs('POWER_METER_CHROME_LAUNCH_TTL_MS', LAUNCH_TTL_MS));

  // ② 端口被非 CDP 程序占着：连续探几次确认后立刻报错，不要白等
  if (await portAcceptsConnection(port)) {
    for (let round = 0; round < 3; round += 1) {
      const browser = await probeChrome(endpoint, 1_000);
      if (browser) return { started: false, browser };
      await sleep(600);
    }
    throw new Error(
      `端口 ${port} 已被其他程序占用，但它不是可用的调试 Chrome（${endpoint}/json/version 无响应）。` +
        '请先关掉占用该端口的程序，或用 CDP_ENDPOINT 指定其他端口。',
    );
  }

  // ③ 拉起：同一 endpoint 的并发调用共享同一个启动任务
  let task = LAUNCH_TASKS.get(endpoint);
  if (!task) {
    const chromePath = resolveChromePath(options?.chromePath);
    if (!chromePath) {
      throw new Error(
        `找不到 Chrome（已尝试：${[options?.chromePath, process.env.CHROME_BIN, DEFAULT_CHROME_PATH]
          .filter(Boolean)
          .join('、')} 等常见路径）。可用环境变量 CHROME_BIN 指定浏览器路径。`,
      );
    }
    const profileDir = options?.profileDir ?? process.env.POWER_METER_CHROME_PROFILE ?? DEFAULT_PROFILE_DIR;
    const context: LaunchContext = {
      endpoint,
      port,
      chromePath,
      profileDir,
      logPath: `${profileDir}/cdp-chrome.log`,
      pid: null,
    };
    const promise = launchDebugChrome(context, ttlMs);
    const created: LaunchTask = { promise, context };
    LAUNCH_TASKS.set(endpoint, created);
    // 成功 / 失败都要注销登记：否则下一次会永久拿到同一个已结束的任务
    const settle = (): void => {
      if (LAUNCH_TASKS.get(endpoint) === created) LAUNCH_TASKS.delete(endpoint);
    };
    void promise.then(settle, settle);
    task = created;
  }

  return await withDeadline(task.promise, readyMs, () => timeoutError(task.context, readyMs));
}

/**
 * 从 Cookie 头里取 Cookie 名清单（只回传名字，不回传值）。
 *
 * 供适配器做「登录态判据」：访客 Cookie 与登录态 Cookie 的区别只在名字上，
 * 值本身既不需要、也不应该离开采集器。
 */
export function cookieNamesOf(header: string): string[] {
  return header
    .split(';')
    .map((part) => part.trim().split('=')[0]?.trim() ?? '')
    .filter(Boolean);
}

/**
 * 主机是否属于目标站点：同域或**目标站的子域**。
 *
 * 不再接受「目标站的父域」（`site.endsWith('.' + host)`）——那会让 `qoder.com.cn`
 * 的请求把 `com.cn` 上的 Cookie 也算成命中。父域方向的放宽在 `capture.ts` 的
 * cookie jar 场景有意义（jar 里的 domain 可能写成父域），但这里取的是浏览器
 * **真实发出的头**，归属天然精确，无需放宽。
 */
export function hostMatches(host: string, site: string): boolean {
  const normalizedHost = host.replace(/^\./, '').toLowerCase();
  const normalizedSite = site.replace(/^\./, '').toLowerCase();
  if (!normalizedHost || !normalizedSite) return false;
  return normalizedHost === normalizedSite || normalizedHost.endsWith(`.${normalizedSite}`);
}

/** 从任意 request 头对象里取 Cookie（CDP 大小写归一到 `Cookie`，这里两种都认） */
function cookieOfHeaders(headers: unknown): string {
  if (!headers || typeof headers !== 'object') return '';
  const record = headers as Record<string, unknown>;
  const raw = record.Cookie ?? record.cookie;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * `Network.requestWillBeSentExtraInfo` 的 `associatedCookies` 里取一个归属域。
 *
 * 该字段是 CDP 里唯一能告诉我们「这条请求的 Cookie 属于哪个域」的旁证
 * （`requestWillBeSent` 只给 url、`ExtraInfo` 只给 headers + 这个数组）。
 * 只作为**次要**归属信号：主路径用 `requestId` 关联两个事件。
 */
function domainOfAssociatedCookies(associated: unknown): string {
  if (!Array.isArray(associated)) return '';
  for (const item of associated) {
    if (!item || typeof item !== 'object') continue;
    // 被浏览器拦掉的 Cookie 不代表真实发送，不能作为归属依据
    if ((item as { blocked?: unknown }).blocked === true) continue;
    const cookie = (item as { cookie?: unknown }).cookie;
    if (!cookie || typeof cookie !== 'object') continue;
    const domain = (cookie as { domain?: unknown }).domain;
    if (typeof domain === 'string' && domain.trim()) return domain.trim().replace(/^\./, '');
  }
  return '';
}

/** 把 URL 解析成主机名；解析失败返回空串 */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export interface CookieCollector {
  /** 取指定站点域上已采集到的 Cookie 头；没有则返回 null */
  cookieFor(sites: string[]): string | null;
  /**
   * 取指定站点域上已采集到的 Cookie **名**清单（不含值）。
   *
   * 给适配器做「登录态判据」用：访客 Cookie 与登录态 Cookie 的差别只在名字上，
   * 值不该离开采集器，更不该进入日志或 HTTP 响应。
   */
  cookieNamesFor(sites: string[]): string[];
  /**
   * 页面**自己**请求过的、以 `pathSuffix` 结尾的地址是否拿到 2xx。
   *
   * 这是站点无关的功能性证据：登录态下身份接口返回 200、访客态返回 401
   * （Qoder 实测：`/api/v1/me` 200 vs 401）。当登录态 Cookie 名随上游改版变化时，
   * 适配器仍能靠它判定「确实登录成功了」。
   */
  sawSuccessfulRequest(pathSuffix: string): boolean;
  /**
   * 距上一次采到任何网络事件过去了多少毫秒（从未采到返回 0）。
   *
   * 供适配器决定「要不要刷新页面」：页面正在发请求（用户在登录/页面在轮询）
   * 时不应刷新——刷新会重置用户正在填写的表单；只有页面**确实空闲**时才值得刷。
   */
  idleMs(): number;
  /** 重新加载当前页面，触发新一轮请求（用于用户刚登录完、页面还没发请求的场景） */
  reload(): Promise<void>;
  /**
   * 读取页面 `localStorage` 的字符串值；未设置 / 不可读时返回空串。
   *
   * 只供「登录态存在 localStorage 里」的平台使用（MiniMax 的 `_token`、
   * `UNIQUE_USER_ID`）。值不离开服务端，也不会写进日志或 HTTP 响应。
   */
  localStorageItem(key: string): Promise<string>;
  /**
   * 读取页面 `localStorage` 里的 JSON 对象（如 MiniMax 的 `user_detail_agent`）；
   * 不存在 / 不是合法对象时返回 null。
   */
  localStorageObject(key: string): Promise<Record<string, unknown> | null>;
  /** 关掉我们开出来的标签页与连接（不关闭整个浏览器） */
  close(): Promise<void>;
}

/**
 * 开一个标签页并采集它发出的请求头里的 Cookie。
 *
 * 用浏览器级连接 + `Target.createTarget` 新开标签页，而不是复用现有标签页：
 * 用户可能开着别的页面，导航他的标签页会打断他。
 */
export async function openCookieCollector(options: {
  endpoint?: string;
  url: string;
  timeoutMs?: number;
}): Promise<CookieCollector> {
  const endpoint = (options.endpoint ?? process.env.CDP_ENDPOINT ?? DEFAULT_CDP_ENDPOINT).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 10_000;

  // 浏览器级 WebSocket：只有它能调 Target.* 开新标签页
  let browserWsUrl = '';
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(3_000) });
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof body.webSocketDebuggerUrl === 'string') browserWsUrl = body.webSocketDebuggerUrl;
  } catch {
    // 落到下面的统一报错
  }
  if (!browserWsUrl) throw new Error('调试 Chrome 未就绪（拿不到 webSocketDebuggerUrl）');

  const browser = await CdpConnection.connect(browserWsUrl, timeoutMs);

  const created = (await browser.send('Target.createTarget', { url: options.url })) as { targetId?: string };
  const targetId = created?.targetId;
  if (!targetId) {
    browser.close();
    throw new Error('无法在调试 Chrome 中新建标签页');
  }
  const attached = (await browser.send('Target.attachToTarget', { targetId, flatten: true })) as {
    sessionId?: string;
  };
  const sessionId = attached?.sessionId;
  if (!sessionId) {
    browser.close();
    throw new Error('无法附着到新建的标签页');
  }

  // 已采集到的 Cookie：host → 头值。xhr/fetch 优先，其它类型兜底
  const byHost = new Map<string, string>();
  const fallbackByHost = new Map<string, string>();

  /**
   * 采集靠 `requestId` 把两个事件拼起来：
   *
   *   - `Network.requestWillBeSent`        → 只提供 url（→ host）与 resourceType
   *   - `Network.requestWillBeSentExtraInfo` → 只提供真实请求头（Cookie 在这里）
   *
   * 为什么必须这样拼（Chrome 155 实测，见 docs/fixes/Qoder-网页端登录一直等待-修复方案.md §2）：
   *   1. `requestWillBeSent.request.headers` 里**从来没有** Cookie（XHR/Fetch 14/14 为空），
   *      旧实现读它 → 恒取不到；
   *   2. `ExtraInfo` 的参数里**没有** host / url（协议只有 requestId / associatedCookies /
   *      headers / connectTiming / ...），旧实现读 `params.host` → 恒为空串；
   *   3. 两个事件到达顺序**不固定**（实测同一 requestId 上 ExtraInfo 先到 17 次、
   *      requestWillBeSent 先到 23 次），所以必须双向缓冲：谁后到谁负责补齐。
   */
  const requestMeta = new Map<string, { host: string; path: string; type: string }>();
  const cookieByRequest = new Map<string, string>();
  /** 页面**自己**请求成功（2xx）过的 pathname，供适配器做功能性登录判据 */
  const successPaths = new Set<string>();
  /** 最近一次采到网络事件的时间（0 = 还没采到），供 `idleMs()` 判断页面是否空闲 */
  let lastEventAt = 0;

  /**
   * 单条请求的元信息上限。
   *
   * 登录会话可长达数分钟、页面每秒都在发请求（实测 ~150 请求/16 秒），
   * 不设上限会让两个 Map 无界增长。超出后按插入顺序丢弃最旧的条目：
   * 被丢掉的都是早已归置完毕的历史请求，不影响后续采集。
   */
  const REQUEST_META_LIMIT = 4_000;
  const trimMaps = (): void => {
    while (requestMeta.size > REQUEST_META_LIMIT) {
      const oldest = requestMeta.keys().next().value;
      if (oldest === undefined) break;
      requestMeta.delete(oldest);
    }
    while (cookieByRequest.size > REQUEST_META_LIMIT) {
      const oldest = cookieByRequest.keys().next().value;
      if (oldest === undefined) break;
      cookieByRequest.delete(oldest);
    }
  };

  /** 两个事件到齐后归置；缺任一半就等对方到达时再补一次 */
  const place = (requestId: string): void => {
    const meta = requestMeta.get(requestId);
    const cookie = cookieByRequest.get(requestId);
    if (!meta || !cookie || !meta.host) return;
    if (meta.type === 'XHR' || meta.type === 'Fetch') byHost.set(meta.host, cookie);
    else if (!fallbackByHost.has(meta.host)) fallbackByHost.set(meta.host, cookie);
  };

  const offMain = browser.on('Network.requestWillBeSent', (params, sid) => {
    if (sid !== sessionId) return;
    const request = params.request;
    if (!request || typeof request !== 'object') return;
    const record = request as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url : '';
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    lastEventAt = Date.now();
    let path = '';
    try {
      path = new URL(url).pathname;
    } catch {
      path = '';
    }
    requestMeta.set(requestId, {
      host: hostOf(url),
      path,
      type: typeof params.type === 'string' ? params.type : '',
    });
    trimMaps();
    // Cookie 可能先于本条到达（E 先到 14 次）：到齐即归置
    place(requestId);
  });

  const offExtra = browser.on('Network.requestWillBeSentExtraInfo', (params, sid) => {
    if (sid !== sessionId) return;
    const headers = params.headers;
    if (!headers || typeof headers !== 'object') return;
    const cookie = cookieOfHeaders(headers);
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!cookie || !requestId) return;
    lastEventAt = Date.now();
    cookieByRequest.set(requestId, cookie);
    trimMaps();
    // requestWillBeSent 已到且 host 可用 → 直接归置；否则用 associatedCookies 的域做兜底归属，
    // 等 requestWillBeSent 到达时 place() 会用更准的 url 覆盖主池
    const known = requestMeta.get(requestId);
    if (known?.host) {
      place(requestId);
      return;
    }
    const domain = domainOfAssociatedCookies(params.associatedCookies);
    if (domain && !fallbackByHost.has(domain)) fallbackByHost.set(domain, cookie);
  });

  // 记录「页面自己请求成功」的地址：登录态下身份接口 200、访客态 401，
  // 这条功能性证据不依赖 Cookie 名，站点/上游改版时仍成立
  const offResponse = browser.on('Network.responseReceived', (params, sid) => {
    if (sid !== sessionId) return;
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const status = (params.response as { status?: unknown } | undefined)?.status;
    if (!requestId || typeof status !== 'number') return;
    lastEventAt = Date.now();
    const meta = requestMeta.get(requestId);
    if (meta && meta.path && status >= 200 && status < 300) successPaths.add(meta.path);
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    offMain();
    offExtra();
    offResponse();
    try {
      await browser.send('Target.closeTarget', { targetId }, undefined, 2_000);
    } catch {
      // 标签页可能已被用户关掉
    }
    browser.close();
  };

  try {
    await browser.send('Network.enable', {}, sessionId, timeoutMs);
    await browser.send('Page.enable', {}, sessionId, timeoutMs);
    // 标签页已按 url 打开；这里再显式导航一次，确保 Network.enable 之后能收到请求
    await browser.send('Page.navigate', { url: options.url }, sessionId, timeoutMs);
  } catch (error) {
    await close();
    throw error;
  }

  /** 查 Cookie 头：先查 xhr/fetch 池，再查兜底池（两个池共用同一匹配规则） */
  const findCookie = (sites: string[]): string | null => {
    for (const host of byHost.keys()) {
      if (sites.some((site) => hostMatches(host, site))) return byHost.get(host) ?? null;
    }
    for (const host of fallbackByHost.keys()) {
      if (sites.some((site) => hostMatches(host, site))) return fallbackByHost.get(host) ?? null;
    }
    return null;
  };

  /**
   * 在页面上下文执行一次取值表达式（只读，`returnByValue`）。
   *
   * 页面导航 / 权限限制 / 执行上下文销毁都会让 `Runtime.evaluate` 失败：
   * 对登录轮询来说这只是「还没好」，返回 undefined 交给上层继续等待，
   * 不把一次瞬时失败升级成登录失败。
   */
  const evaluateValue = async (expression: string): Promise<unknown> => {
    if (closed) return undefined;
    try {
      const outcome = (await browser.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
        timeoutMs,
      )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (outcome?.exceptionDetails) return undefined;
      return outcome?.result?.value;
    } catch {
      return undefined;
    }
  };

  const localStorageValue = async (key: string): Promise<string> => {
    const raw = await evaluateValue(
      `(() => { try { return localStorage.getItem(${JSON.stringify(key)}) ?? ''; } catch { return ''; } })()`,
    );
    return typeof raw === 'string' ? raw : '';
  };

  return {
    cookieFor: findCookie,
    // 刻意不通过 `this.cookieFor` 调用：解构取用（const { cookieFor } = collector）时 this 会丢
    cookieNamesFor(sites: string[]): string[] {
      const header = findCookie(sites);
      return header ? cookieNamesOf(header) : [];
    },
    sawSuccessfulRequest(pathSuffix: string): boolean {
      // 精确匹配 pathname：用 endsWith 会把 `/x/api/v1/me` 甚至无关后缀也算命中，
      // 而这条判据是「登录成功」的门禁，宁可严格。
      return successPaths.has(pathSuffix);
    },
    idleMs(): number {
      return lastEventAt === 0 ? 0 : Date.now() - lastEventAt;
    },
    async reload(): Promise<void> {
      if (closed) return;
      try {
        await browser.send('Page.reload', {}, sessionId, timeoutMs);
      } catch {
        // 刷新失败不致命：下一轮轮询还会再试
      }
    },
    localStorageItem: localStorageValue,
    async localStorageObject(key: string): Promise<Record<string, unknown> | null> {
      const raw = await localStorageValue(key);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    },
    close,
  };
}
