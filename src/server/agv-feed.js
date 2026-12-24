// Bộ giả lập đóng vai "bộ điều khiển AGV": đọc mẫu telemetry mới nhất từ đồng hồ mô phỏng
// và đẩy vào hub D5 như thể là bản tin thật (mỗi AGV một bản tin / 2 giây).
// Khi có AGV thật, chỉ cần dùng POST /api/agv/telemetry và bỏ feeder này.
function createFeeder({ hub, runtime, loadMap, loadAgvs, now = () => Date.now() }) {
  let epoch = 0;
  let lastSampleS = -1;
  let lastRunId = null;
  let fed = new Set();
  let dataCache = { source: null, routes: new Map() };

  function routeIndex(data) {
    if (dataCache.source !== data.route_steps) {
      const routes = new Map();
      for (const step of data.route_steps) {
        const list = routes.get(step.route_id) || [];
        list.push(step); routes.set(step.route_id, list);
      }
      for (const steps of routes.values()) steps.sort((a, b) => a.step_order - b.step_order);
      dataCache = { source: data.route_steps, routes };
    }
    return dataCache.routes;
  }

  // Idempotent: gọi bao nhiêu lần cũng được; chỉ mẫu mới (hoặc mẫu được hiệu chỉnh) mới vào hub.
  function sync(snapshot, data) {
    const map = loadMap(), agvs = loadAgvs();
    snapshot = snapshot || runtime.current(map, agvs);
    data = data || runtime.playbackData(map, agvs);
    if (snapshot.run_id !== lastRunId || snapshot.sample_elapsed_s < lastSampleS) epoch += 1;
    lastRunId = snapshot.run_id; lastSampleS = snapshot.sample_elapsed_s;
    const at = now();
    const fleet = new Set(snapshot.agvs.map(row => row.agv_id));
    for (const id of fed) if (!fleet.has(id)) hub.forget(id);
    fed = fleet;
    const lost = new Set();
    for (const row of snapshot.agvs) {
      if (row.link_status === 'lost') { lost.add(row.agv_id); continue; }
      hub.ingest({ ...row, epoch, data_revision: snapshot.dispatch_revision ?? 0 }, { now: at });
    }
    const routes = routeIndex(data);
    for (const row of snapshot.agvs) {
      if (lost.has(row.agv_id) || !row.route_id || hub.hasRoute(row.route_id)) continue;
      const steps = routes.get(row.route_id);
      if (!steps) continue;
      hub.ingestRoute({ route_id: row.route_id, agv_id: row.agv_id, route_version: row.route_version,
        task_id: steps[0].task_id, leg: steps[0].leg, planned_at: steps[0].planned_at, steps });
    }
    for (const event of data.events) {
      if (event.elapsed_s > snapshot.sample_elapsed_s) break;
      if (!lost.has(event.agv_id) && !hub.hasEvent(event.event_id)) hub.ingestEvent(event);
    }
    hub.setFeed({ mode: snapshot.mode, run_id: snapshot.run_id, map_id: snapshot.map_id, map_version: snapshot.map_version,
      sample_elapsed_s: snapshot.sample_elapsed_s, elapsed_ms: snapshot.elapsed_ms, speed: snapshot.speed ?? 1, duration_s: snapshot.duration_s,
      interval_s: snapshot.interval_s, dispatch_revision: snapshot.dispatch_revision ?? 0, source: 'simulation' },
    { missingAgvs: lost, now: at });
    return snapshot;
  }

  return { sync };
}

module.exports = { createFeeder };
