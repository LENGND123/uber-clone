import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import cors from 'cors';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import {
  acceptRide,
  activeForCaptain,
  activeForUser,
  cancelRide,
  captainHasJob,
  clearSocket,
  createCaptain,
  createUser,
  endRide,
  findCaptainByEmail,
  findCaptainById,
  findUserByEmail,
  findUserById,
  getRide,
  hoursOnline,
  insertRide,
  listOnlineCaptains,
  listPending,
  markPaid,
  setCaptainSocket,
  setCaptainStatus,
  setUserSocket,
  startRide,
  statsFor,
  updateCaptainLocation
} from './db.js';
import { haversine, quoteTrip, suggestions } from './geo.js';

const PORT = Number(process.env.PORT || 4000);
const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) throw new Error('Set JWT_SECRET to a random value of at least 32 characters');
const RADIUS_KM = 20;
const VEHICLES = new Set(['car', 'moto', 'auto']);

const app = express();
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
  boot().then(() => next(), next);
});
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    if (req.path.startsWith('/api')) {
      console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });
  next();
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const sentOffers = new Set();
const watchers = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((error) => {
  if (error?.status) return res.status(error.status).json({ message: error.message });
  console.error(error);
  res.status(500).json({ message: 'Something went wrong' });
});

function sign(row, role) {
  return jwt.sign({ id: row.id, role, email: row.email }, SECRET, { expiresIn: '7d' });
}

function auth(role) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ message: 'Unauthorized' });
    try {
      const payload = jwt.verify(token, SECRET);
      if (payload.role !== role) return res.status(401).json({ message: 'Unauthorized' });
      req.auth = payload;
      next();
    } catch {
      res.status(401).json({ message: 'Unauthorized' });
    }
  };
}

function cleanName(value, label) {
  const name = String(value || '').trim();
  if (name.length < 2 || name.length > 40) throw new HttpError(400, `${label} must be 2–40 letters`);
  return name;
}

function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!email.includes('@') || email.length > 120) throw new HttpError(400, 'Enter a valid email');
  return email;
}

function cleanPassword(value) {
  const password = String(value || '');
  if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  return password;
}

function readPlace(body, key) {
  const place = body?.[key];
  const lat = Number(place?.lat);
  const lng = Number(place?.lng);
  const label = String(place?.label || '').trim();
  if (!label || label.length > 240) throw new HttpError(400, `Choose a ${key} from the list`);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpError(400, `Choose a ${key} from the list`);
  }
  return { label, lat, lng };
}

function toUser(row) {
  return {
    id: row.id,
    firstname: row.firstname,
    lastname: row.lastname,
    email: row.email
  };
}

async function toCaptain(row) {
  const stats = await statsFor(row.id);
  return {
    id: row.id,
    firstname: row.firstname,
    lastname: row.lastname,
    email: row.email,
    status: row.status,
    lat: row.lat,
    lng: row.lng,
    hoursOnline: hoursOnline(row),
    vehicle: {
      color: row.vehicle_color,
      plate: row.vehicle_plate,
      capacity: row.vehicle_capacity,
      type: row.vehicle_type
    },
    earnedToday: stats.earnedToday,
    tripsToday: stats.tripsToday,
    tripsTotal: stats.tripsTotal
  };
}

async function presentRide(ride, { includeOtp = false, includeRoute = true } = {}) {
  if (!ride) return null;
  const user = await findUserById(ride.user_id);
  const captain = ride.captain_id ? await findCaptainById(ride.captain_id) : null;
  const payload = {
    id: ride.id,
    pickup: ride.pickup,
    destination: ride.destination,
    pickupLat: ride.pickup_lat,
    pickupLng: ride.pickup_lng,
    destLat: ride.dest_lat,
    destLng: ride.dest_lng,
    vehicleType: ride.vehicle_type,
    fare: ride.fare,
    status: ride.status,
    paid: !!ride.paid,
    distanceKm: Math.round((ride.distance_m / 1000) * 10) / 10,
    durationMin: Math.max(1, Math.round(ride.duration_s / 60)),
    user: user ? toUser(user) : null,
    captain: captain ? await toCaptain(captain) : null
  };
  if (includeRoute) {
    try {
      payload.route = ride.route_json ? JSON.parse(ride.route_json) : [];
    } catch {
      payload.route = [];
    }
  }
  if (includeOtp) payload.otp = ride.otp;
  return payload;
}

