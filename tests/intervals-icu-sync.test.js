'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

global.VeloStravaSync = require('../js/velo-strava-sync');
global.VeloDedupe = require('../js/velo-dedupe');
const { planIntervalsIcu } = require('../js/app-intervals-icu-sync');

const ride = { id: 'i100', name: 'Lunch ride', type: 'Ride', start_date: '2026-12-20T00:00:00Z', moving_time: 3600 };

test('Intervals.icu preview adds and refreshes only owned records, and never removes missing ones', () => {
  const local = { id: 'local', title: 'Evening ride', date: '2026-12-20T18:00:00Z', duration: 7200 };
  const first = planIntervalsIcu([ride, ride], [local], { ftp: 200 });
  assert.equal(first.put.length, 1);
  const record = first.added[0];
  assert.equal(record.source, 'Intervals.icu');
  assert.equal(record.id, 'intervals_icu_i100');
  assert.equal(record.stravaActivityId, undefined);
  assert.equal(first.history[1], local);
  assert.equal(planIntervalsIcu([ride], first.history, {}).put.length, 0);
  const second = planIntervalsIcu([{ ...ride, name: 'Renamed' }], first.history, {});
  assert.equal(second.updated[0].title, 'Renamed');
  assert.equal(second.updated[0].ftpAtRide, 200);
  assert.deepEqual(planIntervalsIcu([], second.history, {}).history, second.history);
});

test('Intervals.icu preview skips Strava ID overlaps and time/distance duplicates', () => {
  const strava = { id: 'strava_12', stravaActivityId: '12', source: 'Strava', date: '2026-12-18T00:00:00Z', duration: 800 };
  const local = { id: 'local', date: ride.start_date, duration: ride.moving_time, totalDistanceMeters: 25000, totalCalories: 600 };
  const plan = planIntervalsIcu([
    { ...ride, id: 'i200', stravaId: '12', name: 'Strava overlap' },
    { ...ride, name: 'File overlap', distance: 25000, calories: 600 }
  ], [strava, local], {});
  assert.deepEqual(plan.skipped, ['Strava overlap', 'File overlap']);
  assert.deepEqual(plan.history, [strava, local]);
});

