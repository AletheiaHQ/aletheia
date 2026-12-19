// Rolling 5-minute MCP telemetry for /health (`mcp: { callsLast5Min, errorsLast5Min }`).
const MCP_STATS_WINDOW_MS = 5 * 60_000;
const MCP_STATS_MAX_ENTRIES = 10_000;

const mcpCallTimestamps: number[] = [];
const mcpErrorTimestamps: number[] = [];

function pruneTimestamps(arr: number[], nowMs: number) {
  const cutoff = nowMs - MCP_STATS_WINDOW_MS;
  let i = 0;
  while (i < arr.length && arr[i] < cutoff) i++;
  if (i > 0) arr.splice(0, i);
  if (arr.length > MCP_STATS_MAX_ENTRIES) {
    arr.splice(0, arr.length - MCP_STATS_MAX_ENTRIES);
  }
}

export function recordMcpCall(nowMs: number) {
  pruneTimestamps(mcpCallTimestamps, nowMs);
  mcpCallTimestamps.push(nowMs);
}

export function recordMcpError(nowMs: number) {
  pruneTimestamps(mcpErrorTimestamps, nowMs);
  mcpErrorTimestamps.push(nowMs);
}

export function getMcpHealth(nowMs = Date.now()): { callsLast5Min: number; errorsLast5Min: number } {
  pruneTimestamps(mcpCallTimestamps, nowMs);
  pruneTimestamps(mcpErrorTimestamps, nowMs);
  return {
    callsLast5Min: mcpCallTimestamps.length,
    errorsLast5Min: mcpErrorTimestamps.length,
  };
}

export function resetMcpStats() {
  mcpCallTimestamps.length = 0;
  mcpErrorTimestamps.length = 0;
}