async function emitTo(finder, id, event, data) {
  const row = await finder(id);
  if (row?.socket_id) io.to(row.socket_id).emit(event, data);
}

function remember(rideId, socketId) {
  if (!socketId) return;
  if (!watchers.has(rideId)) watchers.set(rideId, new Set());
  watchers.get(rideId).add(socketId);
}

function tellWatchers(rideId, event, data) {
  const sockets = watchers.get(rideId);
  if (!sockets) return;
  for (const socketId of sockets) io.to(socketId).emit(event, data);
}

async function offerRide(captain) {
  if (!captain || captain.status !== 'active' || captain.lat == null || captain.lng == null || !captain.socket_id) return;
  if (await captainHasJob(captain.id)) return;
  const rides = await listPending(captain.vehicle_type);
  for (const ride of rides) {
    const km = haversine(captain.lat, captain.lng, ride.pickup_lat, ride.pickup_lng);
    if (captain.email !== 'captain@uber.com' && km > RADIUS_KM) continue;
    const key = `${ride.id}:${captain.socket_id}`;
    if (sentOffers.has(key)) continue;
    sentOffers.add(key);
    remember(ride.id, captain.socket_id);
    io.to(captain.socket_id).emit('new-ride', {
      ...(await presentRide(ride, { includeOtp: false, includeRoute: false })),
      kmAway: Math.round(km * 10) / 10
    });
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/users/register', wrap(async (req, res) => {
  const firstname = cleanName(req.body.firstname, 'First name');
  const lastname = cleanName(req.body.lastname, 'Last name');
  const email = cleanEmail(req.body.email);
  const password = cleanPassword(req.body.password);
  if (await findUserByEmail(email)) throw new HttpError(409, 'An account already uses that email');
  const user = await createUser({ firstname, lastname, email, password: await bcrypt.hash(password, 8) });
  res.status(201).json({ token: sign(user, 'user'), user: toUser(user) });
}));

app.post('/api/users/login', wrap(async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || '');
  const user = await findUserByEmail(email);
  if (!user || !(await bcrypt.compare(password, user.password))) {
    throw new HttpError(401, 'Invalid email or password');
  }
  res.json({ token: sign(user, 'user'), user: toUser(user) });
}));

app.get('/api/users/profile', auth('user'), wrap(async (req, res) => {
  const user = await findUserById(req.auth.id);
  if (!user) throw new HttpError(401, 'Unauthorized');
  res.json({ user: toUser(user) });
}));

app.post('/api/captains/register', wrap(async (req, res) => {
  const firstname = cleanName(req.body.firstname, 'First name');
  const lastname = cleanName(req.body.lastname, 'Last name');
  const email = cleanEmail(req.body.email);
  const password = cleanPassword(req.body.password);
  const vehicleColor = cleanName(req.body.vehicleColor, 'Vehicle color');
  const vehiclePlate = String(req.body.vehiclePlate || '').trim().toUpperCase();
  const vehicleCapacity = Number(req.body.vehicleCapacity);
  const vehicleType = String(req.body.vehicleType || '');
  if (vehiclePlate.length < 4 || vehiclePlate.length > 16) throw new HttpError(400, 'Enter the number plate');
  if (!Number.isInteger(vehicleCapacity) || vehicleCapacity < 1 || vehicleCapacity > 8) {
    throw new HttpError(400, 'Capacity must be between 1 and 8');
  }
  if (!VEHICLES.has(vehicleType)) throw new HttpError(400, 'Choose car, moto, or auto');
  if (await findCaptainByEmail(email)) throw new HttpError(409, 'A captain already uses that email');
  const captain = await createCaptain({
    firstname,
    lastname,
    email,
    password: await bcrypt.hash(password, 8),
    vehicleColor,
    vehiclePlate,
    vehicleCapacity,
    vehicleType
  });
  res.status(201).json({ token: sign(captain, 'captain'), captain: await toCaptain(captain) });
}));

