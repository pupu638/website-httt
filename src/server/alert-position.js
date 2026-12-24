const { vehiclePolygon } = require('./alert-geometry');

function segmentDistance(point, a, b) {
  const dx = b.x_m - a.x_m, dy = b.y_m - a.y_m;
  const lengthSquared = dx * dx + dy * dy;
  const ratio = lengthSquared ? Math.max(0, Math.min(1,
    ((point.x_m - a.x_m) * dx + (point.y_m - a.y_m) * dy) / lengthSquared)) : 0;
  return Math.hypot(point.x_m - a.x_m - ratio * dx, point.y_m - a.y_m - ratio * dy);
}

function inspectPosition({ row, agv, map, previous, seconds }) {
  const reasons = [];
  const width = Number(map.coordinate_system?.width_m), height = Number(map.coordinate_system?.height_m);
  if (!vehiclePolygon(row, agv)) reasons.push('Thiếu tọa độ, hướng hoặc kích thước xe hợp lệ.');
  if (Number.isFinite(width) && Number.isFinite(height) &&
    (row.x_m < 0 || row.y_m < 0 || row.x_m > width || row.y_m > height))
    reasons.push('Tọa độ nằm ngoài phạm vi bản đồ D3.');
  if (row.map_id && row.map_id !== map.map_id || row.map_version != null &&
    Number(row.map_version) !== Number(map.version)) reasons.push('Phiên bản bản đồ trong telemetry không khớp D3.');

  const nodes = new Map((map.nodes || []).map(node => [node.id, node]));
  if (row.current_node_id && !nodes.has(row.current_node_id)) reasons.push('Node hiện tại không có trong D3.');
  if (row.current_node_id && !row.current_edge_id && nodes.has(row.current_node_id)) {
    const node = nodes.get(row.current_node_id);
    const tolerance = Math.max(Number(agv.width_m || 0), Number(agv.length_m || 0)) / 2 +
      Number(agv.position_accuracy_m || 0) + 0.5;
    if (Math.hypot(row.x_m - node.x_m, row.y_m - node.y_m) > tolerance)
      reasons.push(`Tọa độ không khớp node ${node.id}.`);
  }
  if (row.current_edge_id) {
    const edge = (map.edges || []).find(item => item.id === row.current_edge_id && item.enabled !== false);
    if (!edge || !nodes.has(edge.from) || !nodes.has(edge.to)) reasons.push('Cạnh đường hiện tại không hợp lệ trên D3.');
    else {
      const distance = segmentDistance(row, nodes.get(edge.from), nodes.get(edge.to));
      const tolerance = Number(edge.width_m) / 2 + Number(agv.position_accuracy_m || 0) + 0.5;
      if (distance > tolerance) reasons.push(`Tọa độ lệch ${distance.toFixed(2)} m khỏi cạnh ${edge.id}.`);
      if (row.edge_progress != null) {
        const progress = Number(row.edge_progress);
        if (!Number.isFinite(progress) || progress < 0 || progress > 1)
          reasons.push('Tiến độ trên cạnh đường không hợp lệ.');
        else {
          const from = nodes.get(edge.from), to = nodes.get(edge.to);
          const expected = { x_m: from.x_m + progress * (to.x_m - from.x_m),
            y_m: from.y_m + progress * (to.y_m - from.y_m) };
          if (Math.hypot(row.x_m - expected.x_m, row.y_m - expected.y_m) > tolerance)
            reasons.push(`Tọa độ không khớp tiến độ trên cạnh ${edge.id}.`);
        }
      }
    }
  }
  if (previous && Number.isFinite(seconds) && seconds > previous.seconds) {
    const elapsed = seconds - previous.seconds;
    const traveled = Math.hypot(row.x_m - previous.x_m, row.y_m - previous.y_m);
    const maximum = Number(agv.max_speed_mps) * elapsed +
      2 * Number(agv.position_accuracy_m || 0) + 0.5;
    if (Number.isFinite(maximum) && traveled > maximum)
      reasons.push(`Vị trí nhảy ${traveled.toFixed(2)} m trong ${elapsed.toFixed(1)} giây, vượt giới hạn ${maximum.toFixed(2)} m.`);
  }
  return { valid: reasons.length === 0, reasons };
}

module.exports = { inspectPosition };
