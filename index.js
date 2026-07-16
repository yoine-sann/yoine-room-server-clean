import { DurableObject } from "cloudflare:workers";

const GAME_IDS = new Set([
  "kieta-namahouso",
  "anten-no-atode",
  "hoshi-ga-kieru-mae-ni",
]);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 6;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function randomCode(length = ROOM_CODE_LENGTH) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => CODE_ALPHABET[value % CODE_ALPHABET.length]).join("");
}

function randomToken(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function tokenHash(token) {
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function normalizeRole(value) {
  return value === "A" || value === "B" ? value : null;
}

function roomStub(env, gameId, roomCode) {
  const id = env.GAME_ROOMS.idFromName(`${gameId}:${roomCode}`);
  return env.GAME_ROOMS.get(id);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "yoine-room-server", version: 1 });
    }

    if (request.method === "POST" && url.pathname === "/api/rooms") {
      const body = await readJson(request);
      const gameId = body?.gameId;
      const role = normalizeRole(body?.role);
      if (!GAME_IDS.has(gameId)) return json({ error: "未対応の作品です。" }, 400);
      if (!role) return json({ error: "プレイヤーAまたはBを選んでください。" }, 400);

      for (let attempt = 0; attempt < 12; attempt += 1) {
        const roomCode = randomCode();
        const stub = roomStub(env, gameId, roomCode);
        const response = await stub.fetch("https://room.internal/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gameId, roomCode, role }),
        });
        if (response.status === 201) {
          const result = await response.json();
          return json(result, 201);
        }
        if (response.status !== 409) {
          return json({ error: "部屋の作成に失敗しました。" }, 500);
        }
      }
      return json({ error: "部屋コードを発行できませんでした。もう一度お試しください。" }, 503);
    }

    const match = url.pathname.match(/^\/api\/rooms\/([A-Z2-9]{6})\/(join|state|action)$/);
    if (!match) return json({ error: "Not found" }, 404);

    const roomCode = match[1];
    const operation = match[2];
    const parsedBody = request.method === "GET" ? null : await readJson(request);
    const gameId = request.method === "GET" ? url.searchParams.get("gameId") : parsedBody?.gameId;
    if (!GAME_IDS.has(gameId)) return json({ error: "未対応の作品です。" }, 400);

    const stub = roomStub(env, gameId, roomCode);
    const headers = new Headers(request.headers);
    headers.set("X-Room-Code", roomCode);
    headers.set("X-Game-Id", gameId);

    let body;
    if (request.method !== "GET") {
      body = JSON.stringify(parsedBody || {});
      headers.set("Content-Type", "application/json");
    }

    const internalResponse = await stub.fetch(`https://room.internal/${operation}`, {
      method: request.method,
      headers,
      body,
    });

    return new Response(internalResponse.body, {
      status: internalResponse.status,
      headers: {
        ...corsHeaders(),
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  },
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.room = null;
    this.ctx.blockConcurrencyWhile(async () => {
      this.room = (await this.ctx.storage.get("room")) || null;
    });
  }

  async save() {
    await this.ctx.storage.put("room", this.room);
  }

  async identify(request) {
    const authorization = request.headers.get("Authorization") || "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!token || !this.room) return null;
    const hash = await tokenHash(token);
    for (const role of ["A", "B"]) {
      if (this.room.players[role]?.tokenHash === hash) return role;
    }
    return null;
  }

  publicState(role) {
    const players = {};
    for (const key of ["A", "B"]) {
      const player = this.room.players[key];
      players[key] = {
        joined: Boolean(player),
        ready: Boolean(player?.ready),
        answerSubmitted: Boolean(player?.answerSubmitted),
      };
    }
    return {
      roomCode: this.room.roomCode,
      gameId: this.room.gameId,
      role,
      hostRole: this.room.hostRole,
      createdAt: this.room.createdAt,
      expiresAt: this.room.expiresAt,
      startedAt: this.room.startedAt,
      serverTime: Date.now(),
      players,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/init") {
      if (this.room) return json({ error: "この部屋コードは使用済みです。" }, 409);
      const body = await readJson(request);
      const role = normalizeRole(body?.role);
      if (!role || !GAME_IDS.has(body?.gameId) || !body?.roomCode) {
        return json({ error: "部屋の初期化情報が不正です。" }, 400);
      }

      const token = randomToken();
      const now = Date.now();
      const ttlHours = Math.max(1, Math.min(24, Number(this.env.ROOM_TTL_HOURS || 8)));
      this.room = {
        roomCode: body.roomCode,
        gameId: body.gameId,
        hostRole: role,
        createdAt: now,
        expiresAt: now + ttlHours * 60 * 60 * 1000,
        startedAt: null,
        players: { A: null, B: null },
      };
      this.room.players[role] = {
        tokenHash: await tokenHash(token),
        ready: false,
        answerSubmitted: false,
      };
      await this.save();
      await this.ctx.storage.setAlarm(this.room.expiresAt);
      return json({ roomCode: this.room.roomCode, role, token, expiresAt: this.room.expiresAt }, 201);
    }

    if (!this.room) return json({ error: "部屋が見つかりません。期限切れの可能性があります。" }, 404);
    if (request.headers.get("X-Game-Id") !== this.room.gameId || request.headers.get("X-Room-Code") !== this.room.roomCode) {
      return json({ error: "作品または部屋コードが一致しません。" }, 404);
    }

    if (request.method === "POST" && url.pathname === "/join") {
      const body = await readJson(request);
      let role = normalizeRole(body?.role);
      if (role && this.room.players[role]) return json({ error: `プレイヤー${role}は参加済みです。` }, 409);
      if (!role) role = this.room.players.A ? (this.room.players.B ? null : "B") : "A";
      if (!role) return json({ error: "この部屋は2人そろっています。" }, 409);

      const token = randomToken();
      this.room.players[role] = {
        tokenHash: await tokenHash(token),
        ready: false,
        answerSubmitted: false,
      };
      await this.save();
      return json({ roomCode: this.room.roomCode, role, token, expiresAt: this.room.expiresAt }, 200);
    }

    const role = await this.identify(request);
    if (!role) return json({ error: "参加情報を確認できません。もう一度部屋へ入り直してください。" }, 401);

    if (request.method === "GET" && url.pathname === "/state") {
      return json(this.publicState(role));
    }

    if (request.method === "POST" && url.pathname === "/action") {
      const body = await readJson(request);
      const player = this.room.players[role];

      switch (body?.type) {
        case "ready":
          player.ready = Boolean(body.ready);
          break;
        case "start":
          if (!this.room.players.A || !this.room.players.B) {
            return json({ error: "2人そろうまで開始できません。" }, 409);
          }
          if (!this.room.players.A.ready || !this.room.players.B.ready) {
            return json({ error: "2人とも準備完了にしてください。" }, 409);
          }
          if (!this.room.startedAt) this.room.startedAt = Date.now() + 3000;
          break;
        case "submit-answer":
          player.answerSubmitted = true;
          break;
        case "reset":
          if (role !== this.room.hostRole) return json({ error: "部屋を作成した人だけがリセットできます。" }, 403);
          this.room.startedAt = null;
          for (const key of ["A", "B"]) {
            if (this.room.players[key]) {
              this.room.players[key].ready = false;
              this.room.players[key].answerSubmitted = false;
            }
          }
          break;
        default:
          return json({ error: "未対応の操作です。" }, 400);
      }

      await this.save();
      return json(this.publicState(role));
    }

    return json({ error: "Not found" }, 404);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    this.room = null;
  }
}
