const DEMO_PASSWORD = require('./support/demo-password');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const XLSX = require('xlsx');
const { createPlanner } = require('../src/server/sim-planner');
const { createSandbox } = require('../src/server/scenario-sandbox');
const map = require('../src/server/warehouse-store').loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);
const TEN = [['A-01','D1-01',100],['B-04','D2-01',120],['C-02','D1-02',80],['D-03','D2-02',150],
  ['E-01','D1-03',50],['A-05','D2-03',60],['E-05','D2-01',90],['B-02','D1-01',70],['C-06','D2-02',110],['D-06','D1-02',130]];
const rows = TEN.map(([start_point,destination,weight_kg],i)=>({task_id:`DEMO-${i+1}`,start_point,destination,weight_kg,
  deadline_at:new Date(Date.now()+86400000).toISOString()}));

test('xóa nhiệm vụ → import 10 → ghép 5 xe → chạy đủ 10 nhiệm vụ và về trạm', () => {
  let now=0;
  const planner=createPlanner(),sandbox=createSandbox({map,agvs,owner:'one',now:()=>now});
  sandbox.control('clear_tasks');
  planner.load('one',{rows,file_name:'demo-10.xlsx'},map,agvs);
  const plan=planner.match('one',map,agvs);
  assert.equal(plan.result.pairs.length,5);assert.equal(plan.result.queue.length,5);
  assert.equal(plan.result.assignments.length,10);assert.equal(plan.result.waiting.length,0);
  const ready=sandbox.usePlan(plan);
  assert.equal(ready.scenario,'basic');assert.equal(ready.sim_tasks.length,10);
  assert.ok(!ready.tasks_cleared);assert.equal(ready.feed.sample_elapsed_s,0);
  for(const pair of plan.result.pairs)assert.equal(ready.sim_tasks.find(task=>task.task_id===pair.task_id).agv_id,pair.agv_id);
  assert.equal(ready.sim_tasks.filter(task=>task.status==='reserved').length,5);
  sandbox.control('start');now=100000;const moving=sandbox.current();
  assert.ok(moving.agvs.some(row=>row.speed_mps>0));assert.equal(moving.motor_fault,null);
  assert.ok(moving.agvs.every(row=>!row.task_id||row.task_id.startsWith('DEMO-')));
  assert.throws(()=>sandbox.usePlan(plan),{status:409});
  sandbox.control('pause');now+=100000;assert.equal(sandbox.current().feed.sample_elapsed_s,100);
  sandbox.control('speed',32);sandbox.control('start');now+=100000;
  const end=sandbox.current();assert.equal(end.feed.mode,'finished');
  assert.ok(end.sim_tasks.every(task=>task.status==='completed'),JSON.stringify(end.sim_tasks));
  for(const row of end.agvs){const config=agvs.find(a=>a.agv_id===row.agv_id);
    assert.equal(row.current_node_id,map.stations.find(s=>s.id===config.charging_station_id).node_id);}
  const reset=sandbox.control('reset');assert.equal(reset.sim_tasks.length,10);assert.equal(reset.feed.sample_elapsed_s,0);
  assert.equal(reset.imported_plan.file_name,'demo-10.xlsx');
  const other=createSandbox({map,agvs,owner:'two'});assert.ok(!other.current().imported_plan);
  sandbox.preparePlan();assert.equal(sandbox.current().sim_tasks.length,0);
  assert.throws(()=>sandbox.control('start'),{status:409});
});

