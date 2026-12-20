/** 仅用于 scripts/e2e.mjs 在 Node 内跑通 Worker/DO/Workflow，不参与线上构建 */
export class DurableObject<T = unknown> {
  ctx: any;
  env: T;
  constructor(ctx: any, env: T) { this.ctx = ctx; this.env = env; }
}
export class WorkflowEntrypoint<T = unknown, P = unknown> {
  ctx: any;
  env: T;
  constructor(ctx: any, env: T) { this.ctx = ctx; this.env = env; }
  async run(_event: { payload: P }, _step: any): Promise<unknown> { return null; }
}
export class WorkerEntrypoint<T = unknown> {
  ctx: any;
  env: T;
  constructor(ctx: any, env: T) { this.ctx = ctx; this.env = env; }
}
export function waitUntil(p: Promise<unknown>): void {
  const g = globalThis as any;
  (g.__waitUntil ??= []).push(Promise.resolve(p));
}
