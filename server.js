const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const session = require("express-session");
const SQLiteStoreFactory = require("connect-sqlite3");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const path = require("path");
const fs = require("fs");
const multer = require("multer");

const app = express();
app.set("trust proxy", 1);

const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

const db = new Database(path.join(__dirname, "hicome.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    recovery_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(owner_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(room_code) REFERENCES rooms(code),
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_code, id);
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(room_code) REFERENCES rooms(code),
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

const SQLiteStore = SQLiteStoreFactory(session);
const sessionSecret = process.env.SESSION_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "hicome-development-only-secret-change-me");

if (!sessionSecret) {
  throw new Error("در محیط production باید SESSION_SECRET را در Environment تنظیم کنی.");
}

const sessionMiddleware = session({
  store: new SQLiteStore({ db: "sessions.sqlite", dir: __dirname }),
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});

app.use(express.json({ limit: "20kb" }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, "public")));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { success: false, message: "تعداد تلاش‌ها زیاد است. کمی بعد دوباره امتحان کن." }
});

const rooms = new Map();
for (const savedRoom of db.prepare("SELECT code, name, owner_id FROM rooms").all()) {
  rooms.set(savedRoom.code, {
    name: savedRoom.name,
    ownerId: savedRoom.owner_id,
    members: new Map()
  });
}

const uploadsDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadsDir, { recursive: true });
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, _file, cb) => cb(null, crypto.randomBytes(16).toString("hex"))
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }
});

function validUsername(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_]{3,20}$/.test(value);
}
function validPassword(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 72;
}
function makeRoomCode() {
  let code;
  do {
    code = "HC-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}
function makeRecoveryCode() {
  return crypto.randomBytes(8).toString("hex").toUpperCase();
}
function hashRecoveryCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}
function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شو." });
  }
  next();
}

/*
 * TURN credentials are read from Render Environment, never from browser code.
 * TURN_URLS accepts one or more comma-separated URLs.
 */
app.get("/api/rtc-config", requireAuth, (req, res) => {
  const urls = (process.env.TURN_URLS || "")
    .split(",")
    .map(url => url.trim())
    .filter(Boolean);

  const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];

  if (urls.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }

  res.set("Cache-Control", "no-store");
  res.json({ success: true, iceServers });
});

app.get("/api/me", (req, res) => {
  if (!req.session.userId) return res.json({ success: true, user: null });
  const user = db.prepare("SELECT id, username FROM users WHERE id = ?").get(req.session.userId);
  if (!user) {
    req.session.destroy(() => {});
    return res.json({ success: true, user: null });
  }
  res.json({ success: true, user });
});

app.post("/api/register", authLimiter, async (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
  const password = req.body.password;

  if (!validUsername(username)) {
    return res.status(400).json({
      success: false,
      message: "نام کاربری باید ۳ تا ۲۰ کاراکتر و فقط شامل حروف انگلیسی، عدد یا _ باشد."
    });
  }
  if (!validPassword(password)) {
    return res.status(400).json({ success: false, message: "رمز عبور باید حداقل ۸ کاراکتر داشته باشد." });
  }

  const exists = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (exists) return res.status(409).json({ success: false, message: "این نام کاربری قبلاً ثبت شده است." });

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const recoveryCode = makeRecoveryCode();
    const recoveryHash = hashRecoveryCode(recoveryCode);
    const result = db.prepare(
      "INSERT INTO users (username, password_hash, recovery_hash) VALUES (?, ?, ?)"
    ).run(username, passwordHash, recoveryHash);

    req.session.userId = Number(result.lastInsertRowid);
    req.session.save(err => {
      if (err) return res.status(500).json({ success: false, message: "ذخیره نشست انجام نشد." });
      res.json({
        success: true,
        user: { id: Number(result.lastInsertRowid), username },
        recoveryCode
      });
    });
  } catch (error) {
    console.error("Register error:", error);
    res.status(500).json({ success: false, message: "خطای داخلی سرور." });
  }
});

app.post("/api/login", authLimiter, async (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
  const password = req.body.password;
  const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);

  if (!user || typeof password !== "string" || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ success: false, message: "نام کاربری یا رمز عبور اشتباه است." });
  }

  req.session.regenerate(err => {
    if (err) return res.status(500).json({ success: false, message: "ورود انجام نشد." });
    req.session.userId = user.id;
    req.session.save(saveErr => {
      if (saveErr) return res.status(500).json({ success: false, message: "ذخیره نشست انجام نشد." });
      res.json({ success: true, user: { id: user.id, username: user.username } });
    });
  });
});

