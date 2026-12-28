import crypto from 'node:crypto';
import mongoose from 'mongoose';

const { Schema } = mongoose;
const text = { type: String, required: true };
const number = { type: Number, required: true };
const common = {
  id: { type: String, default: () => crypto.randomUUID(), unique: true },
  firstname: text, lastname: text,
  email: { ...text, unique: true },
  password: text, socket_id: { type: String, default: null },
  created_at: { type: Number, default: Date.now }
};
const options = { versionKey: false };
const User = mongoose.models.User || mongoose.model('User', new Schema(common, options), 'users');
const Captain = mongoose.models.Captain || mongoose.model('Captain', new Schema({
  ...common, status: { type: String, default: 'inactive' },
  vehicle_color: text, vehicle_plate: text, vehicle_capacity: number, vehicle_type: text,
  lat: Number, lng: Number, active_since: { type: Number, default: null },
  online_ms: { type: Number, default: 0 }
}, options), 'captains');
const rideSchema = new Schema({
  id: { type: String, default: () => crypto.randomUUID(), unique: true },
  user_id: { ...text, index: true }, captain_id: { type: String, default: null, index: true },
  pickup: text, destination: text, pickup_lat: number, pickup_lng: number,
  dest_lat: number, dest_lng: number, vehicle_type: text, fare: number, otp: text,
  status: { type: String, default: 'pending', index: true },
  distance_m: number, duration_s: number, route_json: String,
  paid: { type: Number, default: 0 }, created_at: { type: Number, default: Date.now }
}, options);
rideSchema.index({ status: 1, vehicle_type: 1, created_at: 1 });
const Ride = mongoose.models.Ride || mongoose.model('Ride', rideSchema, 'rides');

let opening;
export function open() {
  if (!opening) {
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
    opening = mongoose.connect(process.env.MONGODB_URI, { maxPoolSize: 5 })
      .then(() => Promise.all([User.init(), Captain.init(), Ride.init()]))
      .catch(error => { opening = undefined; throw error; });
  }
  return opening;
}
async function find(model, filter, sort) {
  await open();
  let query = model.findOne(filter);
  if (sort) query = query.sort(sort);
  return (await query.lean()) || undefined;
}
async function update(model, filter, changes) {
  await open();
  return model.findOneAndUpdate(filter, { $set: changes }, { new: true }).lean();
}
async function updateSocket(model, filter, socket_id) {
  await open();
  await model.updateMany(filter, { $set: { socket_id } });
  return [];
}
export async function createUser({ firstname, lastname, email, password }) {
  await open();
  return (await User.create({ firstname, lastname, email, password })).toObject();
}
export const findUserByEmail = email => find(User, { email });
export const findUserById = id => find(User, { id });
export const setUserSocket = (id, socketId) => updateSocket(User, { id }, socketId);
export function clearSocket(table, socketId) {
  if (!['users', 'captains'].includes(table)) throw new Error('Bad table');
  return updateSocket(table === 'users' ? User : Captain, { socket_id: socketId }, null);
}
export async function createCaptain(f) {
  await open();
  return (await Captain.create({
    firstname: f.firstname, lastname: f.lastname, email: f.email, password: f.password,
    vehicle_color: f.vehicleColor, vehicle_plate: f.vehiclePlate,
    vehicle_capacity: f.vehicleCapacity, vehicle_type: f.vehicleType,
    lat: f.lat ?? null, lng: f.lng ?? null
  })).toObject();
}
export const findCaptainByEmail = email => find(Captain, { email });
export const findCaptainById = id => find(Captain, { id });
export const setCaptainSocket = (id, socketId) => updateSocket(Captain, { id }, socketId);
export const updateCaptainLocation = (id, lat, lng) => update(Captain, { id }, { lat, lng });
export async function setCaptainStatus(id, status) {
  await open();
  const now = Date.now();
  const pipeline = status === 'active'
    ? [{ $set: { status: 'active', active_since: { $ifNull: ['$active_since', now] } } }]
    : [{ $set: { status: 'inactive', online_ms: { $add: ['$online_ms',
        { $cond: [{ $ifNull: ['$active_since', false] }, { $max: [0, { $subtract: [now, '$active_since'] }] }, 0] }
      ] }, active_since: null } }];
  return Captain.findOneAndUpdate({ id }, pipeline, { new: true }).lean();
}
export function hoursOnline(captain) {
  const live = captain.active_since ? Date.now() - captain.active_since : 0;
  return Math.round(((captain.online_ms + live) / 3600000) * 10) / 10;
}
export async function statsFor(captainId) {
  await open();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const base = { captain_id: captainId, status: 'completed' };
  const [today, total] = await Promise.all([
    Ride.aggregate([{ $match: { ...base, created_at: { $gte: start.getTime() } } },
      { $group: { _id: null, trips: { $sum: 1 }, earned: { $sum: '$fare' } } }]),
    Ride.countDocuments(base)
  ]);
  return { earnedToday: today[0]?.earned || 0, tripsToday: today[0]?.trips || 0, tripsTotal: total };
}
export async function insertRide(f) {
  await open();
  return (await Ride.create({
    user_id: f.userId, pickup: f.pickup, destination: f.destination,
    pickup_lat: f.pickupLat, pickup_lng: f.pickupLng, dest_lat: f.destLat, dest_lng: f.destLng,
    vehicle_type: f.vehicleType, fare: f.fare, otp: f.otp, status: 'pending',
    distance_m: f.distanceM, duration_s: f.durationS, route_json: JSON.stringify(f.route || [])
  })).toObject();
}
export const getRide = id => find(Ride, { id });
export const activeForUser = user_id => find(Ride, { user_id, status: { $in: ['pending', 'accepted', 'ongoing'] } }, { created_at: -1 });
export const activeForCaptain = captain_id => find(Ride, { captain_id, status: { $in: ['accepted', 'ongoing'] } }, { created_at: -1 });
export async function listPending(vehicle_type) {
  await open();
  return Ride.find({ status: 'pending', vehicle_type }).sort({ created_at: 1 }).lean();
}
export async function listOnlineCaptains(vehicle_type) {
  await open();
  return Captain.find({ vehicle_type, status: 'active' }).lean();
}
export async function captainHasJob(id) { return !!(await activeForCaptain(id)); }
export const acceptRide = (id, captain_id) => update(Ride, { id, status: 'pending' }, { status: 'accepted', captain_id });
export const startRide = (id, captain_id) => update(Ride, { id, captain_id, status: 'accepted' }, { status: 'ongoing' });
export const endRide = (id, captain_id) => update(Ride, { id, captain_id, status: 'ongoing', paid: 1 }, { status: 'completed' });
export async function cancelRide(id, user_id) {
  return !!(await update(Ride, { id, user_id, status: 'pending' }, { status: 'cancelled' }));
}
export const markPaid = (id, user_id) => update(Ride, { id, user_id, status: 'ongoing' }, { paid: 1 });
