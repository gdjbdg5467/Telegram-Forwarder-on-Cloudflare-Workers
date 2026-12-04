/**
 * Cloudflare Containers 版中继器：Worker + Durable Object 入口。
 *
 * 容器里跑常驻 Telethon 用户账号（MTProto 长连接），做到实时 + 文件完整直达。
 * 关键实现按官方 status-hooks 模式：
 *  - monitor() 用 ctx.waitUntil 挂着，绝不 await（await 会一直阻塞到容器退出）
 *  - start() 后轮询 /health 等端口就绪，并发请求共享同一个启动 Promise
 *  - constructor 中若容器已在运行，恢复 monitor 与 inactivity timeout
 *  - alarm 每 4 分钟唤醒 DO，防止容器因空闲被回收
 */
import { DurableObject } from "cloudflare:workers";

interface Env {
  TELEGRAM_RELAY: DurableObjectNamespace<TelegramRelay>;
  TG_API_ID: string;
  TG_API_HASH: string;
  TG_SESSION: string;
  TG_RELAY_CONFIG: string;
  RELAY_STATE_URL: string;
  RELAY_STATE_TOKEN: string;
}

const PORT = 8080;
const KEEPALIVE_MS = 4 * 60 * 1000;
/** 官方上限 6 小时；配合 4 分钟 alarm，容器可持续运行 */
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export class TelegramRelay extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
      this.observeExit();
    }
  }

  /** monitor() 只挂 waitUntil，不阻塞业务流程 */
  private observeExit(): void {
    if (this.monitoring || !this.ctx.container) return;
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => console.log("relay container exited cleanly"))
      .catch((error: unknown) => console.error("relay container failed", error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }

  private containerEnv(): Record<string, string> {
    return {
      TG_API_ID: this.env.TG_API_ID,
      TG_API_HASH: this.env.TG_API_HASH,
      TG_SESSION: this.env.TG_SESSION,
      TG_RELAY_CONFIG: this.env.TG_RELAY_CONFIG,
      RELAY_STATE_URL: this.env.RELAY_STATE_URL,
      RELAY_STATE_TOKEN: this.env.RELAY_STATE_TOKEN,
    };
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("no container bound to this Durable Object");
    if (!container.running) {
      container.start({
        image: container.images?.base,
        instance: "lite",
        enableInternet: true,
        env: this.containerEnv(),
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.scheduleKeepAlive();

    const port = container.getTcpPort(PORT);
    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`health returned ${response.status}`);
        console.log("relay container is ready");
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(200);
      }
    }
    throw new Error("relay container did not become ready on port 8080", { cause: lastError });
  }

  private async scheduleKeepAlive(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  /** 定时唤醒，维持常驻 MTProto 长连接 */
  async alarm(): Promise<void> {
    try {
      if (this.ctx.container) {
        await this.ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        const port = this.ctx.container.getTcpPort(PORT);
        const res = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(2000),
        });
        await res.body?.cancel();
      }
    } catch (error) {
      console.error("relay keepalive check failed", error);
      this.starting = undefined;
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/stop") {
      await this.ctx.container?.destroy();
      this.starting = undefined;
      return Response.json({ stopped: true });
    }
    if (path === "/status") {
      return Response.json({
        running: Boolean(this.ctx.container?.running),
        monitoring: Boolean(this.monitoring),
      });
    }
    // 并发请求共享同一次启动 + 就绪检查
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    return Response.json({ ok: true, running: this.ctx.container?.running });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.TELEGRAM_RELAY.idFromName("main");
    return env.TELEGRAM_RELAY.get(id).fetch(request);
  },

  /** Cron 兜底：即使没有外部 HTTP 请求也唤醒一次 */
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    const id = env.TELEGRAM_RELAY.idFromName("main");
    await env.TELEGRAM_RELAY.get(id).fetch(new Request("https://relay/status"));
  },
};