app.post("/api/recover", authLimiter, async (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
  const recoveryCode = typeof req.body.recoveryCode === "string"
    ? req.body.recoveryCode.trim().toUpperCase() : "";
  const newPassword = req.body.newPassword;

  if (!validPassword(newPassword)) {
    return res.status(400).json({ success: false, message: "رمز جدید باید حداقل ۸ کاراکتر باشد." });
  }

  const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  const suppliedHash = hashRecoveryCode(recoveryCode);
  if (!user || !crypto.timingSafeEqual(
    Buffer.from(user.recovery_hash, "hex"), Buffer.from(suppliedHash, "hex")
  )) {
    return res.status(400).json({ success: false, message: "نام کاربری یا کد بازیابی اشتباه است." });
  }

  try {
    const newRecoveryCode = makeRecoveryCode();
    const passwordHash = await bcrypt.hash(newPassword, 12);
    db.prepare("UPDATE users SET password_hash = ?, recovery_hash = ? WHERE id = ?")
      .run(passwordHash, hashRecoveryCode(newRecoveryCode), user.id);

    req.session.regenerate(err => {
      if (err) return res.status(500).json({ success: false, message: "بازیابی انجام نشد." });
      req.session.userId = user.id;
      req.session.save(saveErr => {
        if (saveErr) return res.status(500).json({ success: false, message: "ذخیره نشست انجام نشد." });
        res.json({
          success: true,
          message: "رمز عبور تغییر کرد.",
          user: { id: user.id, username: user.username },
          recoveryCode: newRecoveryCode
        });
      });
    });
  } catch (error) {
    console.error("Recovery error:", error);
    res.status(500).json({ success: false, message: "خطای داخلی سرور." });
  }
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ success: false, message: "خروج انجام نشد." });
    res.clearCookie("connect.sid");
    res.json({ success: true });
  });
});

