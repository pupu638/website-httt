// Các task dựng sẵn trong dataset mô phỏng không nằm trong kho task người dùng.
// Suy ra điểm lấy/giao và khối lượng từ chính telemetry của cùng phiên để tính pin.
const cache = new WeakMap();

function fromDataset(data) {
  if (!Array.isArray(data?.telemetry)) return [];
  if (cache.has(data.telemetry)) return cache.get(data.telemetry);
  const byId = new Map();
  for (const row of data.telemetry) {
    if (!row.task_id) continue;
    let task = byId.get(row.task_id);
    if (!task) {
      task = { task_id: row.task_id, map_id: row.map_id, map_version: row.map_version,
        start_node_id: null, destination_node_id: null, weight_kg: 0 };
      byId.set(row.task_id, task);
    }
    if (row.task_phase === 'to_pickup' && row.destination_node_id)
      task.start_node_id = row.destination_node_id;
    if (row.task_phase === 'loading' && row.current_node_id)
      task.start_node_id = row.current_node_id;
    if (row.task_phase === 'to_dropoff' && row.destination_node_id)
      task.destination_node_id = row.destination_node_id;
    if (row.task_phase === 'unloading' && row.current_node_id)
      task.destination_node_id = row.current_node_id;
    if (Number(row.payload_kg) > task.weight_kg) task.weight_kg = Number(row.payload_kg);
  }
  const tasks = [...byId.values()].filter(task => task.destination_node_id && task.weight_kg > 0);
  cache.set(data.telemetry, tasks);
  return tasks;
}

module.exports = { fromDataset };