app.post('/api/captains/login', wrap(async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || '');
  const captain = await findCaptainByEmail(email);
  if (!captain || !(await bcrypt.compare(password, captain.password))) {
    throw new HttpError(401, 'Invalid email or password');
  }
  res.json({ token: sign(captain, 'captain'), captain: await toCaptain(captain) });
}));

app.get('/api/captains/profile', auth('captain'), wrap(async (req, res) => {
  const captain = await findCaptainById(req.auth.id);
  if (!captain) throw new HttpError(401, 'Unauthorized');
  res.json({ captain: await toCaptain(captain) });
}));

app.patch('/api/captains/status', auth('captain'), wrap(async (req, res) => {
  const status = req.body.status === 'active' ? 'active' : 'inactive';
  const captain = await setCaptainStatus(req.auth.id, status);
  if (!captain) throw new HttpError(401, 'Unauthorized');
  if (status === 'active') await offerRide(captain);
  res.json({ captain: await toCaptain(captain) });
}));

app.patch('/api/captains/location', auth('captain'), wrap(async (req, res) => {
  const lat = Number(req.body?.lat ?? req.body?.ltd);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpError(400, 'Bad location');
  }
  await updateCaptainLocation(req.auth.id, lat, lng);
  const captain = await findCaptainById(req.auth.id);
  if (captain) await offerRide(captain);
  res.json({ ok: true });
}));

app.get('/api/maps/suggestions', auth('user'), wrap(async (req, res) => {
  res.json(await suggestions(req.query.input));
}));

app.post('/api/rides/quote', auth('user'), wrap(async (req, res) => {
  const pickup = readPlace(req.body, 'pickup');
  const destination = readPlace(req.body, 'destination');
  if (haversine(pickup.lat, pickup.lng, destination.lat, destination.lng) < 0.05) {
    throw new HttpError(400, 'Pick two different places');
  }
  const quote = await quoteTrip(pickup, destination);
  res.json({
    fare: quote.fare,
    distanceKm: quote.distanceKm,
    durationMin: quote.durationMin,
    route: quote.route
  });
}));

app.post('/api/rides/create', auth('user'), wrap(async (req, res) => {
  const pickup = readPlace(req.body, 'pickup');
  const destination = readPlace(req.body, 'destination');
  const vehicleType = String(req.body.vehicleType || '');
  if (!VEHICLES.has(vehicleType)) throw new HttpError(400, 'Choose a vehicle');
  if (haversine(pickup.lat, pickup.lng, destination.lat, destination.lng) < 0.05) {
    throw new HttpError(400, 'Pick two different places');
  }
  if (await activeForUser(req.auth.id)) throw new HttpError(409, 'You already have an active ride');
  const quote = await quoteTrip(pickup, destination);
  const ride = await insertRide({
    userId: req.auth.id,
    pickup: pickup.label,
    destination: destination.label,
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    destLat: destination.lat,
    destLng: destination.lng,
    vehicleType,
    fare: quote.fare[vehicleType],
    otp: crypto.randomInt(100000, 1000000).toString(),
    distanceM: quote.distanceM,
    durationS: quote.durationS,
    route: quote.route
  });
  for (const captain of await listOnlineCaptains(vehicleType)) await offerRide(captain);
  res.status(201).json({ ride: await presentRide(ride, { includeOtp: false }) });
}));

app.get('/api/rides/active', wrap(async (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'Unauthorized');
  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    throw new HttpError(401, 'Unauthorized');
  }
  const ride = payload.role === 'captain'
    ? await activeForCaptain(payload.id)
    : await activeForUser(payload.id);
  const includeOtp = payload.role === 'user' && ride && (ride.status === 'accepted' || ride.status === 'ongoing');
  res.json({ ride: await presentRide(ride, { includeOtp }) });
}));