app.post("/api/rooms/:code/files", requireAuth, (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  const exists = db.prepare("SELECT code FROM rooms WHERE code = ?").get(code);
  if (!exists) return res.status(404).json({ success: false, message: "روم پیدا نشد." });

  upload.single("file")(req, res, err => {
    if (err) {
      const message = err.code === "LIMIT_FILE_SIZE"
        ? "حجم فایل نباید بیشتر از ۱۰ مگابایت باشد." : "آپلود فایل انجام نشد.";
      return res.status(400).json({ success: false, message });
    }
    if (!req.file) return res.status(400).json({ success: false, message: "فایلی انتخاب نشده." });

    const user = db.prepare("SELECT username FROM users WHERE id = ?").get(req.session.userId);
    const safeName = path.basename(req.file.originalname).slice(0, 180);
    const result = db.prepare(`
      INSERT INTO files (room_code, user_id, username, original_name, stored_name, mime_type, size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(code, req.session.userId, user.username, safeName, req.file.filename,
      req.file.mimetype || "application/octet-stream", req.file.size, Date.now());

    const fileInfo = {
      id: Number(result.lastInsertRowid), username: user.username, name: safeName,
      size: req.file.size, time: Date.now(), url: `/api/files/${Number(result.lastInsertRowid)}`
    };
    io.to(code).emit("new-file", fileInfo);
    res.json({ success: true, file: fileInfo });
  });
});

app.get("/api/files/:id", requireAuth, (req, res) => {
  const file = db.prepare("SELECT * FROM files WHERE id = ?").get(Number(req.params.id));
  if (!file) return res.status(404).send("فایل پیدا نشد.");
  const storedPath = path.join(uploadsDir, file.stored_name);
  if (!fs.existsSync(storedPath)) return res.status(404).send("فایل روی سرور موجود نیست.");
  res.download(storedPath, file.original_name);
});

app.get("/api/rooms/:code/files", requireAuth, (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  const room = db.prepare("SELECT code FROM rooms WHERE code = ?").get(code);
  if (!room) return res.status(404).json({ success: false, message: "روم پیدا نشد." });

  const files = db.prepare(`
    SELECT id, username, original_name AS name, size, created_at AS time
    FROM files WHERE room_code = ? ORDER BY id DESC LIMIT 100
  `).all(code).map(file => ({ ...file, url: `/api/files/${file.id}` }));
  res.json({ success: true, files });
});

io.engine.use(sessionMiddleware);

function roomInfo(room) {
  return { name: room.name, members: Array.from(room.members.values()) };
}
function getVoiceMembers(room) {
  return Array.from(room.members.entries())
    .filter(([id]) => io.sockets.sockets.get(id)?.data.inVoice)
    .map(([id, member]) => ({
      id, username: member.username,
      muted: Boolean(io.sockets.sockets.get(id)?.data.muted)
    }));
}
function leaveRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.leave(code);
  socket.data.roomCode = null;
  if (!room) return;

  if (socket.data.inVoice) {
    socket.to(code).emit("voice-peer-left", { id: socket.id });
    socket.data.inVoice = false;
    socket.data.muted = false;
    socket.data.speaking = false;
  }
  room.members.delete(socket.id);
  io.to(code).emit("room-updated", roomInfo(room));
  io.to(code).emit("voice-members", getVoiceMembers(room));
}

io.on("connection", socket => {
  const userId = socket.request.session?.userId;
  const user = userId ? db.prepare("SELECT id, username FROM users WHERE id = ?").get(userId) : null;
  if (!user) {
    socket.disconnect(true);
    return;
  }
  socket.data.user = user;

  socket.on("create-room", (data, callback) => {
    if (typeof callback !== "function") return;
    const roomName = typeof data?.roomName === "string" ? data.roomName.trim().slice(0, 30) : "";
    if (roomName.length < 2) return callback({ success: false, message: "اسم روم باید حداقل دو حرف باشد." });

    const code = makeRoomCode();
    db.prepare("INSERT INTO rooms (code, name, owner_id) VALUES (?, ?, ?)").run(code, roomName, user.id);
    rooms.set(code, { name: roomName, ownerId: user.id, members: new Map() });
    callback({ success: true, code });
  });

  socket.on("check-room", (data, callback) => {
    if (typeof callback !== "function") return;
    const code = String(data?.code || "").trim().toUpperCase();
    let room = rooms.get(code);
    if (!room) {
      const saved = db.prepare("SELECT code, name, owner_id FROM rooms WHERE code = ?").get(code);
      if (saved) {
        room = { name: saved.name, ownerId: saved.owner_id, members: new Map() };
        rooms.set(code, room);
      }
    }
    if (!room) return callback({ success: false, message: "روم پیدا نشد." });
    callback({ success: true, code, name: room.name });
  });

  socket.on("join-room", (data, callback) => {
    if (typeof callback !== "function") return;
    const code = String(data?.code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return callback({ success: false, message: "این روم وجود ندارد." });
    if (room.members.size >= 20 && !room.members.has(socket.id)) {
      return callback({ success: false, message: "ظرفیت روم تکمیل است." });
    }

    leaveRoom(socket);
    socket.join(code);
    socket.data.roomCode = code;
    room.members.set(socket.id, { id: socket.id, username: user.username });

    const history = db.prepare(
      "SELECT username, message, created_at AS time FROM messages WHERE room_code = ? ORDER BY id DESC LIMIT 100"
    ).all(code).reverse();
    callback({ success: true, code, room: roomInfo(room), history });
    io.to(code).emit("room-updated", roomInfo(room));
  });

  socket.on("voice-join", callback => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.members.has(socket.id)) {
      if (typeof callback === "function") callback({ success: false, message: "ابتدا وارد روم شو." });
      return;
    }
    const peers = Array.from(room.members.keys())
      .filter(id => id !== socket.id && io.sockets.sockets.get(id)?.data.inVoice);
    socket.data.inVoice = true;
    if (typeof callback === "function") callback({ success: true, peers });
    socket.to(code).emit("voice-peer-joined", { id: socket.id, username: user.username });
    io.to(code).emit("voice-members", getVoiceMembers(room));
  });

  socket.on("voice-signal", data => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    const targetId = data?.to;
    if (!room || !room.members.has(socket.id) || !room.members.has(targetId) ||
        !socket.data.inVoice || !io.sockets.sockets.get(targetId)?.data.inVoice) return;
    if (!data.signal || typeof data.signal !== "object") return;
    io.to(targetId).emit("voice-signal", { from: socket.id, signal: data.signal });
  });

  socket.on("voice-speaking", data => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.members.has(socket.id) || !socket.data.inVoice || socket.data.muted) return;
    socket.data.speaking = Boolean(data?.speaking);
    io.to(code).emit("voice-speaking", { id: socket.id, speaking: socket.data.speaking });
  });

  socket.on("voice-state", data => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.members.has(socket.id) || !socket.data.inVoice) return;
    socket.data.muted = Boolean(data?.muted);
    io.to(code).emit("voice-members", getVoiceMembers(room));
  });

  socket.on("voice-leave", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    socket.data.inVoice = false;
    socket.data.muted = false;
    socket.data.speaking = false;
    socket.to(code).emit("voice-peer-left", { id: socket.id });
    io.to(code).emit("voice-members", getVoiceMembers(room));
  });

  socket.on("send-message", data => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.members.has(socket.id) || typeof data?.message !== "string") return;
    const message = data.message.trim();
    if (!message || message.length > 1000) return;

    const time = Date.now();
    db.prepare("INSERT INTO messages (room_code, user_id, username, message, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(code, user.id, user.username, message, time);
    io.to(code).emit("new-message", { username: user.username, message, time });
  });

  socket.on("leave-room", () => leaveRoom(socket));
  socket.on("disconnect", () => leaveRoom(socket));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`HiCome running on port ${PORT}`);
});
