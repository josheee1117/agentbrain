/**
 * 批量回填遇到整体故障就停发新批（pm 单 44，单 39 审查重要 1）：
 * 鉴权失败、限流是整个渠道的问题，发再多批也一样；断连、超时、HTTP 错误如果在途窗口里每个请求都失败，也当整个渠道不可用。
 * 单批漏答（回复读不出、缺这一题的结论）不是整体故障，照旧继续。不持久化熔断状态：停下后留在待判，下次重跑照常。
 * 并发 1 时窗口就是 1，一个传输失败就停。
 */
import { WorkFailure, authFailed } from "./llm.ts";

const TRANSPORT_CODES = new Set(["network", "timeout", "http_error"]);

export class FailureGate {
  private streak = 0;
  private reason: string | null = null;
  private readonly window: number;

  constructor(window: number) {
    this.window = window;
  }

  /** 停发新批的原因；还能发返回 null。 */
  get stopped(): string | null {
    return this.reason;
  }

  /** 一个请求拿到了能读的回复。 */
  succeeded(): void {
    this.streak = 0;
  }

  /** 一个请求失败了：整体故障马上停，传输失败攒满一个在途窗口才停，别的（回复读不出）算漏答、清零。 */
  failed(e: unknown): void {
    if (this.reason) return;
    // 413 是这一批请求太大，换小批或下次重跑就行，不是渠道故障：只让当前批失败，后面的批照常发
    if (e instanceof WorkFailure && e.status === 413) this.streak = 0;
    else if (authFailed(e)) this.reason = "鉴权失败（密钥失效或没权限）";
    else if (e instanceof WorkFailure && e.code === "http_429") this.reason = "模型接口限流";
    else if (e instanceof WorkFailure && TRANSPORT_CODES.has(e.code)) {
      if (++this.streak >= this.window) this.reason = `在途的 ${this.window} 个请求全是传输失败（${e.code}）`;
    } else this.streak = 0;
  }
}
