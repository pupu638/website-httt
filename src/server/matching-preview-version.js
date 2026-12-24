const crypto = require('node:crypto');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function fingerprint({ map, agvs, tasks, states, snapshot }) {
  const payload = {
    map,
    run: { run_id: snapshot.run_id, dispatch_revision: snapshot.dispatch_revision,
      sample_elapsed_s: snapshot.sample_elapsed_s },
    agvs: [...agvs].sort((a, b) => a.agv_id.localeCompare(b.agv_id)),
    tasks: [...tasks].sort((a, b) => a.task_id.localeCompare(b.task_id)),
    states: [...states].sort((a, b) => a.agv_id.localeCompare(b.agv_id)).map(({ data_age_s, ...state }) => state)
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}

module.exports = { fingerprint };
