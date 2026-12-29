const BASE = 'https://intervals.icu/api/v1';

async function requestIntervalsJson(path, apiKey, { optional = false, body } = {}) {
  const headers = { Authorization: `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString('base64')}`, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      headers,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (optional && [204, 404].includes(response.status)) return [];
    if (response.ok) return await response.json();
  } catch {
    const message = body ? 'Could not confirm the calendar update. Check Intervals.icu before retrying.' : 'Could not read data from Intervals.icu. Try again shortly.';
    throw Object.assign(new Error(message), { status: 502 });
  }
  if ([401, 403, 404].includes(response.status)) {
    throw Object.assign(new Error('Intervals.icu did not allow access. Check INTERVALS_ICU_ATHLETE_ID and INTERVALS_ICU_API_KEY in .env.'), { status: 401 });
  }
  if (response.status === 429) {
    throw Object.assign(new Error('Intervals.icu rate limit reached. Try again later.'), { status: 429 });
  }
  throw Object.assign(new Error(`Intervals.icu request failed (HTTP ${response.status}).`), { status: 502 });
}

async function listActivities(athleteId, apiKey, afterMs, beforeMs) {
  const oldest = new Date(afterMs - 86400000).toISOString().slice(0, 10);
  const newest = new Date(beforeMs + 86400000).toISOString().slice(0, 10);
  const query = new URLSearchParams({ oldest, newest });
  const data = await requestIntervalsJson(`/athlete/${encodeURIComponent(athleteId)}/activities?${query}`, apiKey);
  if (!Array.isArray(data)) throw Object.assign(new Error('Intervals.icu returned an invalid activity list.'), { status: 502 });
  return data.filter(activity => {
    const startMs = Date.parse(activity?.start_date);
    return /^i?\d+$/.test(String(activity?.id)) && !activity.deleted && startMs >= afterMs && startMs < beforeMs;
  }).map(activity => ({
    id: String(activity.id),
    stravaId: activity.strava_id == null ? null : String(activity.strava_id),
    name: activity.name,
    type: activity.type,
    start_date: new Date(activity.start_date).toISOString(),
    start_date_local: activity.start_date_local,
    moving_time: activity.moving_time,
    elapsed_time: activity.elapsed_time,
    distance: activity.icu_distance ?? activity.distance,
    average_watts: activity.icu_average_watts ?? activity.average_watts,
    max_watts: activity.max_watts,
    weighted_average_watts: activity.icu_weighted_avg_watts ?? activity.weighted_average_watts,
    kilojoules: activity.icu_joules == null ? activity.kilojoules : activity.icu_joules / 1000,
    average_heartrate: activity.average_heartrate,
    max_heartrate: activity.max_heartrate,
    average_cadence: activity.average_cadence,
    trainer: activity.trainer === true || activity.type === 'VirtualRide',
    description: activity.description,
    calories: activity.calories,
    detailed: true
  }));
}

async function getActivityStreams(activityId, apiKey) {
  if (!/^i?\d+$/.test(activityId)) throw Object.assign(new Error('Invalid Intervals.icu activity ID.'), { status: 400 });
  const types = ['time', 'watts', 'heartrate', 'cadence', 'velocity_smooth', 'distance', 'altitude'];
  const data = await requestIntervalsJson(`/activity/${activityId}/streams.json?types=${types.join(',')}`, apiKey, { optional: true });
  if (!Array.isArray(data)) throw Object.assign(new Error('Invalid Intervals.icu recording.'), { status: 502 });
  return Object.fromEntries(data.filter(stream => types.includes(stream?.type) && Array.isArray(stream.data))
    .map(stream => [stream.type, stream.data.map(value => Number.isFinite(value) ? value : null)]));
}

async function addCalendarWorkout(athleteId, apiKey, { date, name, zwo }) {
  const event = await requestIntervalsJson(`/athlete/${encodeURIComponent(athleteId)}/events`, apiKey, {
    body: { name, start_date_local: `${date}T00:00:00`, category: 'WORKOUT', type: 'Ride', filename: 'workout.zwo', file_contents: zwo }
  });
  if (!event?.id) throw Object.assign(new Error('Could not confirm the calendar update. Check Intervals.icu before retrying.'), { status: 502 });
  return { id: event.id };
}

module.exports = { listActivities, getActivityStreams, addCalendarWorkout };