app.get('/api/rides/nearby', auth('captain'), wrap(async (req, res) => {
  const captain = await findCaptainById(req.auth.id);
  if (!captain || captain.lat == null || captain.lng == null) return res.json({ rides: [] });
  const pending = await listPending(captain.vehicle_type);
  const rides = [];
  for (const ride of pending) {
    const km = haversine(captain.lat, captain.lng, ride.pickup_lat, ride.pickup_lng);
    if (captain.email !== 'captain@uber.com' && km > RADIUS_KM) continue;
    rides.push({
      ...(await presentRide(ride, { includeOtp: false, includeRoute: false })),
      kmAway: Math.round(km * 10) / 10
    });
  }
  res.json({ rides });
}));

app.get('/api/rides/:id', wrap(async (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'Unauthorized');
  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    throw new HttpError(401, 'Unauthorized');
  }
  const ride = await getRide(req.params.id);
  if (!ride) throw new HttpError(404, 'Ride not found');
  const owns = payload.role === 'user' ? ride.user_id === payload.id : ride.captain_id === payload.id;
  if (!owns) throw new HttpError(404, 'Ride not found');
  const includeOtp = payload.role === 'user' && (ride.status === 'accepted' || ride.status === 'ongoing');
  res.json({ ride: await presentRide(ride, { includeOtp }) });
}));

app.post('/api/rides/:id/accept', auth('captain'), wrap(async (req, res) => {
  const captain = await findCaptainById(req.auth.id);
  if (!captain) throw new HttpError(401, 'Unauthorized');
  if (await captainHasJob(captain.id)) throw new HttpError(409, 'Finish your current ride first');
  const existing = await getRide(req.params.id);
  if (!existing || existing.status !== 'pending') throw new HttpError(409, 'This ride was just taken');
  if (existing.vehicle_type !== captain.vehicle_type) throw new HttpError(400, 'This ride needs a different vehicle');
  const ride = await acceptRide(req.params.id, captain.id);
  if (!ride) throw new HttpError(409, 'This ride was just taken');
  await emitTo(findUserById, ride.user_id, 'ride-confirmed', await presentRide(ride, { includeOtp: true }));
  tellWatchers(ride.id, 'ride-taken', { id: ride.id, captainId: captain.id });
  res.json({ ride: await presentRide(ride, { includeOtp: false }) });
}));

app.post('/api/rides/:id/start', auth('captain'), wrap(async (req, res) => {
  const existing = await getRide(req.params.id);
  if (!existing || existing.captain_id !== req.auth.id) throw new HttpError(404, 'Ride not found');
  if (existing.status !== 'accepted') throw new HttpError(400, 'Ride is not ready to start');
  if (String(existing.otp) !== String(req.body.otp || '').trim()) throw new HttpError(400, 'Invalid OTP');
  const ride = await startRide(existing.id, req.auth.id);
  if (!ride) throw new HttpError(400, 'Ride is not ready to start');
  await emitTo(findUserById, ride.user_id, 'ride-started', await presentRide(ride, { includeOtp: true }));
  res.json({ ride: await presentRide(ride, { includeOtp: false }) });
}));

app.post('/api/rides/:id/pay', auth('user'), wrap(async (req, res) => {
  const ride = await markPaid(req.params.id, req.auth.id);
  if (!ride) throw new HttpError(400, 'You can pay once the ride has started');
  await emitTo(findCaptainById, ride.captain_id, 'payment-made', await presentRide(ride, { includeOtp: false }));
  res.json({ ride: await presentRide(ride, { includeOtp: true }) });
}));