test('API import/ghép nạp vào đúng phiên, cập nhật tuyến và không ghi nhiệm vụ thật', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agv-import-run-'));
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const env={...process.env,PORT:String(port)};
  for(const [key,name]of Object.entries({AGV_TASKS_FILE:'tasks.json',AGV_DISPATCH_FILE:'dispatches.json',AGV_ACCOUNTS_FILE:'accounts.json',
    AGV_ACTIVITY_FILE:'activity.jsonl',AGV_INCIDENT_FILE:'incidents.json',AGV_ALERTS_FILE:'alerts.json',AGV_SIMULATION_HISTORY_FILE:'history.jsonl'}))env[key]=path.join(dir,name);
  fs.writeFileSync(env.AGV_TASKS_FILE,'[]');fs.writeFileSync(env.AGV_DISPATCH_FILE,'{"revision":0,"records":[]}');
  const child=spawn(process.execPath,['src/server/server.js'],{cwd:path.resolve(__dirname,'..'),env,stdio:'ignore',windowsHide:true});
  t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}
    const target=path.resolve(dir),base=path.resolve(os.tmpdir())+path.sep;
    if(target.startsWith(base)&&path.basename(target).startsWith('agv-import-run-'))fs.rmSync(target,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${port}`;let token;
  for(let i=0;i<100;i++){try{if((await fetch(base)).ok)break;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}
  const api=async(url,body)=>{const response=await fetch(base+url,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',
    ...(token?{Authorization:`Bearer ${token}`}:{})},body:body&&JSON.stringify(body)});
    return {status:response.status,data:await response.json()};};
  token=(await api('/api/login',{username:'phuong',password:DEMO_PASSWORD})).data.token;assert.ok(token);
  assert.equal((await api('/api/sandbox/control',{action:'clear_tasks'})).status,200);
  const imported=await api('/api/sandbox/plan/import',{rows,file_name:'demo.xlsx'});assert.equal(imported.status,200);
  assert.equal(imported.data.snapshot.imported_plan.approval_pending,true);
  assert.equal(imported.data.result.assignments.length,10);
  assert.equal(imported.data.snapshot.feed.mode,'paused');
  assert.equal((await api('/api/sandbox/control',{action:'start'})).status,409);
  assert.equal((await api('/api/sandbox/plan/approve',{revision:'stale'})).status,409);
  const matched=await api('/api/sandbox/plan/match',{});assert.equal(matched.status,200,JSON.stringify(matched.data));
  assert.equal(matched.data.snapshot.sim_tasks.length,10);assert.equal(matched.data.snapshot.feed.mode,'paused');
  await api('/api/sandbox/control',{action:'speed',speed:32});
  assert.equal((await api('/api/sandbox/control',{action:'start'})).status,409);
  const started=await api('/api/sandbox/plan/approve',{revision:matched.data.revision});assert.equal(started.status,200);
  assert.equal(started.data.snapshot.feed.mode,'running');
  const duplicate=await api('/api/sandbox/plan/approve',{revision:matched.data.revision});assert.equal(duplicate.status,200);
  assert.equal(duplicate.data.snapshot.history_run_id,started.data.snapshot.history_run_id);
  await new Promise(resolve=>setTimeout(resolve,800));
  const moving=(await api('/api/sandbox/state')).data;
  assert.ok(moving.agvs.some(row=>row.speed_mps>0));assert.equal(moving.motor_fault,null);
  assert.ok(moving.routes.length);assert.ok(moving.agvs.some(row=>row.task_id?.startsWith('DEMO-')));
  assert.equal((await api('/api/sandbox/plan/import',{rows,file_name:'other.xlsx'})).status,409);
  assert.equal(fs.readFileSync(env.AGV_TASKS_FILE,'utf8'),'[]');
  assert.deepEqual(JSON.parse(fs.readFileSync(env.AGV_DISPATCH_FILE,'utf8')).records,[]);
  await api('/api/sandbox/control',{action:'pause'});
  const cleared=await api('/api/sandbox/plan/clear',{});assert.equal(cleared.status,200);
  assert.equal(cleared.data.snapshot.sim_tasks.length,0);
});

test('file demo thực: tự xếp đủ 10 việc trước duyệt; duyệt chạy đúng xe và nối việc ngay tại điểm giao', () => {
  const workbook=XLSX.readFile(path.resolve(__dirname,'../uploads/tasks/demo-10-nhiem-vu.xlsx'));
  const fileRows=XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
  const planner=createPlanner();
  const plan=planner.load('actual-file',{rows:fileRows,file_name:'demo-10-nhiem-vu.xlsx'},map,agvs);
  assert.equal(plan.result.assignments.length,10);
  assert.ok(plan.result.assignments.every(item=>item.agv_id&&item.order));
  let now=0;
  const sandbox=createSandbox({map,agvs,owner:'actual-file',now:()=>now});
  const ready=sandbox.usePlan(plan,{requiresApproval:true});
  const positions=state=>state.agvs.map(row=>[row.agv_id,row.x_m,row.y_m]);
  const initial=positions(ready);now=60000;
  assert.deepEqual(positions(sandbox.current()),initial);assert.equal(sandbox.current().feed.sample_elapsed_s,0);
  assert.throws(()=>sandbox.control('start'),{status:409});
  assert.throws(()=>sandbox.approvePlan('stale'),{status:409});
  sandbox.approvePlan(plan.revision);
  const events=new Map(),chained=new Set();let end;
  for(let s=0;s<=2000;s+=2){now=60000+s*1000;end=sandbox.current();
    for(const event of end.events){events.set(event.event_id,event);
      const reservation=plan.result.assignments.find(item=>item.task_id===event.task_id&&item.reserved);
      if(event.event_type==='task_assigned'&&reservation&&event.elapsed_s===end.feed.sample_elapsed_s){
        const row=end.agvs.find(item=>item.agv_id===reservation.agv_id);
        const previous=plan.tasks.find(item=>item.task_id===reservation.after_task_id);
        const dock=map.nodes.find(item=>item.id===previous.destination_node_id);
        assert.ok(Math.hypot(row.x_m-dock.x_m,row.y_m-dock.y_m)<.001,'nối việc từ điểm giao, không quay về trạm');
        chained.add(reservation.task_id);
      }}
    if(end.feed.mode==='finished')break;
  }
  assert.ok(end.sim_tasks.every(task=>task.status==='completed'));
  assert.equal(chained.size,5);
  for(const assignment of plan.result.assignments){
    assert.equal(end.sim_tasks.find(task=>task.task_id===assignment.task_id).agv_id,assignment.agv_id,'thực hiện đúng phân công đã duyệt');
    if(assignment.after_task_id){
      const assigned=[...events.values()].find(event=>event.event_type==='task_assigned'&&event.task_id===assignment.task_id);
      const done=[...events.values()].find(event=>event.event_type==='task_completed'&&event.task_id===assignment.after_task_id);
      assert.ok(assigned.elapsed_s>=done.elapsed_s&&assigned.elapsed_s-done.elapsed_s<=2);
    }
  }
});
