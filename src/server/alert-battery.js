const warehouse = require('./warehouse-store');
const battery = require('./battery-model');
const { UNLOAD_SECONDS } = require('./task-timing');

const zero = { distance_m: 0, estimated_time_s: 0, estimated_energy_wh: 0 };

function withReportedRemainder(route, row, agv, payloadKg) {
  if (!route.ok || row.route_remaining_m == null) return route;
  const distance = Number(row.route_remaining_m);
  if (!Number.isFinite(distance) || distance < 0) return route;
  const ratio = Math.max(0, Math.min(1, payloadKg / Number(agv.max_payload_kg || 1)));
  const whPerM = Number(agv.energy_consumption_empty_wh_per_m) + ratio *
    (Number(agv.energy_consumption_loaded_wh_per_m) - Number(agv.energy_consumption_empty_wh_per_m));
  const eta = Number(row.route_eta_s);
  return { ...route, distance_m: Math.max(route.distance_m, distance),
    estimated_energy_wh: Math.max(route.estimated_energy_wh, distance * whPerM),
    estimated_time_s: row.route_eta_s == null || !Number.isFinite(eta)
      ? route.estimated_time_s : Math.max(route.estimated_time_s, eta) };
}

function estimateRemainingTrip({ row, agv, task, map }) {
  if (!['to_pickup', 'to_dropoff', 'to_charger'].includes(row.task_phase)) return null;
  if (row.task_phase !== 'to_charger' && !task) return null;
  if (task && (task.map_id && task.map_id !== map.map_id || task.map_version != null &&
    Number(task.map_version) !== Number(map.version))) return null;
  const charger = (map.stations || []).find(station => station.id === agv.charging_station_id);
  if (!charger || row.task_phase !== 'to_charger' && !Number.isFinite(Number(task.weight_kg))) return null;
  const position = { current_node_id: row.current_node_id, current_edge_id: row.current_edge_id,
    edge_progress: row.edge_progress };
  let empty = zero, loaded = zero, returnRoute = null, loadingS = 0, unloadingS = 0;
  if (row.task_phase === 'to_pickup') {
    empty = warehouse.estimateRouteFromPosition(map, { ...position, to: task.start_node_id, payload_kg: 0 }, agv);
    empty = withReportedRemainder(empty, row, agv, 0);
    loaded = warehouse.estimateRoute(map, { from: task.start_node_id,
      to: task.destination_node_id, payload_kg: Number(task.weight_kg) }, agv);
    returnRoute = warehouse.estimateRoute(map, { from: task.destination_node_id,
      to: charger.node_id, payload_kg: 0 }, agv);
    loadingS = task.loading_seconds ?? 10;
    unloadingS = task.unloading_seconds ?? UNLOAD_SECONDS;
  } else if (row.task_phase === 'to_dropoff') {
    const carriedKg = Math.max(Number(row.payload_kg || 0), Number(task.weight_kg));
    loaded = warehouse.estimateRouteFromPosition(map, { ...position, to: task.destination_node_id,
      payload_kg: carriedKg }, agv);
    loaded = withReportedRemainder(loaded, row, agv, carriedKg);
    returnRoute = warehouse.estimateRoute(map, { from: task.destination_node_id,
      to: charger.node_id, payload_kg: 0 }, agv);
    unloadingS = task.unloading_seconds ?? UNLOAD_SECONDS;
  } else {
    empty = warehouse.estimateRouteFromPosition(map, { ...position, to: charger.node_id, payload_kg: 0 }, agv);
    empty = withReportedRemainder(empty, row, agv, 0);
  }
  if ((empty !== zero && !empty.ok) || (loaded !== zero && !loaded.ok) ||
    (returnRoute && !returnRoute.ok)) return null;
  const trip = battery.estimateTrip({ agv, empty, loaded, returnRoute,
    socPct: row.battery_soc_pct, loadingS, unloadingS });
  if (!trip.ok) return null;
  return { ...trip, distance_m: empty.distance_m + loaded.distance_m + (returnRoute?.distance_m || 0) };
}

module.exports = { estimateRemainingTrip };
