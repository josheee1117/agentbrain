/**
 * 批量命令的并发骨架（pm 单 39）：最多 N 批模型请求同时在途，结果按批次原顺序提交。
 * 提交慢的那一批卡住后面的：前一批没提交，后一批先回来也只等着，所以写下的事件和串行时完全一样。
 * 任何一步抛错（失租、写库失败）都停止发新请求、丢掉没轮到提交的结果，等在途请求落定后把错抛出去。
 */

/** 写死的上限，不给配置键（§2.2）。 */
export const MAX_CONCURRENCY = 8;
export const DEFAULT_CONCURRENCY = 4;

/** 入口校验：不给用默认值；给了必须是 1 到上限的整数，否则立即报错。 */
export function resolveConcurrency(raw: number | undefined, fallback = DEFAULT_CONCURRENCY): number {
  if (raw === undefined) return fallback;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_CONCURRENCY) throw new Error(`--concurrency 必须是 1 到 ${MAX_CONCURRENCY} 的整数，收到: ${raw}`);
  return raw;
}

/**
 * next 在有空位时被调用：返回下一批要发的请求，没有了返回 null。调用时刻就是"发出"的时刻，
 * 所以依赖当前库状态的批（主题回填）在这里现读现建。commit 按发出顺序逐个调用，上一个返回后才轮到下一个。
 * 请求本身不该抛普通错误（模型出错由 ask 自己记进报告、返回 null）；抛出来的一律当致命错误。
 */
export async function runOrdered<T>(concurrency: number, next: () => (() => Promise<T>) | null, commit: (answer: T) => void | Promise<void>): Promise<void> {
  const inflight: Promise<T>[] = [];
  const fill = () => {
    while (inflight.length < concurrency) {
      const ask = next();
      if (!ask) return;
      const p = ask();
      p.catch(() => {}); // 轮不到提交就停下的批，它的失败由 finally 里的等待吞掉，不报未处理拒绝
      inflight.push(p);
    }
  };
  try {
    fill();
    while (inflight.length) {
      const answer = await inflight[0];
      inflight.shift();
      await commit(answer);
      fill();
    }
  } finally {
    await Promise.allSettled(inflight);
  }
}
