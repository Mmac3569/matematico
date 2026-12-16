import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 32;
const MAX_NICK_LENGTH = 20;
const MAX_MESSAGE_LENGTH = 2000;
const NUMBER_COUNT = 25; // one number for each cell of the 5x5 grid
const SPEEDS = [1, 3, 5, 7]; // seconds per number
const MODES = ["classic", "game_for_zero"];
const GAME_TIMEOUT_MS = 4 * 60 * 1000; // a game is at most ~3 minutes long
const IDLE_MS = 10 * 60 * 1000; // empty rooms are deleted after this

/**
 * One Durable Object = one room. The room code is the object's name.
 *
 * phase: "lobby" -> "playing" -> "finished" -> (rematch) -> "lobby"
 *
 * Everything that must survive hibernation lives in this.room, which is
 * mirrored to storage after every change.
 */
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get("room")) ?? null;
    });
    // Answered by the runtime without waking the object up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- HTTP entry points (called from src/index.js) ----------

  async fetch(request) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/init":
        return this.handleInit();
      case "/info":
        return this.handleInfo();
      case "/ws":
        return this.handleWebSocket(request);
      default:
        return new Response("Not found", { status: 404 });
    }
  }

  async handleInit() {
    if (this.room) return new Response("exists", { status: 409 });
    this.room = {
      phase: "lobby",
      hostId: null,
      settings: { speed: 5, mode: "classic" },
      players: [], // { id, nick, score, left }
      startedAt: null,
    };
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    return new Response("created", { status: 201 });
  }

  handleInfo() {
    if (!this.room) return json({ error: "room_not_found" }, 404);
    return json({
      phase: this.room.phase,
      players: this.activePlayers().length,
      maxPlayers: MAX_PLAYERS,
    });
  }

  async handleWebSocket(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);

    const nick = new URL(request.url).searchParams.get("nick");
    const problem = this.joinProblem();
    if (problem) {
      server.send(JSON.stringify({ type: "error", code: problem }));
      server.close(4000, problem);
    } else {
      await this.addPlayer(server, nick);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  joinProblem() {
    if (!this.room) return "room_not_found";
    if (this.room.phase !== "lobby") return "already_started";
    if (this.activePlayers().length >= MAX_PLAYERS) return "room_full";
    return null;
  }

  async addPlayer(ws, rawNick) {
    const id = crypto.randomUUID().slice(0, 8);
    const nick = this.uniqueNick(sanitizeNick(rawNick));
    ws.serializeAttachment({ id });
    this.room.players.push({ id, nick, score: null, left: false });
    if (!this.room.hostId) this.room.hostId = id;
    await this.save();
    this.broadcastState();
  }

  // ---------- WebSocket handlers (hibernation API) ----------

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) return;
    if (!this.room) return;
    const attachment = ws.deserializeAttachment();
    const player = attachment && this.room.players.find((p) => p.id === attachment.id);
    if (!player || player.left) return;

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const isHost = player.id === this.room.hostId;

    switch (msg?.type) {
      case "settings":
        if (isHost && this.room.phase === "lobby") await this.updateSettings(msg);
        break;
      case "start":
        if (isHost && this.room.phase === "lobby") await this.startGame();
        break;
      case "result":
        if (this.room.phase === "playing") await this.submitResult(player, msg.score);
        break;
      case "rematch":
        if (isHost && this.room.phase === "finished") await this.rematch();
        break;
    }
  }

  async webSocketClose(ws, code) {
    try {
      // 1005/1006 etc. are reserved and can't be sent back.
      ws.close(code >= 1000 && code <= 1011 && code !== 1005 ? code : 1000);
    } catch {}
    await this.removePlayer(ws);
  }

  async webSocketError(ws) {
    await this.removePlayer(ws);
  }

  // ---------- game logic ----------

  async updateSettings(msg) {
    const { speed, mode } = this.room.settings;
    const newSpeed = SPEEDS.includes(msg.speed) ? msg.speed : speed;
    const newMode = MODES.includes(msg.mode) ? msg.mode : mode;
    this.room.settings = { speed: newSpeed, mode: newMode };
    await this.save();
    this.broadcastState();
  }

  async startGame() {
    const numbers = generateNumbers();
    this.room.phase = "playing";
    this.room.startedAt = Date.now();
    for (const p of this.room.players) p.score = null;
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + GAME_TIMEOUT_MS);
    this.broadcastState();
    // The numbers are the same for everybody and are only sent once, here.
    this.broadcast({
      type: "start",
      speed: this.room.settings.speed,
      mode: this.room.settings.mode,
      numbers,
    });
  }

  async submitResult(player, score) {
    if (player.score !== null) return;
    if (!Number.isInteger(score) || score < 0 || score > 500) return;
    player.score = score;
    if (this.everyoneDone()) {
      await this.finishGame();
    } else {
      await this.save();
      this.broadcastState();
    }
  }

  everyoneDone() {
    return this.room.players.every((p) => p.left || p.score !== null);
  }

  async finishGame() {
    this.room.phase = "finished";
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    this.broadcastState();
  }

  async rematch() {
    this.room.players = this.room.players.filter((p) => !p.left);
    for (const p of this.room.players) p.score = null;
    this.room.phase = "lobby";
    this.room.startedAt = null;
    await this.save();
    this.broadcastState();
  }

  async removePlayer(ws) {
    if (!this.room) return;
    const attachment = ws.deserializeAttachment();
    const player = attachment && this.room.players.find((p) => p.id === attachment.id);
    if (!player || player.left) return;

    if (this.room.phase === "lobby") {
      this.room.players = this.room.players.filter((p) => p.id !== player.id);
    } else {
      player.left = true; // keep them so a finished game still lists their score
    }

    if (this.room.hostId === player.id) {
      this.room.hostId = this.activePlayers()[0]?.id ?? null;
    }

    if (this.room.phase === "playing" && this.everyoneDone()) {
      await this.finishGame();
    } else {
      await this.save();
      this.broadcastState();
    }
  }

  // Cleans up: ends games that hang, deletes rooms nobody is in.
  async alarm() {
    if (!this.room) return;
    const { phase, startedAt } = this.room;
    if (phase === "playing" && Date.now() >= startedAt + GAME_TIMEOUT_MS - 1000) {
      await this.finishGame();
      return;
    }
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
      this.room = null;
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  // ---------- helpers ----------

  activePlayers() {
    return this.room.players.filter((p) => !p.left);
  }

  uniqueNick(base) {
    const taken = new Set(this.room.players.map((p) => p.nick.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; ; i++) {
      const candidate = `${base} (${i})`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  save() {
    return this.ctx.storage.put("room", this.room);
  }

  broadcast(message) {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {}
    }
  }

  broadcastState() {
    const { phase, hostId, settings, players } = this.room;
    const finished = phase === "finished";
    const visible = players
      .filter((p) => finished || !p.left)
      .map((p) => ({
        id: p.id,
        nick: p.nick,
        done: p.score !== null,
        left: p.left,
        // Scores stay secret until everybody is done.
        score: finished ? p.score : null,
      }));
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();
      try {
        ws.send(
          JSON.stringify({
            type: "state",
            you: attachment?.id ?? null,
            phase,
            hostId,
            settings,
            players: visible,
          })
        );
      } catch {}
    }
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function sanitizeNick(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NICK_LENGTH)
    .trim();
  return cleaned || "Hráč";
}

function randomInt(min, max) {
  // uniform integer in [min, max]
  const range = max - min + 1;
  const limit = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return min + (buf[0] % range);
}

// Same rule as the single-player game: numbers 1-13, each at most 4 times.
function generateNumbers() {
  const counts = {};
  const numbers = [];
  while (numbers.length < NUMBER_COUNT) {
    const n = randomInt(1, 13);
    if ((counts[n] ?? 0) < 4) {
      counts[n] = (counts[n] ?? 0) + 1;
      numbers.push(n);
    }
  }
  return numbers;
}
