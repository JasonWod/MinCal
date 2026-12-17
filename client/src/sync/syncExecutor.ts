import { create } from "zustand";

// 单一同步执行器（US-006 / S01）。
//
// 所有由本地变更触发的同步副作用（入队、上传、服务器回写等）都通过
// enqueue() 提交，内部用一条 Promise 链串行执行：
//  - 同一事件的连续 update 按入队顺序生效，不会互相覆盖；
//  - 单个任务失败只记录 lastError，不阻塞后续任务（错误隔离）；
//  - 状态通过 zustand store 暴露，供托盘等 UI 订阅显示。

export interface SyncExecutorState {
  /** 已提交、尚未完成的任务数（含正在执行的一个） */
  pending: number;
  /** 当前是否有任务正在执行 */
  running: boolean;
  /** 最近一次任务失败的错误信息；成功不主动清除 */
  lastError: string | null;
  /** 最近一次任务（无论成败）完成的时间戳 */
  lastDoneAt: number | null;
}

export const useSyncExecutorStore = create<SyncExecutorState>(() => ({
  pending: 0,
  running: false,
  lastError: null,
  lastDoneAt: null,
}));

class SyncExecutor {
  private chain: Promise<void> = Promise.resolve();

  /**
   * 提交一个同步任务，保证按提交顺序串行执行。
   * 任务失败时返回的 Promise 会 reject（调用方需自行 catch），
   * 但链上的后续任务照常执行。
   */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    useSyncExecutorStore.setState((s) => ({ pending: s.pending + 1 }));
    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        useSyncExecutorStore.setState({ running: true });
        try {
          const result = await task();
          useSyncExecutorStore.setState({ lastDoneAt: Date.now() });
          resolve(result);
        } catch (e) {
          useSyncExecutorStore.setState({
            lastError: e instanceof Error ? e.message : String(e),
            lastDoneAt: Date.now(),
          });
          reject(e);
        } finally {
          // pending 减一；若队列里还有任务则立即接续（running 由下一个 run 置位）。
          useSyncExecutorStore.setState((s) => ({
            pending: Math.max(0, s.pending - 1),
            running: s.pending > 1,
          }));
        }
      };
      this.chain = this.chain.then(run, run);
    });
  }

  /** 供 UI 读取当前执行器状态 */
  getState(): SyncExecutorState {
    return useSyncExecutorStore.getState();
  }

  /** 供 UI 订阅状态变化，返回取消订阅函数 */
  subscribe(listener: (state: SyncExecutorState) => void): () => void {
    return useSyncExecutorStore.subscribe(listener);
  }

  /** 等待当前已提交的任务全部执行完毕（测试与初始化用） */
  async drain(): Promise<void> {
    await this.chain;
  }
}

export const syncExecutor = new SyncExecutor();