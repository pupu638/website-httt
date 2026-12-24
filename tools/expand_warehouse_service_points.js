const fs = require('node:fs');
const path = require('node:path');
const warehouse = require('../src/server/warehouse-store');
const taskStore = require('../src/server/task-store');

const root = path.resolve(__dirname, '..');
const oldMap = warehouse.loadCurrentMap();
if (oldMap.racks.every(rack => oldMap.service_points.filter(point => point.rack_id === rack.id).length === rack.bays)) {
  console.log('All rack bays already have service points.');
  process.exit(0);
}
const map = JSON.parse(JSON.stringify(oldMap));
const rackPoints = [];
for (const rack of map.racks) {
  const [leftId, rightId] = rack.access_nodes;
  const left = map.nodes.find(node => node.id === leftId), right = map.nodes.find(node => node.id === rightId);
  const original = map.edges.find(edge =>
    (edge.from === leftId && edge.to === rightId) || (edge.from === rightId && edge.to === leftId));
  if (!left || !right || !original) throw new Error(`${rack.id}: missing direct aisle edge or access nodes`);
  const letter = rack.id.slice(-1);
  const nodes = [];
  for (let bay = 1; bay <= rack.bays; bay++) {
    const id = `${letter}-${String(bay).padStart(2, '0')}`;
    const x = Number((Number(rack.x_m) + (bay - 0.5) * Number(rack.width_m) / rack.bays).toFixed(3));
    const node = { id, type: 'service_approach', x_m: x, y_m: left.y_m, rack_id: rack.id, bay };
    if (map.nodes.some(item => item.id === id)) throw new Error(`${id} already exists as a map node`);
    map.nodes.push(node); nodes.push(node);
    rackPoints.push({ id, type: 'pickup_dropoff', rack_id: rack.id, bay, approach_node: id });
  }
  nodes.sort((a, b) => original.from === leftId ? a.x_m - b.x_m : b.x_m - a.x_m);
  const chain = [original.from, ...nodes.map(node => node.id), original.to];
  map.edges = map.edges.filter(edge => edge.id !== original.id);
  for (let index = 0; index < chain.length - 1; index++) {
    map.edges.push({ ...original, id: `${original.id}-${String(index + 1).padStart(2, '0')}`,
      from: chain[index], to: chain[index + 1], render_arrow: (index + 1) % 3 === 0 || index === chain.length - 2 });
  }
}
const dockPoints = [];
for (const dock of map.docks) {
  const prefix = dock.id === 'DOCK-1' ? 'D1' : 'D2';
  dock.handoff_node = `${prefix}-02`;
  dock.handoff_points = [1, 2, 3].map(number => `${prefix}-${String(number).padStart(2, '0')}`);
  for (const id of dock.handoff_points) {
    if (!map.nodes.some(node => node.id === id)) throw new Error(`Missing handoff node ${id}`);
    dockPoints.push({ id, type: 'pickup_dropoff', dock_id: dock.id, approach_node: id });
  }
}
map.service_points = [...rackPoints, ...dockPoints];
const checked = warehouse.validateMap(map);
if (!checked.valid) throw new Error(checked.errors.join('\n'));
const tasksFile = path.join(root, 'data', 'tasks', 'active', 'tasks.json');
const existingTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
const nextVersion = Math.max(oldMap.version + 1, Number(map.version || 1));
const migratedTasks = existingTasks.map(task => {
  const start = taskStore.location(checked.map, task.start_point), end = taskStore.location(checked.map, task.destination);
  if (!start || !end || !(Number(task.weight_kg) > 0)) throw new Error(`${task.task_id}: missing location or weight`);
  return { ...task, start_node_id: start.node_id, start_x_m: start.x_m, start_y_m: start.y_m,
    destination_node_id: end.node_id, destination_x_m: end.x_m, destination_y_m: end.y_m,
    map_id: map.map_id, map_version: nextVersion, loading_seconds: 10, unloading_seconds: 10,
    handling_minutes: 20 / 60 };
});
const historyDir = path.join(root, 'data', 'tasks', 'history');
fs.mkdirSync(historyDir, { recursive: true });
fs.copyFileSync(tasksFile, path.join(historyDir, `tasks-v${oldMap.version}-before-service-points.json`));
const saved = warehouse.saveMap(checked.map);
if (!saved.valid || saved.map.version !== nextVersion) throw new Error('Map save/version failed');
taskStore.saveTasks(migratedTasks);
console.log(JSON.stringify({ map_version: saved.map.version, rack_points: rackPoints.length,
  dock_points: dockPoints.length, nodes: saved.map.nodes.length, edges: saved.map.edges.length,
  tasks_migrated: migratedTasks.length }));
