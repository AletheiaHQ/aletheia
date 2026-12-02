// Short RPC retry delays in tests (the real client waits up to ~6 s between retries).
import { rpcConfig } from '../src/chain/rpc';
rpcConfig.retryBaseMs = 5;
