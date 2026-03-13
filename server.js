require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const { OAuth2Client } = require('google-auth-library');
const path = require('path');
const { initDB, getServiceConfig, updateServiceConfig, isServiceActive } = require('./db/database');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const ALLOWED_DOMAIN = process.env.ALLOWED_DOMAIN || 'krea.ac.in';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'kreamegle-fallback-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 } // 24 hours
}));
app.use(express.static(path.join(__dirname, 'public')));

// ─── API Routes ───────────────────────────────────────────────

// Google Sign-In verification
app.post('/api/auth/google', async (req, res) => {
  const { credential } = req.body;

  if (!credential) {
    return res.status(400).json({ error: 'Google credential is required' });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const email = payload.email;

    // Verify email domain
    if (!email || !email.endsWith(`@${ALLOWED_DOMAIN}`)) {
      return res.status(403).json({
        error: `Only @${ALLOWED_DOMAIN} accounts are allowed. You signed in with ${email}`,
      });
    }

    // Set session
    req.session.user = { email, verified: true, name: payload.name, picture: payload.picture };
    console.log(`✅ Google Sign-In: ${email}`);
    res.json({ success: true, email, name: payload.name });
  } catch (err) {
    console.error('Google auth error:', err);
    res.status(401).json({ error: 'Invalid Google token' });
  }
});

// Check auth status
app.get('/api/auth/status', (req, res) => {
  res.json({
    authenticated: !!(req.session.user && req.session.user.verified),
    email: req.session.user?.email || null
  });
});

// Logout
app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

// ─── Service Status ───────────────────────────────────────────

app.get('/api/service/status', (req, res) => {
  const config = getServiceConfig();
  res.json({
    is_active: isServiceActive(),
    active_from: config.active_from,
    active_until: config.active_until,
    raw_active: config.is_active,
  });
});

