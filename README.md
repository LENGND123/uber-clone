# Uber clone

A ride-hailing demo with rider and captain accounts, booking, a six-digit OTP, cash payment confirmation and trip completion.

Live site: https://uber-clone-omega-gilt.vercel.app

## MongoDB setup

Create a free MongoDB Atlas cluster and a database user with readWrite access to the `uber_clone` database. In Atlas Network Access, allow the addresses used by your app. If using 0.0.0.0/0 for Vercel, use a strong unique password and restrict access further when possible.

Set these variables in your shell for local development and in Vercel project settings for deployment. Keep values out of Git.

- `MONGODB_URI` — Atlas connection string with the database name `uber_clone`.
- `JWT_SECRET` — a cryptographically random secret of at least 32 characters. Generate locally with `openssl rand -hex 32`.
- `ENABLE_DEMO_ACCOUNTS` — set to `true` only for a public demo that intentionally exposes shared accounts. Leave unset for private deployments.

Existing SQL accounts and rides are not migrated. Demo accounts are recreated when enabled. Rotating the JWT secret invalidates existing sessions.

## Run locally

```bash
npm install
npm run dev
```

Open http://127.0.0.1:5174. With demo accounts enabled, use two browser windows.

| Role | Email | Password |
| --- | --- | --- |
| Rider | rider@uber.com | 123456 |
| Captain | captain@uber.com | 123456 |

Book a car between two Ajmer places. Accept as captain, enter the OTP shown to the rider, start the ride, confirm cash payment as rider, then finish as captain.

## Test

Use a disposable MongoDB database with `MONGODB_URI` set and run `node --test server/test/trip.test.js`. The test creates accounts and a ride in that database.

Maps and fares use OpenStreetMap and OSRM with a straight-line fallback. Socket.IO requires a persistent server for real-time delivery. Vercel functions do not provide a persistent WebSocket server, so use a separate persistent backend or a managed realtime service for reliable live events.
