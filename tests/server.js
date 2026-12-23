// A small MCP server that meets the requirements. Tests break one thing at a time. With `oauth`, every call needs sign-in.
import { createServer } from "node:http";

const page = (title, body) => `<!doctype html><html lang="en"><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const PAGES = {
  "/privacy": page(
    "Tides privacy policy",
    `<p>What we collect: the harbour names you look up. We collect nothing else.</p>
    <p>How we use it: we use it to answer your question and to keep the service running.</p>
    <p>Sharing: we do not sell or share it with third parties, except our hosting provider.</p>
    <p>Retention: we delete it after 30 days. Contact privacy@tides.example with questions.</p>`,
  ),
  "/docs": page(
    "Connect Tides to Claude",
    `<h2>Setup</h2><p>Add a custom connector in Claude with this server's address. There is no sign-in.</p>
    <h2>Example prompts</h2><ul><li>"When is high tide in Dover today?"</li><li>"Which harbours do you cover?"</li><li>"Is the tide going out in Brest?"</li></ul>
    <h2>Troubleshooting</h2><p>If no tools show up, remove the connector and add it again. For support, write to help@tides.example.</p>`,
  ),
};

export async function startServer({ change = () => {}, oauth } = {}) {
  const tool = {
    name: "list_harbours",
    title: "List harbours",
    description: "Returns the harbours that have tide tables.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  change(tool);
  const answer = ({ method, params = {} }) => {
    if (method === "initialize")
      return { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "tides", version: "1.0.0" }, instructions: "Looks up tide tables." } };
    if (method === "ping") return { result: {} };
    if (method === "tools/list") return { result: { tools: [tool] } };
    if (method !== "tools/call") return { error: { code: -32601, message: "Method not found" } };
    if (params.name !== tool.name) return { error: { code: -32602, message: `Unknown tool: ${params.name}` } };
    const extra = Object.keys(params.arguments ?? {});
    if (extra.length) return { result: { isError: true, content: [{ type: "text", text: `This tool takes no input. Remove: ${extra.join(", ").slice(0, 60)}` }] } };
    return { result: { content: [{ type: "text", text: "Dover, Brest, Bergen" }] } };
  };
  const server = createServer(async (req, res) => {
    const send = (status, type, body) => res.writeHead(status, { "content-type": type }).end(body);
    const { pathname } = new URL(req.url, "http://localhost");
    if (oauth) {
      const origin = `http://${req.headers.host}`;
      const metadata = {
        "/.well-known/oauth-protected-resource/mcp": { resource: `${origin}/mcp`, authorization_servers: [origin] },
        "/.well-known/oauth-authorization-server": {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          ...oauth,
        },
      }[pathname];
      if (metadata) return send(200, "application/json", JSON.stringify(metadata));
      if (pathname === "/mcp") return res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }).end();
    }
    if (pathname !== "/mcp") return PAGES[pathname] ? send(200, "text/html", PAGES[pathname]) : send(404, "text/plain", "Not found");
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const reply = (id, body, status = 200) => send(status, "application/json", JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return reply(null, { error: { code: -32700, message: "Parse error" } }, 400);
    }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return reply(message?.id ?? null, { error: { code: -32600, message: "Invalid Request" } }, 400);
    if (message.id === undefined) return res.writeHead(202).end();
    reply(message.id, answer(message));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => server.close() };
}
