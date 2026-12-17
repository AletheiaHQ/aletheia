// Server-only AsyncLocalStorage RPC priority context (H1).
// Kept separate from src/chain/rpc.ts so browser Vite bundles never import node:async_hooks.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setRpcPriorityContext, type RpcPriority, type RpcPriorityRef } from '../../src/chain/rpc';

export type RpcPriorityBox = RpcPriorityRef;

const als = new AsyncLocalStorage<RpcPriorityBox>();

setRpcPriorityContext(() => als.getStore());

export function runWithRpcPriority<T>(priorityOrBox: RpcPriority | RpcPriorityBox, fn: () => T): T {
  const box: RpcPriorityBox = typeof priorityOrBox === 'string' ? { priority: priorityOrBox } : priorityOrBox;
  return als.run(box, fn);
}

export function currentRpcPriority(): RpcPriority | undefined {
  return als.getStore()?.priority;
}
