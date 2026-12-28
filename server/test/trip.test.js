import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

test('book, accept, verify OTP, pay and finish', { timeout: 90000 }, async () => {
  assert.ok(process.env.MONGODB_URI, 'Set MONGODB_URI to a disposable test database');
  const port = 4197;
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), ENABLE_DEMO_ACCOUNTS: 'false',
      JWT_SECRET: 'test-only-secret-at-least-32-characters-long' },
    stdio: 'inherit'
  });
  const base = 'http://127.0.0.1:' + port;
  const request = async (path, { token, body, method = 'POST', status = 200 } = {}) => {
    const res = await fetch(base + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  };
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error('Server exited before startup');
      try { ready = (await fetch(base + '/api/health')).ok; } catch {}
      if (ready) break;
      await delay(200);
    }
    assert.ok(ready, 'Server did not start');
    const suffix = Date.now() + '-' + process.pid;
    const rider = await request('/users/register', { status: 201, body: {
      firstname: 'Test', lastname: 'Rider', email: 'rider-' + suffix + '@example.com', password: 'test-password'
    } });
    const captain = await request('/captains/register', { status: 201, body: {
      firstname: 'Test', lastname: 'Captain', email: 'captain-' + suffix + '@example.com',
      password: 'test-password', vehicleColor: 'White', vehiclePlate: 'TEST1234', vehicleCapacity: 4, vehicleType: 'car'
    } });
    await request('/captains/status', { token: captain.token, method: 'PATCH', body: { status: 'active' } });
    const { ride } = await request('/rides/create', { token: rider.token, status: 201, body: {
      pickup: { label: 'Ana Sagar', lat: 26.4746, lng: 74.62 },
      destination: { label: 'Ajmer Station', lat: 26.4563, lng: 74.6386 }, vehicleType: 'car'
    } });
    await request('/rides/' + ride.id + '/accept', { token: captain.token });
    const active = await request('/rides/active', { token: rider.token, method: 'GET' });
    assert.match(active.ride.otp, /^\d{6}$/);
    await request('/rides/' + ride.id + '/start', { token: captain.token, status: 400, body: { otp: '000000' } });
    await request('/rides/' + ride.id + '/start', { token: captain.token, body: { otp: active.ride.otp } });
    await request('/rides/' + ride.id + '/end', { token: captain.token, status: 400 });
    const paid = await request('/rides/' + ride.id + '/pay', { token: rider.token });
    assert.equal(paid.ride.paid, true);
    const finished = await request('/rides/' + ride.id + '/end', { token: captain.token });
    assert.equal(finished.ride.status, 'completed');
    const profile = await request('/captains/profile', { token: captain.token, method: 'GET' });
    assert.equal(profile.captain.tripsTotal, 1);
  } finally {
    child.kill('SIGTERM');
  }
});
