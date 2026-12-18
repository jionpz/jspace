/** OpenCode 2 accepts the V1 path too. Follow an existing config instead of
 * shadowing its server with a second entry; other harnesses are unchanged. */
export function mcpServerPath(doc: unknown, path: string): string {
  if (path !== "mcp.gbrain" || !doc || typeof doc !== "object" || !("mcp" in doc)) return path;
  const mcp = doc.mcp;
  if (!mcp || typeof mcp !== "object" || !("servers" in mcp)) return path;
  const servers = mcp.servers;
  if (servers && typeof servers === "object" && !Array.isArray(servers)
      && !("type" in servers && typeof servers.type === "string") && ("gbrain" in servers || !("gbrain" in mcp))) return "mcp.servers.gbrain";
  return path;
}
