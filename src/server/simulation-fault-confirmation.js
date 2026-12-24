const { inspectPosition } = require('./alert-position');

function confirmedBatteryFault(state, map, agvs) {
  if (state.scenario !== 'battery_depleted' || !state.history_run_id || state.feed.sample_elapsed_s < (state.feed.fault_at_s ?? 40)) return null;
  const row = state.agvs.find(item => item.agv_id === 'AGV-02');
  if (!row || row.fault_code !== 'BATTERY_DEPLETED' || row.battery_soc_pct !== 0 ||
      row.operating_state !== 'fault' || row.speed_mps !== 0 || row.connection?.status !== 'online' ||
      row.map_id !== map.map_id || row.map_version !== map.version ||
      !Number.isFinite(row.x_m) || !Number.isFinite(row.y_m) ||
      row.x_m < 0 || row.y_m < 0 || row.x_m > map.coordinate_system.width_m ||
      row.y_m > map.coordinate_system.height_m ||
      !map.edges.some(edge => edge.id === row.current_edge_id && edge.enabled !== false) ||
      !state.traffic.blocked_edges.includes(row.current_edge_id)) return null;
  const agv = agvs.find(item => item.agv_id === row.agv_id);
  if (!agv || !inspectPosition({ row, agv, map }).valid) return null;
  return row;
}
function confirmedCargoDrop(state, map, agvs, previous) {
  if (state.scenario !== 'cargo_dropped' || !state.history_run_id || !previous) return null;
  const row = state.agvs.find(item => item.agv_id === previous.agv_id);
  if (!row || row.fault_code !== 'CARGO_DROPPED' || !row.task_id || row.task_id !== previous.task_id ||
      row.operating_state !== 'fault' || row.speed_mps !== 0 || row.connection?.status !== 'online' ||
      row.task_phase !== 'to_dropoff' || row.load_state !== 'empty' || row.payload_kg !== 0 ||
      previous.task_phase !== 'to_dropoff' || previous.load_state !== 'loaded' || previous.fault_code ||
      !Number.isFinite(previous.payload_kg) || previous.payload_kg <= 0 ||
      row.elapsed_s - previous.elapsed_s !== state.feed.interval_s ||
      !Number.isFinite(row.x_m) || !Number.isFinite(row.y_m) ||
      row.map_id !== map.map_id || row.map_version !== map.version ||
      !state.traffic.blocked_edges.includes(row.current_edge_id) ||
      !map.edges.some(edge => edge.id === row.current_edge_id && edge.enabled !== false)) return null;
  const agv = agvs.find(item => item.agv_id === row.agv_id);
  if (!agv || !inspectPosition({ row, agv, map }).valid) return null;
  return row;
}
module.exports = { confirmedBatteryFault, confirmedCargoDrop };
