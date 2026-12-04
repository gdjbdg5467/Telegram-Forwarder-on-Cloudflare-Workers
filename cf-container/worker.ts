/**
 * Cloudflare Containers 版中继器的 Worker / Durable Object 入口。
 *
 * 职责：
 *  - 启动容器并保持存活（alarm 定时保活，避免 MTProto 长连接被休眠打断）
 *  - 提供 /health、/start、/stop 端点
 *  - 把 secrets（TG_API_ID / TG_API_HASH / TG_SESSION）通过环境变量交给容器
 *
 * 部署前需要 Workers Paid 计划（Containers 不支持 Free）。
 */
import { DurableObject } from "cloudflare:workers";

interface Env {
  TELEGRAM_RELAY: DurableObjectNamespace<TelegramRelay>;
  TG_API_ID: string;
  TG_API_HASH: string;
  TG_SESSION: string;
  TG_RELAY_CONFIG: string;
}

const PORT = 8080;
const KEEPALIVE_MS = 4 * 60 * 1000;

export class TelegramRelay extends DurableObject<Env> {
  private started = false;

  async ensureRunning() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        env: {
          TG_API_ID: this.env.TG_API_ID,
          TG_API_HASH: this.env.TG_API_HASH,
          TG_SESSION: this.env.TG_SESSION,
          TG_RELAY_CONFIG: this.env.TG_RELAY_CONFIG,
        },
        enableInternet: true,
      });
      await container.monitor();
    }
    // 防止空闲休眠：容器在 DO 无请求一段时间后会被回收
    await container.setInactivityTimeout(60 * 60 * 1000);
    this.started = true;
    await this.keepAlive();
  }

  async keepAlive() {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  /** alarm 唤醒容器，维持 Telethon 长连接 */
  async alarm() {
    try {
      await this.ensureRunning();
      const port = this.ctx.container.getTcpPort(PORT);
      await port.fetch(new Request("http://container/health"));
    } catch (error) {
      console.error("relay container keepalive failed", error);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health") {
      return Response.json({
        running: this.ctx.container.running,
        started: this.started,
      });
    }
    if (path === "/stop") {
      await this.ctx.container.destroy();
      this.started = false;
      return Response.json({ stopped: true });
    }
    await this.ensureRunning();
    return Response.json({ ok: true, running: this.ctx.container.running });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.TELEGRAM_RELAY.idFromName("main");
    return env.TELEGRAM_RELAY.get(id).fetch(request);
  },

  /** Cron 兜底：即使没有 HTTP 请求也唤醒一次 */
  async scheduled(_controller: unknown, env: Env) {
    const id = env.TELEGRAM_RELAY.idFromName("main");
    await env.TELEGRAM_RELAY.get(id).fetch(new Request("https://relay/health"));
  },
};
