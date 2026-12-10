import { createMcpHandler } from "mcp-handler";
import { registerAllTools } from "@/lib/tools";
import { runWithRequestKeys } from "@/lib/context";

const mcpHandler = createMcpHandler(
  (server) => {
    registerAllTools(server);
  },
  {
    capabilities: {},
  },
  {
    basePath: "/api",
    maxDuration: 300,
    // Request URLs carry API keys, so detailed request logging stays off.
    verboseLogs: false,
  }
);

async function handler(req: Request) {
  const url = new URL(req.url);
  return runWithRequestKeys(
    {
      ecosKey: url.searchParams.get("ecos_key") ?? undefined,
      fredKey: url.searchParams.get("fred_key") ?? undefined,
      krxKey: url.searchParams.get("krx_key") ?? undefined,
      dartKey: url.searchParams.get("dart_key") ?? undefined,
      fscKey: url.searchParams.get("fsc_key") ?? undefined,
    },
    () => mcpHandler(req)
  );
}

// Without an explicit HEAD export, Next.js routes HEAD to GET and the MCP
// handler never finishes the response. Answer HEAD right away instead.
function head() {
  return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
}

export { handler as GET, handler as POST, handler as DELETE, head as HEAD };
