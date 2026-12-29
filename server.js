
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
      ready: p.ready
    })),
    status: room.status
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit("roomUpdate", getRoomState(room));
}

io.on("connection", socket => {
  console.log("Player connected:", socket.id);

  socket.on("createRoom", (data = {}, callback = () => {}) => {
    let code;
    do {
      code = makeCode();
    } while (rooms.has(code));

    const room = {
      code,
      players: [{
        id: socket.id,
        name: String(data.name || "Player 1").slice(0, 20),
        ready: false
      }],
      status: "waiting"
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;

    callback({ success: true, room: getRoomState(room) });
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
      name: String(data.name || "Player 2").slice(0, 20),
      ready: false
    });

    socket.join(code);
    socket.data.roomCode = code;

    callback({ success: true, room: getRoomState(room) });
    broadcastRoom(room);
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

    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.players.length === 0) {
      rooms.delete(code);
    } else {
      room.status = "waiting";
      room.players.forEach(p => p.ready = false);
      broadcastRoom(room);
      io.to(code).emit("playerDisconnected");
    }

    console.log("Player disconnected:", socket.id);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Frontline RTS server running on port", PORT);
});
