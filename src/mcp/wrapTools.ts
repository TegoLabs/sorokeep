/* eslint-disable @typescript-eslint/no-explicit-any */
type ToolHandler = (...args: any[]) => unknown;
type Registrar = (...args: any[]) => any;

/**
 * Wrap the handler of every tool registered on an MCP server from now on.
 *
 * Covers both registration methods. They share this one place because a check
 * added to only one of them silently skips the tools that use the other. In
 * every overload the name comes first and the handler last.
 */
export function wrapToolHandlers<T extends { tool: Registrar; registerTool?: Registrar }>(
    server: T,
    wrap: (toolName: string, handler: ToolHandler) => ToolHandler,
): T {
    const wrapRegistrar = (register: Registrar): Registrar => (...args: any[]) =>
        register(...args.slice(0, -1), wrap(args[0] as string, args[args.length - 1] as ToolHandler));

    server.tool = wrapRegistrar(server.tool.bind(server)) as T["tool"];
    if (server.registerTool) {
        server.registerTool = wrapRegistrar(server.registerTool.bind(server)) as T["registerTool"];
    }
    return server;
}
