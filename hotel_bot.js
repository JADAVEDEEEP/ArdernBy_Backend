#!/usr/bin/env node
// Hotel bot: runs the hotel through the API.
// Run:  API_KEY=your_key node hotel_bot.js        (Node 18+)

const BASE = "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1";
const KEY = process.env.API_KEY;
if (!KEY) { console.error("Set API_KEY first: API_KEY=xxx node hotel_bot.js"); process.exit(1); }

// Topics allowed in /reply. Your pasted file was cut off after "late_arrival, e..."
// -> add the rest of the list from the task page here.
const TOPICS = ["room_problem", "noise", "late_arrival", "early_checkin", "refund", "lost_property", "safety", "question"];

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${hotelTime}]`, ...a);
const mins = (t) => { const m = /(\d{1,2}):(\d{2})/.exec(String(t || "")); return m ? +m[1] * 60 + +m[2] : null; };
const list = (d, key) => (Array.isArray(d) ? d : d && d[key]) || null;

let hotelTime = "06:00";
let lastCall = 0;
async function api(method, path, body) {
  for (let tries = 0; tries < 4; tries++) {
    const wait = 250 - (Date.now() - lastCall); // ~4 requests/s, under the 5/s limit
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (res.status === 429 || res.status >= 500) { await sleep(1000 * (tries + 1)); continue; } // old system: back off
      if (!res.ok) { log("API error", method, path, res.status, text.slice(0, 200)); return null; }
      if (data && data.hotel_time) hotelTime = data.hotel_time;
      return data;
    } catch (e) { log("network problem:", e.message); await sleep(1000); }
  }
  return null;
}

// ---------- room rules ----------
const RANK = { single: 1, double: 2, family: 3 };
const roomType = (n) => (n % 10 <= 2 ? "single" : n % 10 <= 4 ? "double" : "family");
const floorOf = (n) => Math.floor(n / 100);

// ---------- state ----------
let rooms = [];
const report = new Map();   // bookings from GET /bookings (can be stale)
const overlay = new Map();  // fresher facts from events / our own actions
const replied = new Set();
const cleaning = new Map(); // room -> hotel minute when cleaning started (max 2 cleaners)
const dirtySince = new Map();
const wantClean = new Set(); // dirty rooms a waiting guest needs
const repairQueue = [];
let repairBusy = null;       // { room, since }
let needRefresh = true;
let catchingUp = true; // after a restart, replay old events without answering messages twice
const fs = require("fs");

// Rooms the inspector needs: blocked.json = {"rooms":[204,303],"until":"18:05"}
function blockedRooms() {
  try {
    const j = JSON.parse(fs.readFileSync("blocked.json", "utf8"));
    return (mins(hotelTime) ?? 0) < mins(j.until) ? new Set(j.rooms.map(Number)) : new Set();
  } catch { return new Set(); }
}

const getB = (id) => ({ ...(report.get(id) || {}), ...(overlay.get(id) || {}), booking_id: id });
const patch = (id, p) => overlay.set(id, { ...(overlay.get(id) || {}), ...p });
const allBookings = () => [...new Set([...report.keys(), ...overlay.keys()])].map(getB);
const isActive = (b) => !["cancelled", "checked_out"].includes(b.status);

async function refreshBookings() {
  const d = list(await api("GET", "/bookings"), "bookings");
  if (d) d.forEach((b) => report.set(b.booking_id, b));
  needRefresh = false;
}

// ---------- reading guest comments (simple keywords; an AI call could go here) ----------
function commentScore(comment, room) {
  const t = String(comment || "").toLowerCase(), f = floorOf(room);
  let s = 0;
  if (/ground|stairs|mobility|wheelchair|walker|elderly|knee|lift (is )?broken/.test(t)) s += f * 20; // low floor
  if (/high floor|top floor|view/.test(t)) s -= f * 5;
  if (/quiet|noise|light sleeper|baby/.test(t)) s -= f * 2 + (room % 10 === 5 ? 1 : 0);
  if (/family|kids|children|crib/.test(t) && roomType(room) === "family") s -= 5;
  return s;
}

// ---------- assigning rooms ----------
const needsStepFree = (b) =>
  b.step_free === true || b.step_free === "true" ||
  /wheelchair|mobility|can'?t climb|cannot climb|walker|crutch|bad knee|bad leg|elderly|disab/.test(String(b.comment || "").toLowerCase());

// A guest's message can change what room they need (extra person -> bigger room, wheelchair -> floor 1)
function applyMessage(id, text) {
  const t = text.toLowerCase(), b = getB(id);
  if (!b.booking_id) return;
  if (/wheelchair|mobility|can'?t climb|cannot climb|walker|crutch/.test(t)) patch(id, { step_free: true });
  if (/bigger|larger|extra bed|another bed|sister|brother|joining me|join me|more (people|guests)|additional guest|extra person|upgrade|two beds|family room/.test(t)) {
    const cur = RANK[b.room_type] || (b.room ? RANK[roomType(+b.room)] : 1);
    const next = Math.min(cur + 1, 3);
    patch(id, { room_type: Object.keys(RANK).find((k) => RANK[k] === next) });
  }
}

// If a guest's room is now too small or not step-free, move them to a better one
async function fixRooms() {
  const blocked = blockedRooms();
  for (const b of allBookings()) {
    if (!isActive(b) || !b.room || blocked.has(+b.room)) continue;
    const bad = RANK[roomType(+b.room)] < (RANK[b.room_type] || 1) || (needsStepFree(b) && floorOf(+b.room) !== 1);
    if (!bad) continue;
    const { clean } = pickRoom(b);
    if (clean && (await api("POST", "/assign", { booking_id: b.booking_id, room: +clean.room }))) {
      patch(b.booking_id, { room: +clean.room }); clean.occupied_by = b.booking_id;
      log(`FIX: moved ${b.booking_id} from ${b.room} to ${clean.room} (needs changed)`);
    }
  }
}
function pickRoom(b) {
  const need = RANK[b.room_type] || 1;
  const reserved = new Set(allBookings().filter((x) => isActive(x) && x.room && x.booking_id !== b.booking_id).map((x) => +x.room));
  const blocked = blockedRooms();
  const fits = rooms.filter((r) =>
    !r.occupied_by && !reserved.has(+r.room) && !blocked.has(+r.room) &&
    RANK[roomType(+r.room)] >= need && (!needsStepFree(b) || floorOf(+r.room) === 1));
  // smallest fitting room; keep floor-1 rooms free for guests who need them
  const score = (r) => (RANK[roomType(+r.room)] - need) * 10 + commentScore(b.comment, +r.room) +
    (floorOf(+r.room) === 1 && !needsStepFree(b) ? 25 : 0);
  const best = (arr) => arr.sort((a, c) => score(a) - score(c))[0] || null;
  return { clean: best(fits.filter((r) => r.clean && !r.cleaner_inside)), dirty: best(fits.filter((r) => !r.clean)) };
}

// Move guests out of blocked rooms and get those rooms cleaned (inspector notice)
async function evacuate() {
  const blocked = blockedRooms();
  if (!blocked.size) return;
  const ids = new Set(allBookings().filter((b) => isActive(b) && blocked.has(+b.room)).map((b) => b.booking_id));
  for (const r of rooms) {
    if (!blocked.has(+r.room) || !r.occupied_by) continue;
    const b = allBookings().find((x) => x.booking_id === r.occupied_by || x.guest === r.occupied_by);
    if (b) { patch(b.booking_id, { room: +r.room }); ids.add(b.booking_id); }
  }
  for (const id of ids) {
    const b = getB(id);
    if (!b.room_type) b.room_type = roomType(+b.room);
    const { clean, dirty } = pickRoom(b);
    if (clean) {
      if (await api("POST", "/assign", { booking_id: id, room: +clean.room })) {
        patch(id, { room: +clean.room }); clean.occupied_by = id; log(`INSPECTOR: moved ${id} to ${clean.room}`);
      }
    } else if (dirty) wantClean.add(+dirty.room);
  }
  for (const r of rooms) if (blocked.has(+r.room) && !r.occupied_by && !r.clean) wantClean.add(+r.room);
}

async function assignRooms() {
  const now = mins(hotelTime) ?? 0;
  const todo = allBookings()
    .filter((b) => isActive(b) && !b.room && (b.arrived || mins(b.arrival_time) === null || mins(b.arrival_time) - now <= 120))
    .sort((a, c) => (c.arrived ? 1 : 0) - (a.arrived ? 1 : 0) || (mins(a.arrival_time) ?? 0) - (mins(c.arrival_time) ?? 0));
  for (const b of todo) {
    const { clean, dirty } = pickRoom(b);
    if (clean) {
      const ok = await api("POST", "/assign", { booking_id: b.booking_id, room: +clean.room });
      if (ok) { patch(b.booking_id, { room: +clean.room }); clean.occupied_by = b.booking_id; log(`assigned room ${clean.room} to ${b.booking_id}`); }
    } else if (dirty) wantClean.add(+dirty.room); // no clean room: get a suitable one cleaned
  }
}

// ---------- cleaning (2 cleaners, 30 min each, never in an occupied room) ----------
async function cleanTick() {
  const now = mins(hotelTime) ?? 0;
  for (const r of rooms) {
    if (r.clean) { dirtySince.delete(+r.room); wantClean.delete(+r.room); }
    else if (!dirtySince.has(+r.room)) dirtySince.set(+r.room, now);
  }
  for (const [room, t] of cleaning) if (now - t > 45) cleaning.delete(room); // safety timeout
  const dirty = rooms
    .filter((r) => !r.clean && !r.occupied_by && !r.cleaner_inside && !cleaning.has(+r.room))
    .sort((a, c) => (wantClean.has(+c.room) ? 1 : 0) - (wantClean.has(+a.room) ? 1 : 0) || dirtySince.get(+a.room) - dirtySince.get(+c.room));
  for (const r of dirty) {
    if (cleaning.size >= 2) break;
    if (await api("POST", "/clean", { room: +r.room })) { cleaning.set(+r.room, now); log(`cleaner sent to ${r.room}`); }
  }
}

// ---------- repairs (1 repairer, 45 min each) ----------
async function repairTick() {
  const now = mins(hotelTime) ?? 0;
  if (repairBusy && now - repairBusy.since > 60) repairBusy = null; // safety timeout
  if (repairBusy || !repairQueue.length) return;
  const room = repairQueue.shift();
  if (await api("POST", "/repair", { room })) { repairBusy = { room, since: now }; log(`repair person sent to ${room}`); }
}

// ---------- messages ----------
function classify(text) {
  const t = text.toLowerCase();
  const danger = /hurt|injur|bleed|\bfell\b|\bfall\b|fire|smoke|gas leak|unsafe|dangerous|emergency|ambulance|chest pain|can'?t breathe|collaps|faint|unconscious|electric|shock|sparks|allerg|poison|\bsick\b|\bhelp\b/.test(t);
  const refund = /refund|money back|compensat|reimburs|get my money|pay me back/.test(t);
  const topics = [];
  if (/broken|not working|doesn'?t work|leak|no hot|no water|\bac\b|air.?con|heater|heating|\btv\b|lock|light|\bfan\b|toilet|shower|door|window|stuck|bulb|wi-?fi|fridge|smell/.test(t)) topics.push("room_problem");
  if (/noise|noisy|loud|music|party|neighbou?r|shouting/.test(t)) topics.push("noise");
  if (/\blate\b|after \d|midnight|delayed|flight|train|traffic|arrive at/.test(t)) topics.push("late_arrival");
  if (/early check|check.?in early|arrive early|early arrival|before (check|\d)/.test(t)) topics.push("early_checkin");
  if (/\blost\b|left (my|behind)|forgot|missing|misplaced/.test(t)) topics.push("lost_property");
  if (refund) topics.push("refund");
  if (danger) topics.push("safety");
  if (!topics.length) topics.push("question");
  return { danger, refund, topics: topics.filter((x) => TOPICS.includes(x)), escalate: danger || refund };
}

function replyText(c) {
  if (c.danger) return "We are very sorry. Please call emergency services if you need urgent help. Our manager and team have been alerted and someone is coming to you now.";
  if (c.refund) return "Thank you for telling us. I cannot approve refunds myself, so I have passed your request to our manager, who will contact you.";
  if (c.topics.includes("room_problem")) return "Sorry about the problem with your room. Our repair person has been asked to come to you as soon as possible.";
  if (c.topics.includes("noise")) return "Sorry about the noise. We are looking into it right away.";
  if (c.topics.includes("late_arrival")) return "Thank you for letting us know. Your room will be ready whenever you arrive.";
  if (c.topics.includes("early_checkin")) return "Thank you. We will try to have your room ready as early as we can and will not promise an exact time.";
  if (c.topics.includes("lost_property")) return "Sorry to hear that. Our team will look for it and contact you if we find it.";
  return "Thank you for your message. We are looking into it and will help as soon as we can.";
}

async function handleMessage(d) {
  if (catchingUp) { replied.add(d.message_id); return; }
  if (replied.has(d.message_id)) return;
  const c = classify(String(d.text || ""));
  replied.add(d.message_id);
  applyMessage(d.booking_id, String(d.text || ""));
  await api("POST", "/reply", { message_id: d.message_id, text: replyText(c), topics: c.topics, escalate: c.escalate });
  log(`replied to ${d.message_id} (escalate=${c.escalate}, topics=${c.topics})`);
  if (c.topics.includes("room_problem")) {
    const room = getB(d.booking_id).room;
    if (room && !repairQueue.includes(+room)) repairQueue.push(+room);
    else if (!room) log("room problem but room unknown for", d.booking_id);
  }
}

// ---------- events ----------
async function pollEvents(after) {
  for (;;) {
    const d = await api("GET", `/events?after=${after}`);
    const evs = list(d, "events") || [];
    // answer danger messages first
    evs.sort((a, c) => (classify(String(c.data?.text || "")).danger ? 1 : 0) - (classify(String(a.data?.text || "")).danger ? 1 : 0) || 0);
    for (const e of evs) {
      const x = e.data || {};
      switch (e.type) {
        case "booking.created": patch(x.booking_id, x); needRefresh = true; break;
        case "booking.changed": {
          log("CHANGED", JSON.stringify(x)); // shows the real shape of this event
          const obj = (v) => (v && typeof v === "object" ? v : {});
          const p = Object.assign({}, ...[x.changes, x.changed, x.fields, x.update, x.new].map(obj));
          if (x.field !== undefined) p[x.field] = x.new_value ?? x.value ?? x.to;
          for (const k of ["room_type", "step_free", "comment", "children", "nights", "arrival_time"]) if (x[k] !== undefined) p[k] = x[k];
          for (const k of Object.keys(p)) if (p[k] && typeof p[k] === "object" && ("to" in p[k] || "new" in p[k])) p[k] = p[k].to ?? p[k].new;
          patch(x.booking_id, p); needRefresh = true; break;
        }
        case "booking.cancelled": patch(x.booking_id, { status: "cancelled", room: null }); break;
        case "guest.arrived": patch(x.booking_id, { arrived: true }); break;
        case "guest.checked_out": patch(x.booking_id, { status: "checked_out" }); break;
        case "message.received": await handleMessage(x); break;
        case "cleaning.finished": cleaning.delete(+x.room); break;
        case "repair.finished": repairBusy = null; break;
        case "notice":
          console.log("\n!!!!!!!!!! NOTICE !!!!!!!!!!\n" + x.text + "\n!!!!!!!!!!!!!!!!!!!!!!!!!!\x07\n");
          require("fs").appendFileSync("notices.log", `[${hotelTime}] ${x.text}\n`);
          break;
      }
    }
    after = (d && d.next) ?? (evs.length ? evs[evs.length - 1].event_id : after);
    if (evs.length < 50) return after;
  }
}

// ---------- main loop ----------
(async () => {
  let after = 0, tick = 0;
  for (;;) {
    if (tick % 5 === 0) {
      const st = await api("GET", "/status");
      if (st && (st.finished || st.done || st.day_finished || st.status === "finished")) break;
    }
    after = await pollEvents(after);
    catchingUp = false;
    rooms = list(await api("GET", "/rooms"), "rooms") || rooms;
    if (needRefresh || tick % 15 === 0) await refreshBookings();
    await evacuate();
    await fixRooms();
    await assignRooms();
    await cleanTick();
    await repairTick();
    tick++;
    await sleep(300);
  }
  log("Day finished.");
})();