function syncFixture(activities) {
  const inputs = new Map(), settings = new Map(), rides = new Map(), prefs = new Map();
  const calls = [];
  const element = (id) => {
    if (!inputs.has(id)) inputs.set(id, { value: '8', classList: { toggle() {} } });
    return inputs.get(id);
  };
  const appClass = class {};
  const sandbox = {
    VeloApp: appClass, VeloStravaSync, VeloDedupe, URLSearchParams,
    window: { __APEX_TEST_MODE__: true },
    document: { getElementById: element, querySelector: () => null },
    localStorage: { getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value) },
    fetch: async (url) => {
      calls.push(url);
      return Response.json(url.endsWith('/status') ? { configured: true } : { activities });
    },
    clearTimeout,
    VeloDB: {
      getAllRides: async () => structuredClone([...rides.values()]),
      listSettings: async prefix => structuredClone([...settings.values()].filter(record => record.key.startsWith(prefix))),
      putSetting: async record => !!settings.set(record.key, structuredClone(record)),
      deleteSetting: async key => settings.delete(key),
      applyRideChanges: async (put, del) => {
        for (const id of del) rides.delete(id);
        for (const record of put) rides.set(record.id, structuredClone(record));
        return true;
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/app-intervals-icu-sync.js'), 'utf8'), sandbox);
  const app = Object.assign(new appClass(), {
    completedWorkouts: [], syncOptions: () => ({}), writeHistoryLocal: () => true,
    on: (input, event, handler) => { input[event] = handler; },
    setIntervalsIcuBadge(count) { this.pending = count; }
  });
  app.initIntervalsIcuSyncUi();
  const addRide = record => { rides.set(record.id, record); app.completedWorkouts.push(record); };
  return { app, rides, settings, calls, element, addRide };
}

test('Undo removes or restores only unchanged records from the last Intervals.icu sync', async () => {
  const { app, rides, settings, element, addRide } = syncFixture([]);
  const old = planIntervalsIcu([ride], [], {}).added[0];
  const laterEdit = { ...ride, id: 'i101', start_date: '2026-12-21T00:00:00Z' };
  const removable = { ...ride, id: 'i102', start_date: '2026-12-22T00:00:00Z' };
  addRide(old);
  assert.equal(await app.applyIntervalsIcuSync({ activities: [{ ...ride, name: 'Renamed' }, laterEdit, removable] }), true);
  assert.equal(settings.size, 1);
  assert.equal(element('intervalsIcuUndo').disabled, false);
  const edited = app.completedWorkouts.find(record => record.intervalsIcuActivityId === laterEdit.id);
  edited.title = 'Edited after sync';
  rides.set(edited.id, { ...edited });
  const local = { id: 'local-later', title: 'Recorded after sync' };
  addRide(local);
  assert.equal(await app.undoLastIntervalsIcuSync({ confirmFirst: false }), true);
  assert.equal(settings.size, 0);
  assert.equal(element('intervalsIcuUndo').disabled, true);
  assert.equal(rides.get(old.id).title, 'Lunch ride');
  assert.equal(rides.get(edited.id).title, 'Edited after sync');
  assert.equal(rides.has(`intervals_icu_${removable.id}`), false);
  assert.ok(app.completedWorkouts.includes(local));
});

test('Startup checks are read-only by default and auto-import adds new records only', async () => {
  const newcomer = { ...ride, id: 'i103', start_date: '2026-12-23T00:00:00Z' };
  const { app, calls, element, addRide, rides, settings } = syncFixture([{ ...ride, name: 'Pending update' }, newcomer]);
  const old = planIntervalsIcu([ride], [], {}).added[0];
  addRide(old);
  await app.runIntervalsIcuAutoCheck();
  assert.equal(app.pending, 2);
  assert.equal(rides.size, 1);
  assert.equal(settings.size, 0);
  const auto = element('intervalsIcuAutoSync');
  auto.checked = true;
  auto.change();
  await app.runIntervalsIcuAutoCheck();
  assert.equal(rides.size, 2);
  assert.equal(rides.get(old.id).title, 'Lunch ride');
  assert.equal(app.pending, 1);
  assert.equal(settings.size, 1);

  const check = element('intervalsIcuAutoCheck');
  check.checked = false;
  check.change();
  const previousCalls = calls.length;
  await app.runIntervalsIcuAutoCheck();
  assert.equal(auto.disabled, true);
  assert.equal(app.pending, 0);
  assert.equal(calls.length, previousCalls);
});

test('local routes load .env credentials, return a filtered summary and redact upstream errors', async (context) => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-intervals-test-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tools'));
  for (const file of ['server.js', 'tools/intervals-icu.js']) fs.copyFileSync(path.join(root, file), path.join(dir, file));
  const key = 'example-key-for-test-only';
  fs.writeFileSync(path.join(dir, '.env'), `INTERVALS_ICU_ATHLETE_ID=i42\nINTERVALS_ICU_API_KEY=${key}\n`);
  for (const name of ['INTERVALS_ICU_ATHLETE_ID', 'INTERVALS_ICU_API_KEY']) {
    const previous = process.env[name];
    delete process.env[name];
    context.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const { createServer } = require(path.join(dir, 'server.js'));
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  const request = (endpoint, opts) => realFetch(`http://127.0.0.1:${server.address().port}/api/intervals-icu/${endpoint}`, opts);
  const realFetch = global.fetch;
  let upstreamStatus = 200;
  const upstream = context.mock.method(global, 'fetch', async (url, opts) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://intervals.icu');
    assert.equal(parsed.pathname, '/api/v1/athlete/i42/activities');
    assert.equal(parsed.searchParams.get('oldest'), '2026-12-19');
    assert.equal(parsed.searchParams.get('newest'), '2026-12-22');
    assert.equal(opts.headers.Authorization, `Basic ${Buffer.from(`API_KEY:${key}`).toString('base64')}`);
    assert.equal(opts.method || 'GET', 'GET');
    if (upstreamStatus !== 200) return Response.json({ error: key }, { status: upstreamStatus });
    return Response.json([
      { ...ride, icu_average_watts: 220, icu_weighted_avg_watts: 230, icu_joules: 720000, raw: 'not forwarded' },
      { ...ride, id: 'i102', start_date: '2026-12-21T00:00:00Z' },
      { ...ride, id: 'i103', deleted: true }
    ]);
  });
  const range = 'activities?after=2026-12-20T00:00:00Z&before=2026-12-21T00:00:00Z';
  assert.deepEqual(await (await request('status')).json(), { configured: true });
  assert.equal((await request(range, { method: 'POST' })).status, 405);
  assert.equal((await request('activities')).status, 400);
  assert.equal(upstream.mock.callCount(), 0);
  const response = await request(range);
  assert.equal(response.status, 200);
  const { activities } = await response.json();
  assert.deepEqual(activities.map(activity => activity.id), ['i100']);
  assert.equal(activities[0].raw, undefined);
  const { added: [record] } = planIntervalsIcu(activities, [], { ftp: 250 });
  assert.equal(record.avgWatts, 220);
  assert.equal(record.np, 230);
  assert.equal(record.kj, 720);
  for (const status of [401, 429, 500]) {
    upstreamStatus = status;
    const failed = await request(range);
    assert.equal(failed.status, status === 500 ? 502 : status);
    assert.ok(!(await failed.text()).includes(key));
  }
});
