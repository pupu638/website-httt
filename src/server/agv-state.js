function fromTelemetry(row) {
  const operating = String(row.operating_state || '').toLowerCase();
  const hasTask = Boolean(row.task_id);
  const status = operating === 'idle' && !hasTask ? 'idle'
    : operating === 'charging' ? 'charging'
      : operating === 'fault' ? 'fault'
        : operating === 'maintenance' ? 'maintenance'
          : operating === 'paused' ? 'paused'
            : operating === 'working' || hasTask ? 'busy' : 'unknown';
  return {
    agv_id: row.agv_id, status, task_id: row.task_id || null,
    current_node_id: row.current_edge_id ? null : row.current_node_id || null,
    current_edge_id: row.current_edge_id || null, edge_progress: row.edge_progress,
    battery_pct: row.battery_soc_pct,
  };
}

module.exports = { fromTelemetry };
