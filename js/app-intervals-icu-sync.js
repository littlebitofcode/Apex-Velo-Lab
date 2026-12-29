(function () {
  const source = 'Intervals.icu';
  const rangeKey = 'apex_velo_intervals_icu_range';
  const checkKey = 'apex_velo_intervals_icu_autocheck';
  const autoKey = 'apex_velo_intervals_icu_autosync';
  const backupPrefix = 'intervals_icu_sync_backup:';
  const sameRecord = (left, right) => VeloStravaSync.stable(left) === VeloStravaSync.stable(right);

  function recordingSamples(streams) {
    const times = streams?.time;
    if (!Array.isArray(times) || times.length < 5) return null;
    const channels = [
      ['watts', 'power', 1], ['heartrate', 'hr', 1], ['cadence', 'cadence', 1],
      ['velocity_smooth', 'speed', 3.6], ['distance', 'dist', 0.001], ['altitude', 'alt', 1]
    ].filter(([type]) => Array.isArray(streams[type]) && streams[type].length === times.length);
    const samples = [];
    let start, previous;
    for (const [index, seconds] of times.entries()) {
      if (!Number.isFinite(seconds) || seconds < 0) continue;
      start ??= seconds;
      const time = Math.round(seconds - start) + 1;
      if (time <= previous) continue;
      const sample = { time };
      for (const [type, key, scale] of channels) {
        const value = streams[type][index];
        if (Number.isFinite(value) && (value >= 0 || key === 'alt')) sample[key] = value * scale;
      }
      if (previous && time - previous > VeloStravaSync.STREAM_MAX_GAP_S) sample.segmentStart = true;
      samples.push(sample);
      previous = time;
    }
    return samples.length >= 5 && samples.some(sample => sample.power > 0 || sample.hr > 0 || sample.cadence > 0 || sample.speed > 0 || sample.dist > 0)
      ? samples : null;
  }

  function planIntervalsIcu(activities, history, opts) {
    const byId = new Map(history.map(record => [record.id, record]));
    const stravaIds = new Set(history.flatMap(record => [record.stravaActivityId, record.strava?.activityId, VeloStravaSync.linkOf(record)]).filter(Boolean).map(String));
    const candidates = history.map(record => VeloStravaSync.dedupeView(record, false));
    const added = [], updated = [], skipped = [];
    const seen = new Set();
    for (const activity of activities) {
      const id = `intervals_icu_${activity.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const existing = byId.get(id);
      const name = String(activity.name || '').trim() || `${source} activity`;
      if (existing && existing.source !== source) { skipped.push(name); continue; }
      if (!existing) {
        const view = VeloStravaSync.dedupeView(activity, true);
        if ((activity.stravaId && stravaIds.has(String(activity.stravaId))) || candidates.some(candidate =>
          VeloDedupe.classify(VeloDedupe.score(view, candidate).score) !== 'new')) {
          skipped.push(name);
          continue;
        }
      }
      const { recording, ...details } = activity;
      const priorSummary = existing?.samples ? { ...existing, samples: undefined } : existing;
      const { strava, stravaActivityId, ...summary } = VeloStravaSync.toRecord({ ...details, name }, opts, priorSummary);
      if (!summary.date || !(summary.duration > 0)) continue;
      const record = { ...existing, ...summary, id, source, intervalsIcuActivityId: activity.id };
      const samples = existing?.samples?.length ? existing.samples : recording;
      if (samples?.length && summary.activityType === 'ride') {
        const metrics = VeloRideImporter.summarize(samples, summary.ftpAtRide, {});
        record.samples = metrics.samples;
        record.samplesCount = metrics.samplesCount;
        record.streams = 'ok';
        if (metrics.maxWatts > 0) {
          for (const key of ['avgWatts', 'maxWatts', 'np', 'kj', 'if', 'tss']) record[key] = metrics[key];
          record.tssMethod = 'power-stream';
          record.tssEstimated = false;
        }
        for (const key of ['maxSpeedKmh', 'maxCadence', 'maxHr', 'avgCadence', 'avgHr', 'distanceKm', 'totalDistanceMeters',
          'totalCalories', 'elevationGainM', 'elevationLossM']) {
          if (metrics[key] > 0 && (!record[key] || key.startsWith('max'))) record[key] = metrics[key];
        }
        if (record.distanceKm) record.avgSpeedKmh = Math.round(record.distanceKm * 36000 / record.duration) / 10;
      }
      if (existing) {
        if (VeloStravaSync.stable(record) !== VeloStravaSync.stable(existing)) updated.push(record);
      } else {
        added.push(record);
        candidates.push(VeloStravaSync.dedupeView(record, false));
      }
      if (activity.stravaId) stravaIds.add(String(activity.stravaId));
    }
    const updates = new Map(updated.map(record => [record.id, record]));
    return { added, updated, skipped, put: [...added, ...updated], history: [...added, ...history.map(record => updates.get(record.id) || record)] };
  }

  if (typeof module !== 'undefined') module.exports = { planIntervalsIcu };
  if (typeof VeloApp === 'undefined') return;
  const element = (id) => document.getElementById(`intervalsIcu${id}`);
  const preference = (key, defaultValue) => {
    try { return (localStorage.getItem(key) ?? String(defaultValue)) === 'true'; } catch { return defaultValue; }
  };
  const savePreference = (key, value) => {
    try { localStorage.setItem(key, String(value)); } catch { /* optional preference */ }
  };
  const validRange = (choice) => choice && (choice.mode !== 'custom' || (choice.from && choice.to && choice.from <= choice.to));
  const indexById = (records) => new Map(records.map(record => [record.id, record]));
  const restoreChanges = (entries, field) => ({
    put: entries.map(entry => entry[field]).filter(Boolean),
    del: entries.filter(entry => !entry[field]).map(entry => entry.after.id)
  });
  const mergeHistory = (history, { put, del }) => {
    const updates = indexById(put), removed = new Set(del);
    const next = history.filter(record => !removed.has(record.id)).map(record => {
      const replacement = updates.get(record.id);
      updates.delete(record.id);
      return replacement || record;
    });
    return [...updates.values(), ...next];
  };

  Object.assign(VeloApp.prototype, {
    initIntervalsIcuSyncUi() {
      if (!element('Range')) return;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(rangeKey)); } catch { /* use defaults */ }
      const choice = VeloStravaSync.normaliseChoice(saved);
      const range = VeloStravaSync.rangeFor(choice);
      element('Range').value = choice.mode === 'custom' ? 'custom' : String(choice.weeks);
      element('From').value = choice.from || VeloStravaSync.dayKey(new Date(range.afterMs));
      element('To').value = choice.to || VeloStravaSync.dayKey(new Date(range.beforeMs - 1));
      for (const id of ['Range', 'From', 'To']) this.on(element(id), 'change', () => this.setIntervalsIcuRange());
      this.on(element('Preview'), 'click', () => this.previewIntervalsIcuSync());
      this.on(element('Apply'), 'click', () => this.applyIntervalsIcuSync());
      this.on(element('Cancel'), 'click', () => this.setIntervalsIcuRange());
      this.on(element('Undo'), 'click', () => this.undoLastIntervalsIcuSync());
      const check = element('AutoCheck'), auto = element('AutoSync');
      check.checked = preference(checkKey, true);
      auto.checked = preference(autoKey, false);
      auto.disabled = !check.checked;
      this.on(check, 'change', () => {
        savePreference(checkKey, check.checked);
        auto.disabled = !check.checked;
        if (!check.checked) {
          clearTimeout(this._intervalsIcuAutoTimer);
          this.setIntervalsIcuBadge(0);
        }
      });
      this.on(auto, 'change', () => savePreference(autoKey, auto.checked));
      this.setIntervalsIcuRange();
      this.refreshIntervalsIcuUndo().catch(() => {});
      this.scheduleIntervalsIcuAutoCheck();
    },

    setIntervalsIcuRange() {
      const selection = element('Range').value;
      element('Custom').hidden = selection !== 'custom';
      const choice = selection === 'custom'
        ? { mode: 'custom', from: element('From').value, to: element('To').value }
        : { mode: 'preset', weeks: Number(selection) };
      try { localStorage.setItem(rangeKey, JSON.stringify(choice)); } catch { /* optional preference */ }
      this._intervalsIcuChoice = choice;
      this._intervalsIcuPreview = null;
      element('Result').hidden = true;
      element('Status').textContent = '';
      element('RangeLabel').textContent = validRange(choice) ? VeloStravaSync.rangeFor(choice).label : '';
      this.setIntervalsIcuBadge(0);
    },

    setIntervalsIcuBusy(busy) {
      this._intervalsIcuBusy = busy;
      for (const id of ['Range', 'From', 'To', 'Preview', 'Cancel']) element(id).disabled = busy;
      element('Apply').disabled = busy || !this._intervalsIcuPreview?.plan.put.length;
      element('Undo').disabled = busy || !this._intervalsIcuLastBackup;
    },

    async fetchIntervalsIcuRange(choice) {
      const range = VeloStravaSync.rangeFor(choice);
      const query = new URLSearchParams({ after: range.afterIso, before: range.beforeIso });
      const response = await fetch(`api/intervals-icu/activities?${query}`, { cache: 'no-store' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(result.activities)) throw new Error(result.error || 'Start the local Node server to sync from Intervals.icu.');
      return result.activities;
    },

    async fetchIntervalsIcuRecordings(activities, plan, { newOnly = false } = {}) {
      const byId = indexById(activities);
      const candidates = new Map();
      const consider = record => {
        if (record.source !== source || record.activityType !== 'ride' || record.samples?.length) return;
        const activity = byId.get(record.intervalsIcuActivityId);
        if (activity) candidates.set(activity.id, activity);
      };
      plan.added.forEach(consider);
      if (!newOnly) this.completedWorkouts.forEach(consider);
      let fetched = 0, missing = 0, error = '';
      for (const activity of candidates.values()) {
        if (!newOnly) element('Status').textContent = `Reading ride recordings ${fetched + missing + 1}/${candidates.size}...`;
        try {
          const response = await fetch(`api/intervals-icu/streams?id=${encodeURIComponent(activity.id)}`, { cache: 'no-store' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || `Recording request failed (HTTP ${response.status}).`);
          const samples = recordingSamples(result.streams);
          if (samples) { activity.recording = samples; fetched++; }
          else missing++;
        } catch (failure) {
          error = failure.message;
          break;
        }
      }
      return { fetched, missing, error };
    },

    async previewIntervalsIcuSync() {
      if (this._intervalsIcuBusy) return;
      const choice = this._intervalsIcuChoice;
      const status = element('Status');
      if (window.__APEX_DEMO_MODE__) { status.textContent = 'Intervals.icu sync is unavailable in Demo mode.'; return; }
      if (!validRange(choice)) {
        status.textContent = 'Choose a valid start and end date.';
        return;
      }
      this._intervalsIcuPreview = null;
      element('Result').hidden = true;
      this.setIntervalsIcuBusy(true);
      status.textContent = 'Reading Intervals.icu activities...';
      try {
        const activities = await this.fetchIntervalsIcuRange(choice);
        let plan = planIntervalsIcu(activities, this.completedWorkouts, this.syncOptions());
        const recordings = await this.fetchIntervalsIcuRecordings(activities, plan);
        if (recordings.fetched) plan = planIntervalsIcu(activities, this.completedWorkouts, this.syncOptions());
        this._intervalsIcuPreview = { activities, plan };
        this.setIntervalsIcuBadge(0);
        status.textContent = `${plan.added.length} new, ${plan.updated.length} updated, ${plan.skipped.length} possible duplicates skipped.`;
        if (recordings.fetched) status.textContent += ` Ride recordings: ${recordings.fetched}.`;
        if (recordings.missing) status.textContent += ` Summary only: ${recordings.missing}.`;
        if (recordings.error) status.textContent += ` Some recordings could not be loaded. ${recordings.error} Sync again to retry.`;
        const list = element('List');
        list.replaceChildren();
        for (const [label, items] of [['New', plan.added.map(record => record.title)], ['Updated', plan.updated.map(record => record.title)], ['Skipped', plan.skipped]]) {
          for (const name of items.slice(0, 5)) {
            const row = document.createElement('li');
            row.textContent = `${label}: ${name}`;
            list.append(row);
          }
          if (items.length > 5) {
            const row = document.createElement('li');
            row.textContent = `${label}: ${items.length - 5} more`;
            list.append(row);
          }
        }
        element('Result').hidden = !list.childElementCount;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        this.setIntervalsIcuBusy(false);
      }
    },

    async listIntervalsIcuBackups() {
      return ((await VeloDB.listSettings(backupPrefix)) || []).sort((left, right) => right.createdAt - left.createdAt);
    },

    async refreshIntervalsIcuUndo() {
      const [last] = await this.listIntervalsIcuBackups();
      this._intervalsIcuLastBackup = last || null;
      element('Undo').disabled = this._intervalsIcuBusy || !last;
      element('UndoInfo').textContent = last
        ? `Last sync ${new Date(last.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} - ${last.summary}`
        : 'No sync to undo yet.';
    },

    async writeIntervalsIcuHistory(dbChanges, historyChanges = dbChanges) {
      const next = mergeHistory(this.completedWorkouts, historyChanges);
      if (!await VeloDB.applyRideChanges(dbChanges.put, dbChanges.del, { exact: true })) throw new Error('Could not save the local ride database.');
      if (!this.writeHistoryLocal(next)) throw new Error('Could not save ride history to browser storage.');
      if (window.VeloStorage?.enabled) await VeloStorage.flush();
      this.completedWorkouts = next;
    },

    intervalsIcuHistoryChanged() {
      this.afterHistoryReplaced?.();
      this.reviewTrainingBlock?.({ announce: true });
    },

    async applyIntervalsIcuSync({ activities = this._intervalsIcuPreview?.activities, newOnly = false } = {}) {
      if (window.__APEX_DEMO_MODE__ || this._intervalsIcuBusy || !activities) return false;
      const status = element('Status');
      if (this._syncBusy || this._hevySyncBusy || this.isPlaying) {
        if (!newOnly) status.textContent = 'Wait for the current ride or sync to finish.';
        return false;
      }
      this.setIntervalsIcuBusy(true);
      this._syncBusy = true;
      let backup, changed = false, success = false;
      try {
        const plan = planIntervalsIcu(activities, this.completedWorkouts, this.syncOptions());
        const put = newOnly ? plan.added : plan.put;
        if (put.length) {
          const stored = await VeloDB.getAllRides();
          if (!stored) throw new Error('Could not read the ride database for the restore point.');
          const dbById = indexById(stored), historyById = indexById(this.completedWorkouts);
          const entries = put.map(record => {
            const beforeDb = dbById.get(record.id) || null;
            const after = !record.samples?.length && beforeDb?.samples?.length ? { ...record, samples: beforeDb.samples } : record;
            return { beforeDb, before: historyById.get(record.id) || null, after };
          });
          const createdAt = Date.now();
          const summary = `${plan.added.length} new, ${newOnly ? 0 : plan.updated.length} updated`;
          const restorePoint = { key: `${backupPrefix}${createdAt}`, createdAt, summary, entries };
          if (!await VeloDB.putSetting(restorePoint)) throw new Error('Could not save a restore point. Nothing was imported.');
          backup = restorePoint;
          await this.writeIntervalsIcuHistory({ put: entries.map(entry => entry.after), del: [] });
          changed = true;
        }
        this.setIntervalsIcuRange();
        status.textContent = put.length ? `Imported ${plan.added.length} new and updated ${newOnly ? 0 : plan.updated.length} activities.` : 'No changes to import.';
        success = true;
      } catch (error) {
        status.textContent = error.message;
        if (backup) {
          try {
            await this.writeIntervalsIcuHistory(restoreChanges(backup.entries, 'beforeDb'), restoreChanges(backup.entries, 'before'));
            await VeloDB.deleteSetting(backup.key);
          } catch { status.textContent += ' History could not be restored. Check your history before retrying.'; }
        }
      } finally {
        if (changed) {
          const backups = await this.listIntervalsIcuBackups().catch(() => []);
          for (const older of backups.slice(VeloStravaSync.KEEP_BACKUPS)) await VeloDB.deleteSetting(older.key).catch(() => {});
        }
        await this.refreshIntervalsIcuUndo().catch(() => {});
        this._syncBusy = false;
        this.setIntervalsIcuBusy(false);
      }
      if (changed) this.intervalsIcuHistoryChanged();
      return success;
    },

    async undoLastIntervalsIcuSync({ confirmFirst = true } = {}) {
      if (window.__APEX_DEMO_MODE__ || this._intervalsIcuBusy || this._syncBusy || this._hevySyncBusy || this.isPlaying) return false;
      const status = element('Status');
      this.setIntervalsIcuBusy(true);
      this._syncBusy = true;
      let changes, stored, before, success = false;
      try {
        const [last] = await this.listIntervalsIcuBackups();
        if (!last || (confirmFirst && !confirm('Undo the last Intervals.icu sync? Rides changed or added since the sync are kept.'))) return false;
        const db = await VeloDB.getAllRides();
        if (!db) throw new Error('Could not read the ride database.');
        stored = indexById(db);
        before = indexById(this.completedWorkouts);
        changes = last.entries.filter(({ after }) => sameRecord(stored.get(after.id), after) && sameRecord(before.get(after.id), after));
        await this.writeIntervalsIcuHistory(restoreChanges(changes, 'beforeDb'), restoreChanges(changes, 'before'));
        if (!await VeloDB.deleteSetting(last.key)) throw new Error('Could not remove the used restore point.');
        this.setIntervalsIcuRange();
        const kept = last.entries.length - changes.length;
        status.textContent = kept ? `Undid ${changes.length} changes; kept ${kept} activities changed since the sync.` : 'Last Intervals.icu sync undone.';
        success = true;
      } catch (error) {
        status.textContent = `Undo failed: ${error.message}`;
        if (changes?.length) {
          try {
            await this.writeIntervalsIcuHistory({ put: changes.map(({ after }) => stored.get(after.id)), del: [] },
              { put: changes.map(({ after }) => before.get(after.id)), del: [] });
          } catch { status.textContent += ' Check your history before retrying.'; }
        }
      } finally {
        await this.refreshIntervalsIcuUndo().catch(() => {});
        this._syncBusy = false;
        this.setIntervalsIcuBusy(false);
      }
      if (success && changes.length) this.intervalsIcuHistoryChanged();
      return success;
    },

    scheduleIntervalsIcuAutoCheck(delay = 5500) {
      clearTimeout(this._intervalsIcuAutoTimer);
      if (window.__APEX_TEST_MODE__ || window.__APEX_DEMO_MODE__ || !preference(checkKey, true)) return;
      this._intervalsIcuAutoTimer = setTimeout(() => { this.runIntervalsIcuAutoCheck().catch(() => {}); }, delay);
    },

    async runIntervalsIcuAutoCheck() {
      const choice = this._intervalsIcuChoice;
      if (window.__APEX_DEMO_MODE__ || !preference(checkKey, true) || !validRange(choice) ||
          this._intervalsIcuAutoRunning || this._intervalsIcuBusy || this._intervalsIcuPreview) return null;
      this._intervalsIcuAutoRunning = true;
      try {
        const response = await fetch('api/intervals-icu/status', { cache: 'no-store' });
        if (!response.ok || !(await response.json()).configured || !preference(checkKey, true)) return null;
        const activities = await this.fetchIntervalsIcuRange(choice);
        if (choice !== this._intervalsIcuChoice || this._intervalsIcuBusy || this._intervalsIcuPreview || !preference(checkKey, true)) return null;
        const plan = planIntervalsIcu(activities, this.completedWorkouts, this.syncOptions());
        let pending = plan.put.length;
        if (plan.added.length && preference(autoKey, false) && !this.isPlaying && !document.querySelector('.modal-overlay.open')) {
          await this.fetchIntervalsIcuRecordings(activities, plan, { newOnly: true });
          if (choice !== this._intervalsIcuChoice || this._intervalsIcuBusy || this._intervalsIcuPreview || !preference(checkKey, true)) return null;
          if (preference(autoKey, false) && !document.querySelector('.modal-overlay.open') &&
              await this.applyIntervalsIcuSync({ activities, newOnly: true })) pending = plan.updated.length;
        }
        this.setIntervalsIcuBadge(pending);
        return plan;
      } catch {
        return null;
      } finally {
        this._intervalsIcuAutoRunning = false;
      }
    },

    setIntervalsIcuBadge(count) {
      for (const target of [element('Preview'), document.getElementById('histTab-sync'), document.querySelector('.nav-btn[data-tab="history"]')]) {
        if (!target) continue;
        let badge = target.querySelector('.intervals-icu-sync-badge');
        if (!count) { badge?.remove(); continue; }
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'sync-badge num intervals-icu-sync-badge';
          target.append(badge);
        }
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.title = `${count} change${count === 1 ? '' : 's'} waiting on Intervals.icu`;
      }
    }
  });
})();