app.post('/api/rides/:id/end', auth('captain'), wrap(async (req, res) => {
  const existing = await getRide(req.params.id);
  if (!existing || existing.captain_id !== req.auth.id) throw new HttpError(404, 'Ride not found');
  if (existing.status === 'ongoing' && !existing.paid) throw new HttpError(400, 'Wait for the rider to confirm cash payment');
  const ride = await endRide(existing.id, req.auth.id);
  if (!ride) throw new HttpError(400, 'Ride is not in progress');
  await emitTo(findUserById, ride.user_id, 'ride-ended', await presentRide(ride, { includeOtp: false }));
  res.json({ ride: await presentRide(ride, { includeOtp: false }) });
}));

app.post('/api/rides/:id/cancel', auth('user'), wrap(async (req, res) => {
  const existing = await getRide(req.params.id);
  if (!existing || existing.user_id !== req.auth.id) throw new HttpError(404, 'Ride not found');
  if (!(await cancelRide(existing.id, req.auth.id))) throw new HttpError(400, 'This ride can no longer be cancelled');
  tellWatchers(existing.id, 'ride-cancelled', { id: existing.id });
  res.json({ ok: true });
}));

app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Not found' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error(error);
  res.status(500).json({ message: 'Something went wrong' });
});

io.on('connection', (socket) => {
  socket.on('join', async (data, ack) => {
    try {
      const payload = jwt.verify(data?.token, SECRET);
      socket.data.id = payload.id;
      socket.data.role = payload.role;
      if (payload.role === 'user') await setUserSocket(payload.id, socket.id);
      if (payload.role === 'captain') {
        await setCaptainSocket(payload.id, socket.id);
        await offerRide(await findCaptainById(payload.id));
      }
      if (typeof ack === 'function') ack({ ok: true });
    } catch {
      if (typeof ack === 'function') ack({ ok: false });
    }
  });

  socket.on('update-location-captain', async (location) => {
    if (socket.data.role !== 'captain' || !socket.data.id) return;
    const lat = Number(location?.lat ?? location?.ltd);
    const lng = Number(location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    await updateCaptainLocation(socket.data.id, lat, lng);
    const captain = await findCaptainById(socket.data.id);
    await offerRide(captain);
    const active = await activeForCaptain(socket.data.id);
    if (active) {
      await emitTo(findUserById, active.user_id, 'captain-location', { rideId: active.id, lat, lng });
    }
  });

  socket.on('disconnect', async () => {
    if (!socket.data?.id) return;
    if (socket.data.role === 'user') await clearSocket('users', socket.id);
    if (socket.data.role === 'captain') await clearSocket('captains', socket.id);
  });
});

function isUnique(error) {
  return error?.code === 11000;
}

async function seed() {
  if (process.env.ENABLE_DEMO_ACCOUNTS !== 'true') return;
  try {
    if (!(await findUserByEmail('rider@uber.com'))) {
      await createUser({
        firstname: 'Aarav',
        lastname: 'Sharma',
        email: 'rider@uber.com',
        password: await bcrypt.hash('123456', 8)
      });
    }
  } catch (error) {
    if (!isUnique(error)) throw error;
  }
  try {
    if (!(await findCaptainByEmail('captain@uber.com'))) {
      await createCaptain({
        firstname: 'Rohan',
        lastname: 'Mehta',
        email: 'captain@uber.com',
        password: await bcrypt.hash('123456', 8),
        vehicleColor: 'White',
        vehiclePlate: 'RJ01AB1234',
        vehicleCapacity: 4,
        vehicleType: 'car',
        lat: 26.4563,
        lng: 74.6386
      });
    }
  } catch (error) {
    if (!isUnique(error)) throw error;
  }
  console.log('Demo rider   rider@uber.com   / 123456');
  console.log('Demo captain captain@uber.com / 123456  (white car)');
}

let booted;
function boot() {
  if (!booted) booted = seed().catch(error => { booted = undefined; throw error; });
  return booted;
}

if (!process.env.VERCEL) {
  boot().then(() => {
    server.listen(PORT, '127.0.0.1', () => {
      console.log(`API http://127.0.0.1:${PORT}`);
    });
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export default app;
