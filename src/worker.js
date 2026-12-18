// KolabPDF — relay kolaborasi anotasi PDF tanpa login
// Cloudflare Workers + Durable Objects (SQLite, Free plan)
//
// Rute:
//   POST   /api/rooms/:id/pdf   (header X-Host-Key)  -> unggah PDF, buat room
//   GET    /api/rooms/:id/pdf                         -> unduh PDF
//   GET    /api/rooms/:id/info                        -> metadata room
//   GET    /api/rooms/:id/ws                          -> WebSocket kolaborasi
//   DELETE /api/rooms/:id      (header X-Host-Key)  -> hapus room
//
// Tidak ada akun, tidak ada database terpusat. Tiap room = 1 Durable Object
// dengan storage SQLite-nya sendiri, terhapus otomatis setelah TTL tanpa aktivitas.

import { DurableObject } from "cloudflare:workers";

const TTL_MS = 7 * 24 * 60 * 60 * 1000;       // 7 hari sejak aktivitas terakhir
const BUMP_EVERY_MS = 60 * 60 * 1000;          // perpanjang TTL maks. 1x/jam (hemat kuota)
const MAX_PDF_BYTES = 10 * 1024 * 1024;        // 10 MB
const CHUNK_BYTES = 1900 * 1024;               // < 2 MB batas BLOB per baris
const MAX_ANNOT_JSON = 48 * 1024;              // 48 KB per anotasi
const MAX_ANNOTS = 20000;                      // per room
const MAX_PEERS = 60;                          // koneksi per room
const ROOM_RE = /^[a-z0-9]{8,16}$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Host-Key,X-File-Name",
  "Access-Control-Max-Age": "86400",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      // File statis (public/index.html) dilayani oleh Workers Assets.
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)(\/[a-z]+)?$/);
    if (!m) return json({ error: "Rute tidak dikenal" }, 404);
    const roomId = m[1].toLowerCase();
    if (!ROOM_RE.test(roomId)) return json({ error: "Kode room tidak valid" }, 400);

    const stub = env.ROOM.get(env.ROOM.idFromName(roomId));
    return stub.fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.lastBump = 0;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS chunks (i INTEGER PRIMARY KEY, data BLOB)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS annots (id TEXT PRIMARY KEY, by TEXT, data TEXT, ts INTEGER)`);
    });
  }

  // ---------- util ----------
  meta(k) {
    const r = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray();
    return r.length ? r[0].v : null;
  }
  setMeta(k, v) {
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, k, String(v));
  }
  exists() {
    return this.meta("hostHash") !== null;
  }
  async bump(force = false) {
    const now = Date.now();
    if (!force && now - this.lastBump < BUMP_EVERY_MS) return;
    this.lastBump = now;
    await this.ctx.storage.setAlarm(now + TTL_MS);
  }
  async isHost(key) {
    if (!key) return false;
    return (await sha256(key)) === this.meta("hostHash");
  }
  peers(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except)
      .map((ws) => ws.deserializeAttachment()).filter(Boolean)
      .map(({ uid, name, color, host }) => ({ uid, name, color, host }));
  }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(s); } catch (_) {}
    }
  }

  // ---------- HTTP ----------
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split("/")[4] || "";
    const method = request.method;

    if (action === "pdf" && method === "POST") return this.uploadPdf(request);
    if (action === "pdf" && method === "GET") return this.downloadPdf();
    if (action === "info" && method === "GET") {
      if (!this.exists()) return json({ error: "Room tidak ditemukan atau sudah kedaluwarsa" }, 404);
      const alarm = await this.ctx.storage.getAlarm();
      return json({
        name: this.meta("fileName"),
        size: Number(this.meta("size")),
        created: Number(this.meta("created")),
        expires: alarm,
        peers: this.peers().length,
      });
    }
    if (action === "ws") return this.connect(request);
    if (action === "" && method === "DELETE") {
      if (!this.exists()) return json({ ok: true });
      if (!(await this.isHost(request.headers.get("X-Host-Key")))) return json({ error: "Hanya pembuat room" }, 403);
      await this.destroy("Room dihapus oleh pembuatnya");
      return json({ ok: true });
    }
    return json({ error: "Tidak didukung" }, 405);
  }

  async uploadPdf(request) {
    if (this.exists()) return json({ error: "Kode room sudah dipakai" }, 409);
    const hostKey = request.headers.get("X-Host-Key") || "";
    if (hostKey.length < 16) return json({ error: "Host key tidak valid" }, 400);
    const len = Number(request.headers.get("Content-Length") || 0);
    if (len > MAX_PDF_BYTES) return json({ error: "PDF maksimal 10 MB" }, 413);

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > MAX_PDF_BYTES) return json({ error: "PDF maksimal 10 MB" }, 413);
    // tanda tangan file PDF: "%PDF"
    if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) {
      return json({ error: "Berkas bukan PDF" }, 415);
    }

    let fileName = "dokumen.pdf";
    try { fileName = decodeURIComponent(request.headers.get("X-File-Name") || fileName).slice(0, 120); } catch (_) {}

    this.ctx.storage.transactionSync(() => {
      for (let i = 0, n = 0; i < bytes.byteLength; i += CHUNK_BYTES, n++) {
        this.sql.exec(`INSERT INTO chunks (i, data) VALUES (?, ?)`, n, bytes.slice(i, i + CHUNK_BYTES).buffer);
      }
      this.setMeta("fileName", fileName);
      this.setMeta("size", bytes.byteLength);
      this.setMeta("created", Date.now());
    });
    this.setMeta("hostHash", await sha256(hostKey));
    await this.bump(true);
    return json({ ok: true });
  }

  downloadPdf() {
    if (!this.exists()) return json({ error: "Room tidak ditemukan atau sudah kedaluwarsa" }, 404);
    const rows = this.sql.exec(`SELECT data FROM chunks ORDER BY i`).toArray();
    const total = rows.reduce((s, r) => s + r.data.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const r of rows) { out.set(new Uint8Array(r.data), off); off += r.data.byteLength; }
    return new Response(out, {
      headers: {
        "Content-Type": "application/pdf",
        "Cache-Control": "private, max-age=3600",
        ...CORS,
      },
    });
  }

  async connect(request) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Butuh WebSocket" }, 426);
    if (!this.exists()) return json({ error: "Room tidak ditemukan atau sudah kedaluwarsa" }, 404);
    if (this.ctx.getWebSockets().length >= MAX_PEERS) return json({ error: "Room penuh" }, 429);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: room yang sepi tidak menghabiskan kuota durasi.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(null); // belum "hello"
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- WebSocket ----------
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_ANNOT_JSON + 1024) return;
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    const me = ws.deserializeAttachment();

    if (msg.t === "hello") {
      const uid = String(msg.uid || "").slice(0, 32);
      if (!uid) return ws.close(1008, "uid kosong");
      const att = {
        uid,
        name: String(msg.name || "Tamu").trim().slice(0, 24) || "Tamu",
        color: /^#[0-9a-f]{6}$/i.test(msg.color) ? msg.color : "#2563eb",
        host: await this.isHost(msg.hostKey),
      };
      ws.serializeAttachment(att);
      // kirim semua anotasi bertahap (batch 400) agar pesan tidak terlalu besar
      const rows = this.sql.exec(`SELECT data FROM annots ORDER BY ts`).toArray();
      const total = rows.length;
      if (total === 0) ws.send(JSON.stringify({ t: "init", annots: [], done: true, you: att }));
      for (let i = 0; i < total; i += 400) {
        ws.send(JSON.stringify({
          t: "init",
          first: i === 0,
          done: i + 400 >= total,
          you: att,
          annots: rows.slice(i, i + 400).map((r) => JSON.parse(r.data)),
        }));
      }
      this.broadcast({ t: "peers", peers: this.peers() });
      await this.bump();
      return;
    }
    if (!me) return; // wajib hello dulu

    if (msg.t === "add" && msg.a && typeof msg.a === "object") {
      const a = msg.a;
      if (typeof a.id !== "string" || a.id.length > 40) return;
      const existing = this.sql.exec(`SELECT by FROM annots WHERE id = ?`, a.id).toArray();
      if (existing.length && existing[0].by !== me.uid && !me.host) return; // tidak boleh menimpa milik orang
      if (!existing.length) {
        const count = this.sql.exec(`SELECT COUNT(*) AS n FROM annots`).one().n;
        if (count >= MAX_ANNOTS) return ws.send(JSON.stringify({ t: "error", msg: "Batas anotasi room tercapai" }));
      }
      a.by = existing.length ? existing[0].by : me.uid;
      a.n = existing.length ? a.n : me.name;
      a.ts = Date.now();
      const data = JSON.stringify(a);
      if (data.length > MAX_ANNOT_JSON) return ws.send(JSON.stringify({ t: "error", msg: "Anotasi terlalu besar" }));
      this.sql.exec(`INSERT OR REPLACE INTO annots (id, by, data, ts) VALUES (?, ?, ?, ?)`, a.id, a.by, data, a.ts);
      this.broadcast({ t: "add", a });   // termasuk pengirim (konfirmasi)
      await this.bump();
      return;
    }

    if (msg.t === "del" && Array.isArray(msg.ids)) {
      const done = [];
      for (const id of msg.ids.slice(0, 500)) {
        const r = this.sql.exec(`SELECT by FROM annots WHERE id = ?`, String(id)).toArray();
        if (!r.length) { done.push(String(id)); continue; }
        if (r[0].by !== me.uid && !me.host) continue;
        this.sql.exec(`DELETE FROM annots WHERE id = ?`, String(id));
        done.push(String(id));
      }
      if (done.length) this.broadcast({ t: "del", ids: done });
      await this.bump();
      return;
    }

    if (msg.t === "clear" && me.host) {
      this.sql.exec(`DELETE FROM annots`);
      this.broadcast({ t: "clear" });
      await this.bump();
      return;
    }

    if (msg.t === "ping") ws.send('{"t":"pong"}');
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (_) {}
    this.broadcast({ t: "peers", peers: this.peers(ws) }, ws);
  }
  async webSocketError(ws) {
    this.broadcast({ t: "peers", peers: this.peers(ws) }, ws);
  }

  // ---------- TTL ----------
  async alarm() {
    await this.destroy("Room kedaluwarsa (7 hari tanpa aktivitas)");
  }

  async destroy(reason) {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify({ t: "gone", msg: reason })); ws.close(4000, "gone"); } catch (_) {}
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // tabel dibuat ulang bila objek dipakai lagi
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS chunks (i INTEGER PRIMARY KEY, data BLOB)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS annots (id TEXT PRIMARY KEY, by TEXT, data TEXT, ts INTEGER)`);
  }
}
