import { wrapToolHandlers } from "../../mcp/wrapTools.js";
import { Counter } from "prom-client";

export const mcpToolInvocationsCounter = new Counter({
    name: "sorokeep_mcp_tool_invocations_total",
    help: "Total number of times each MCP tool has been invoked",
    labelNames: ["tool_name"] as const,
});

/**
 * Count every tool invocation in sorokeep_mcp_tool_invocations_total. Purely
 * observational: the handler's result or error passes through unchanged.
 */
export function instrumentMcpToolInvocations<T extends { tool: (...args: any[]) => any }>(server: T): T {
    return wrapToolHandlers(server, (toolName, handler) => (...args) => {
        mcpToolInvocationsCounter.inc({ tool_name: toolName });
        return handler(...args);
    });
}
