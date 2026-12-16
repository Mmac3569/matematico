import { GameRoom } from "./game-room.js";

export { GameRoom };

// No 0/O or 1/I/L, so codes are easy to read out loud and type.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  let code = "";
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function roomStub(env, code) {
  return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
}

async function createRoom(env) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    const res = await roomStub(env, code).fetch("https://room/init", { method: "POST" });
    if (res.status === 201) return json({ code }, 201);
    // 409 = this code is already taken, try another one.
  }
  return json({ error: "could_not_create_room" }, 503);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/rooms") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      return createRoom(env);
    }

    const match = url.pathname.match(/^\/api\/rooms\/([^/]+?)(?:\/(ws))?$/);
    if (match) {
      const code = match[1].toUpperCase();
      if (!CODE_RE.test(code)) return json({ error: "invalid_code" }, 400);
      const stub = roomStub(env, code);

      if (match[2] === "ws") {
        // Only accept WebSocket connections coming from our own pages.
        const origin = request.headers.get("Origin");
        if (origin && new URL(origin).host !== url.host) {
          return new Response("Forbidden", { status: 403 });
        }
        const target = new URL(request.url);
        target.pathname = "/ws";
        return stub.fetch(new Request(target, request));
      }

      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
      return stub.fetch("https://room/info");
    }

    return json({ error: "not_found" }, 404);
  },
};