// ─── Admin Routes ─────────────────────────────────────────────

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (
    username === process.env.ADMIN_USERNAME &&
    password === process.env.ADMIN_PASSWORD
  ) {
    req.session.admin = true;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

function requireAdmin(req, res, next) {
  if (req.session.admin) {
    next();
  } else {
    res.status(401).json({ error: 'Admin authentication required' });
  }
}

app.get('/api/admin/config', requireAdmin, (req, res) => {
  const config = getServiceConfig();
  res.json({
    ...config,
    active_users: connectedUsers.size,
    users_in_queue: waitingQueue.length,
    active_pairs: activePairs.size,
  });
});

app.post('/api/admin/toggle', requireAdmin, (req, res) => {
  const config = getServiceConfig();
  const newState = !config.is_active;
  updateServiceConfig(newState, config.active_from, config.active_until);

  if (!newState) {
    // Service deactivated — notify all users
    io.emit('service-status', { active: false, message: 'Service has been deactivated by admin' });
    // Disconnect all pairs
    for (const [socketId, partnerId] of activePairs) {
      io.to(socketId).emit('partner-disconnected', { reason: 'Service deactivated' });
    }
    activePairs.clear();
    waitingQueue.length = 0;
  } else {
    io.emit('service-status', { active: true, message: 'Service is now active!' });
  }

  res.json({ success: true, is_active: newState });
});

app.post('/api/admin/schedule', requireAdmin, (req, res) => {
  const { active_from, active_until } = req.body;
  const config = getServiceConfig();
  updateServiceConfig(config.is_active, active_from, active_until);
  res.json({ success: true, active_from, active_until });
});

app.post('/api/admin/activate-now', requireAdmin, (req, res) => {
  const { duration_minutes } = req.body;
  const now = new Date();
  const until = new Date(now.getTime() + (duration_minutes || 60) * 60 * 1000);
  updateServiceConfig(true, now.toISOString(), until.toISOString());
  io.emit('service-status', { active: true, message: 'Service is now active!', until: until.toISOString() });
  res.json({ success: true, active_from: now.toISOString(), active_until: until.toISOString() });
});

app.post('/api/admin/logout', (req, res) => {
  req.session.admin = false;
  res.json({ success: true });
});

// ─── HTML Routes ──────────────────────────────────────────────

app.get('/login', (req, res) => {
  res.sendFile('login.html', { root: path.join(__dirname, 'public') });
});

app.get('/chat', (req, res) => {
  res.sendFile('chat.html', { root: path.join(__dirname, 'public') });
});

app.get('/admin', (req, res) => {
  res.sendFile('admin.html', { root: path.join(__dirname, 'public') });
});

// ─── Socket.io — Video Chat Matching & Signaling ──────────────

const connectedUsers = new Map(); // socketId -> { email, partnerId }
const waitingQueue = []; // socket IDs waiting for a match
const activePairs = new Map(); // socketId -> partnerSocketId

io.on('connection', (socket) => {
  console.log(`🔌 Connected: ${socket.id}`);

  socket.on('register', ({ email }) => {
    connectedUsers.set(socket.id, { email, partnerId: null });
    console.log(`👤 Registered: ${email} (${socket.id})`);
    broadcastStats();
  });

  // Join Queue — find a partner
  socket.on('find-partner', () => {
    if (!isServiceActive()) {
      socket.emit('service-status', { active: false, message: 'Service is currently offline' });
      return;
    }

    // Remove from any existing match
    leaveCurrentPartner(socket.id);

    // Remove self from queue if already present
    const qIdx = waitingQueue.indexOf(socket.id);
    if (qIdx !== -1) waitingQueue.splice(qIdx, 1);

    if (waitingQueue.length > 0) {
      // Match with first person in queue
      const partnerId = waitingQueue.shift();

      // Verify partner is still connected
      if (!io.sockets.sockets.get(partnerId)) {
        // Partner disconnected, try again
        waitingQueue.push(socket.id);
        socket.emit('waiting');
        return;
      }

      // Create pair
      activePairs.set(socket.id, partnerId);
      activePairs.set(partnerId, socket.id);

      const userData = connectedUsers.get(socket.id);
      const partnerData = connectedUsers.get(partnerId);
      if (userData) userData.partnerId = partnerId;
      if (partnerData) partnerData.partnerId = socket.id;

      // Notify both — initiator creates the offer
      socket.emit('matched', { initiator: true });
      io.to(partnerId).emit('matched', { initiator: false });

      console.log(`💞 Matched: ${socket.id} ↔ ${partnerId}`);
      broadcastStats();
    } else {
      // Add to waiting queue
      waitingQueue.push(socket.id);
      socket.emit('waiting');
      console.log(`⏳ Queued: ${socket.id} (queue size: ${waitingQueue.length})`);
    }
  });

  // WebRTC Signaling
  socket.on('offer', (data) => {
    const partnerId = activePairs.get(socket.id);
    if (partnerId) {
      io.to(partnerId).emit('offer', data);
    }
  });

  socket.on('answer', (data) => {
    const partnerId = activePairs.get(socket.id);
    if (partnerId) {
      io.to(partnerId).emit('answer', data);
    }
  });

  socket.on('ice-candidate', (data) => {
    const partnerId = activePairs.get(socket.id);
    if (partnerId) {
      io.to(partnerId).emit('ice-candidate', data);
    }
  });

  // Skip / Next partner
  socket.on('skip', () => {
    leaveCurrentPartner(socket.id);
    // Automatically find a new partner
    socket.emit('find-next');
  });

  // Disconnect
  socket.on('disconnect', () => {
    console.log(`🔌 Disconnected: ${socket.id}`);
    leaveCurrentPartner(socket.id);

    // Remove from queue
    const qIdx = waitingQueue.indexOf(socket.id);
    if (qIdx !== -1) waitingQueue.splice(qIdx, 1);

    connectedUsers.delete(socket.id);
    broadcastStats();
  });

  // Leave chat voluntarily
  socket.on('leave-chat', () => {
    leaveCurrentPartner(socket.id);
  });
});

function leaveCurrentPartner(socketId) {
  const partnerId = activePairs.get(socketId);
  if (partnerId) {
    io.to(partnerId).emit('partner-disconnected', { reason: 'Partner left the chat' });
    activePairs.delete(partnerId);

    const partnerData = connectedUsers.get(partnerId);
    if (partnerData) partnerData.partnerId = null;
  }
  activePairs.delete(socketId);

  const userData = connectedUsers.get(socketId);
  if (userData) userData.partnerId = null;

  broadcastStats();
}

function broadcastStats() {
  io.emit('stats', {
    online: connectedUsers.size,
    inQueue: waitingQueue.length,
    paired: activePairs.size / 2,
  });
}

// Check service schedule periodically
setInterval(() => {
  const config = getServiceConfig();
  if (config.is_active && config.active_until) {
    const until = new Date(config.active_until);
    if (until < new Date()) {
      // Time window expired — deactivate
      updateServiceConfig(false, config.active_from, config.active_until);
      io.emit('service-status', { active: false, message: 'Service time window has ended' });
      // Disconnect all
      for (const [socketId] of activePairs) {
        io.to(socketId).emit('partner-disconnected', { reason: 'Service time ended' });
      }
      activePairs.clear();
      waitingQueue.length = 0;
      console.log('⏰ Service window ended — deactivated');
    }
  }
}, 10000); // Check every 10 seconds

// ─── Start Server ─────────────────────────────────────────────

async function start() {
  await initDB();
  server.listen(PORT, () => {
    console.log(`\n🚀 Kreamegle is running at http://localhost:${PORT}`);
    console.log(`📡 Admin panel at http://localhost:${PORT}/admin`);
    console.log(`\n📧 Email domain: @${ALLOWED_DOMAIN}`);
    console.log(`👤 Admin: ${process.env.ADMIN_USERNAME}\n`);
  });
}

start().catch(console.error);
