const BASE = 'https://intervals.icu/api/v1';

async function getIntervalsJson(path, apiKey) {
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      headers: { Authorization: `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString('base64')}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) return await response.json();
  } catch {
    throw Object.assign(new Error('Could not read data from Intervals.icu. Try again shortly.'), { status: 502 });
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
  const data = await getIntervalsJson(`/athlete/${encodeURIComponent(athleteId)}/activities?${query}`, apiKey);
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

module.exports = { listActivities };
