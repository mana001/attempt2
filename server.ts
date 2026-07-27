import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { WebSocketServer, WebSocket } from "ws";
import dotenv from "dotenv";
import worker, { RoomDurableObject } from "./src/worker.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;

// Local Durable Object instance for Node server bridge
const localRoomDO = new RoomDurableObject(null, {
  ROOM_DO: {} as any,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
});

/**
 * Converts a Node.js IncomingMessage into a standard Web API Request.
 */
function nodeReqToWebRequest(req: http.IncomingMessage, bodyText?: string): Request {
  const protocol = (req.headers["x-forwarded-proto"] as string) || "http";
  const host = req.headers.host || `localhost:${PORT}`;
  const fullUrl = `${protocol}://${host}${req.url}`;

  const headers = new Headers();
  for (const [key, val] of Object.entries(req.headers)) {
    if (val !== undefined) {
      if (Array.isArray(val)) {
        val.forEach((v) => headers.append(key, v));
      } else {
        headers.set(key, val);
      }
    }
  }

  const method = req.method || "GET";
  const hasBody = method !== "GET" && method !== "HEAD";

  return new Request(fullUrl, {
    method,
    headers,
    body: hasBody ? bodyText || "" : undefined,
  });
}

/**
 * Sends a standard Web API Response back through Node.js ServerResponse.
 */
async function sendWebResponseToNodeRes(webRes: Response, res: http.ServerResponse) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((val, key) => {
    res.setHeader(key, val);
  });

  const arrayBuffer = await webRes.arrayBuffer();
  res.end(Buffer.from(arrayBuffer));
}

async function startServer() {
  let vite: any = null;

  if (process.env.NODE_ENV !== "production") {
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = req.url || "/";

      // 1. API routes handled by Cloudflare Worker fetch handler
      if (urlPath.startsWith("/api/")) {
        let bodyText = "";
        if (req.method !== "GET" && req.method !== "HEAD") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          }
          bodyText = Buffer.concat(chunks).toString("utf-8");
        }

        const webReq = nodeReqToWebRequest(req, bodyText);
        const webRes = await worker.fetch(webReq, {
          ROOM_DO: {} as any,
          GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        });

        await sendWebResponseToNodeRes(webRes, res);
        return;
      }

      // 2. Vite Dev Middleware / Static Assets
      if (vite) {
        vite.middlewares(req, res, () => {
          res.statusCode = 404;
          res.end("Not Found");
        });
      } else {
        // Simple static file serving in production mode
        const fs = await import("node:fs");
        let filePath = path.join(__dirname, "dist", urlPath === "/" ? "index.html" : urlPath);
        if (!fs.existsSync(filePath)) {
          filePath = path.join(__dirname, "dist", "index.html");
        }
        const ext = path.extname(filePath);
        const contentTypeMap: Record<string, string> = {
          ".html": "text/html",
          ".js": "application/javascript",
          ".css": "text/css",
          ".json": "application/json",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".svg": "image/svg+xml",
        };
        const content = fs.readFileSync(filePath);
        res.writeHead(200, { "Content-Type": contentTypeMap[ext] || "text/plain" });
        res.end(content);
      }
    } catch (err: any) {
      console.error("HTTP Server Error:", err);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message || "Internal Server Error" }));
    }
  });

  // Attach WebSocket Server for real-time Cloudflare Worker Durable Object emulation in Node
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/ws") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on("connection", (ws: WebSocket) => {
    // Register standard WebSocket with the Durable Object instance
    localRoomDO.handleSession(ws as any);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Cloudflare Workers-compatible game server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
