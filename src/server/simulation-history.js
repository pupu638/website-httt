// Lịch sử MÔ PHỎNG, tách hẳn khỏi lịch sử thực tế (activity.jsonl).
// Mỗi bản ghi gắn với một phiên mô phỏng (session_id) và chủ phiên (owner):
// phiên nào, AGV nào, nhiệm vụ nào được ghép với AGV nào, lộ trình/quãng đường, cảnh báo và sự cố.
const path = require('node:path');
const { createActivityLog } = require('./activity-log');

const FILE = process.env.AGV_SIMULATION_HISTORY_FILE || path.join(
  path.dirname(process.env.AGV_ACTIVITY_FILE || path.resolve(__dirname, '../../data/history/activity.jsonl')),
  'simulation-history.jsonl');

const CATEGORIES = {
  session: 'Phiên mô phỏng',
  matching: 'Ghép AGV – nhiệm vụ',
  route: 'Lộ trình & quãng đường',
  position: 'Vị trí AGV',
  event: 'Sự kiện nhiệm vụ',
  alert: 'Cảnh báo',
  incident: 'Sự cố'
};

function createSimulationHistory({ file = FILE, now } = {}) {
  const log = createActivityLog({ file, categories: CATEGORIES, ...(now ? { now } : {}) });
  let recordedCargoSteps;

  function recordCargoIncident(incident, latestEntry) {
    recordedCargoSteps ||= new Set(log.entriesOf(row => row.category === 'incident' && row.details?.incident_step_id)
      .map(row => row.details.incident_step_id));
    const summaries = { auto_confirm: 'Dữ liệu xác nhận rớt hàng', inspect: 'Kiểm tra cơ cấu giữ hàng',
      confirm_zone: 'Xác nhận vùng an toàn', cargo_recovered: 'Ghi nhận thu hồi và dọn mặt đường',
      cargo_recovery_progress: 'Cập nhật thu hồi hàng khi đường còn vật cản',
      start_repair: 'Bắt đầu sửa cơ cấu giữ hàng', finish_repair: 'Thử cơ cấu giữ hàng sau sửa',
      close: 'Đóng sự cố và mở lại đường', task_disposition: 'Quyết định với nhiệm vụ',
      supplement: 'Bổ sung hiện trường', photo: 'Thêm ảnh hiện trường', scene_report: 'Gửi biên bản hiện trường' };
    const steps = incident.history || [];
    const extraIndex = latestEntry ? steps.findLastIndex(step => step.action === latestEntry.action) : -1;
    for (const [index, step] of steps.entries()) {
      const key = `${incident.id}:${index}`;
      if (recordedCargoSteps.has(key)) continue;
      const extra = index === extraIndex ? latestEntry : null;
      const evidence = step.action === 'auto_confirm' ? { cargo_drop_confirmation: incident.cargo_drop_confirmation,
        alert_ids: incident.alert_ids, sample_elapsed_s: incident.cargo_drop_confirmation?.elapsed_s } : {};
      const saved = log.record({ category: 'incident', action: step.action, session_id: incident.session_id,
        owner: incident.reporter, agv_id: incident.agv_id, task_id: incident.task_id, actor: step.actor,
        actor_role: extra?.actor_role || step.actor_role || (step.actor === 'system' ? 'simulation' : null),
        summary: extra?.summary || `${incident.id}: ${step.task?.state || summaries[step.action] || step.action}`,
        details: { ...step, ...evidence, ...extra?.details, scenario: 'cargo_dropped', fault_code: incident.fault_code,
          edge_id: incident.edge_id, incident_id: incident.id, incident_step_id: key, history_run_id: incident.history_run_id } });
      if (!saved) return false;
      recordedCargoSteps.add(key);
    }
    return true;
  }

  // Tóm tắt từng phiên từ chính các bản ghi: AGV nào, task nào ghép với AGV nào, số cảnh báo, sự cố.
  function sessions({ owner } = {}) {
    const byId = new Map();
    for (const entry of log.entriesOf(item => item.session_id && (!owner || item.owner === owner))) {
      let session = byId.get(entry.session_id);
      if (!session) {
        session = { session_id: entry.session_id, owner: entry.owner, started_at: entry.at, last_at: entry.at,
          scenarios: [], agvs: [], matches: [], alerts: 0, incidents: [], entries: 0 };
        byId.set(entry.session_id, session);
      }
      session.entries++; session.last_at = entry.at;
      const details = entry.details || {};
      if (entry.category === 'session' && entry.action === 'started') {
        if (!session.scenarios.includes(details.scenario)) session.scenarios.push(details.scenario);
        for (const agv of details.agvs || []) if (!session.agvs.includes(agv.agv_id)) session.agvs.push(agv.agv_id);
      }
      if (entry.category === 'matching' && entry.action === 'matched')
        session.matches.push({ task_id: entry.task_id, agv_id: entry.agv_id, scenario: details.scenario });
      if (entry.category === 'alert' && entry.action === 'opened') session.alerts++;
      if (entry.category === 'incident' && details.incident_id && !session.incidents.includes(details.incident_id))
        session.incidents.push(details.incident_id);
    }
    return [...byId.values()].sort((a, b) => b.last_at.localeCompare(a.last_at));
  }

  function runs({ owner, session_id } = {}) {
    const result = new Map();
    for (const entry of log.entriesOf(item => (!owner || item.owner === owner) &&
      (!session_id || item.session_id === session_id))) {
      const run = entry.details?.history_run_id;
      if (!run) continue;
      if (!result.has(run)) result.set(run, { id: run, session_id: entry.session_id,
        owner: entry.owner, started_at: entry.at, scenario: entry.details.scenario || '',
        scenario_name: entry.details.scenario_name || '' });
    }
    return [...result.values()].reverse();
  }
  function latestCheckpoint({ owner, session_id } = {}) {
    const latest = log.entriesOf(row => (!owner || row.owner === owner) &&
      (!session_id || row.session_id === session_id) && row.category === 'session' &&
      ['scenario_loaded', 'reset', 'checkpoint'].includes(row.action)).at(-1);
    return latest?.action === 'checkpoint' ? latest : null;
  }
  return { ...log, sessions, runs, latestCheckpoint, recordCargoIncident };
}

module.exports = { CATEGORIES, createSimulationHistory, log: createSimulationHistory() };
