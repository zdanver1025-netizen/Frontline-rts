
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const reconnectTimers = new Map();

app.get("/", (req, res) => {
  res.sendFile(__dirname + "/lobby.html");
});

// Serve the existing single-player game at a dedicated route.
app.get("/game", (req, res) => {
  res.sendFile(__dirname + "/Frontline_RTS_AI_Enhanced_v7_5.html");
});

function makeCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function getRoomState(room) {
  return {
    code: room.code,
    players: room.players.map(p => ({
      name: p.name,
      ready: p.ready,
      connected: p.connected !== false
    })),
    status: room.status
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit("roomUpdate", getRoomState(room));
}

io.on("connection", socket => {
  console.log("Player connected:", socket.id);

  // Restore the same player seat when the phone opens the battlefield.
  const authRoom = String(socket.handshake.query.room || "").toUpperCase();
  const authToken = String(socket.handshake.auth?.token || socket.handshake.query.token || "");
  const authMatch = rooms.get(authRoom);
  const authPlayer = authMatch?.players.find(p => p.token === authToken);
  if (authMatch && authPlayer && authMatch.status === "playing") {
    authPlayer.id = socket.id;
    authPlayer.connected = true;
    socket.join(authRoom);
    socket.data.roomCode = authRoom;
    socket.data.playerToken = authToken;
    const timer = reconnectTimers.get(authToken);
    if (timer) clearTimeout(timer);
    reconnectTimers.delete(authToken);
    socket.emit("gameJoined", {
      code: authRoom,
      side: authMatch.players[0].token === authToken ? "p" : "e",
      players: getRoomState(authMatch).players
    });
    io.to(authRoom).emit("playerReconnected", {
      side: authMatch.players[0].token === authToken ? "p" : "e"
    });
  }

  socket.on("createRoom", (data = {}, callback = () => {}) => {
    let code;
    do {
      code = makeCode();
    } while (rooms.has(code));

    const room = {
      code,
      players: [{
        id: socket.id,
        token: crypto.randomBytes(24).toString("hex"),
        name: String(data.name || "Player 1").slice(0, 20),
        ready: false,
        connected: true
      }],
      status: "waiting"
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;

    socket.data.playerToken = room.players[0].token;
    callback({ success: true, room: getRoomState(room), token: room.players[0].token });
    broadcastRoom(room);
  });

  socket.on("joinRoom", (data = {}, callback = () => {}) => {
    const code = String(data.code || "").trim().toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      return callback({ success: false, error: "Room not found." });
    }

    if (room.players.length >= 2) {
      return callback({ success: false, error: "Room is full." });
    }

    if (room.status !== "waiting") {
      return callback({ success: false, error: "Match already started." });
    }

    room.players.push({
      id: socket.id,
      token: crypto.randomBytes(24).toString("hex"),
      name: String(data.name || "Player 2").slice(0, 20),
      ready: false,
      connected: true
    });

    socket.join(code);
    socket.data.roomCode = code;

    socket.data.playerToken = room.players[1].token;
    callback({ success: true, room: getRoomState(room), token: room.players[1].token });
    broadcastRoom(room);
  });

  // Multiplayer relay: the Allied player (room creator) is the simulation host.
  // The Axis player sends orders to that host; the host broadcasts authoritative snapshots.
  socket.on("gameAction", (action = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.status !== "playing" || room.players.length !== 2) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.expired) return;
    const side = room.players[0].token === player.token ? "p" : "e";
    if (side !== "e") return; // Host already applies its own local orders.
    const host = io.sockets.sockets.get(room.players[0].id);
    if (host) host.emit("remoteGameAction", { side, action });
  });

  socket.on("gameState", (state) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.status !== "playing" || !room.players.length) return;
    if (room.players[0].id !== socket.id) return;
    // Limit payload size to protect the free hosting instance.
    let encoded;
    try { encoded = JSON.stringify(state); } catch { return; }
    if (encoded.length > 500000) return;
    socket.to(room.code).emit("gameState", state);
  });

  socket.on("setReady", (ready) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.status !== "waiting") return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    player.ready = Boolean(ready);
    broadcastRoom(room);
  });

  socket.on("startMatch", (callback = () => {}) => {
    const room = rooms.get(socket.data.roomCode);

    if (!room) {
      return callback({ success: false, error: "Room not found." });
    }

    if (room.players.length !== 2 ||
        !room.players.every(p => p.ready)) {
      return callback({
        success: false,
        error: "Both players must be ready."
      });
    }

    if (room.players[0].id !== socket.id) {
      return callback({
        success: false,
        error: "Only the room creator can start."
      });
    }

    room.status = "playing";

    io.to(room.code).emit("matchStarted", {
      code: room.code,
      players: getRoomState(room).players
    });

    broadcastRoom(room);
    callback({ success: true });
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    if (room.status === "playing") {
      // Preserve the seat while navigating from lobby to the battlefield.
      player.connected = false;
      broadcastRoom(room);
      io.to(code).emit("playerDisconnected", {
        side: room.players[0].token === player.token ? "p" : "e"
      });
      const token = player.token;
      const timer = setTimeout(() => {
        const current = rooms.get(code);
        if (!current || current.status !== "playing") return;
        const still = current.players.find(p => p.token === token);
        if (still && still.connected === false) {
          still.expired = true;
          broadcastRoom(current);
        }
        reconnectTimers.delete(token);
      }, 120000);
      reconnectTimers.set(token, timer);
    } else {
      room.players = room.players.filter(p => p.id !== socket.id);
      if (room.players.length === 0) rooms.delete(code);
      else {
        room.players.forEach(p => p.ready = false);
        broadcastRoom(room);
      }
    }
    console.log("Player disconnected:", socket.id);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Frontline RTS server running on port", PORT);
});
