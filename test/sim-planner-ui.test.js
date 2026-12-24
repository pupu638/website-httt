const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('ghép danh sách tự nhập cập nhật ngay phiên mô phỏng thay vì chỉ vẽ bảng kết quả', async () => {
  const node = () => ({ dataset: {}, textContent: '', disabled: false, children: [],
    append(...items) { this.children.push(...items); }, prepend() {}, replaceChildren(...items) { this.children = items; },
    addEventListener(type, handler) { this[type] = handler; },
    createTHead() { return { insertRow: node }; }, createTBody() { return { insertRow: node }; }, insertCell: node });
  const elements = new Map();
  const get = selector => { if (!elements.has(selector)) elements.set(selector, node()); return elements.get(selector); };
  const section = node();section.querySelector = get;
  section.querySelectorAll = () => ['import','match','clear','approve'].map(action => get(`[data-plan="${action}"]`));
  const applied = [], requests = [];
  const snapshot = { scenario: 'basic', tasks_cleared: false, feed: { mode: 'paused', sample_elapsed_s: 0 }, sim_tasks: [{ task_id:'DEMO-01' }] };
  const plan = { file_name:'demo.xlsx', revision:'plan-1', tasks:[{ task_id:'DEMO-01',start_point:'A-01',destination:'D1-01',weight_kg:100 },
    { task_id:'DEMO-02',start_point:'B-01',destination:'D1-02',weight_kg:50 }],
    fleet:[{agv_id:'AGV-01',battery_pct:82}],result:{pairs:[{task_id:'DEMO-01',agv_id:'AGV-01'}],waiting:[],assignments:[
      {task_id:'DEMO-01',agv_id:'AGV-01',order:1},{task_id:'DEMO-02',agv_id:'AGV-01',order:2,after_task_id:'DEMO-01',reserved:true}]} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../src/client/scripts/sim-planner.js'),'utf8'), {
    document:{querySelector:get,createElement:tag=>tag==='section'?section:node()},
    sessionStorage:{getItem:key=>key==='agvSessionUser'?JSON.stringify({role:'admin'}):'test'},
    window:{SandboxPlayback:{applySnapshot:value=>applied.push(value)}},
    fetch:async(url,options)=>{requests.push([url,options.method]);
      if(options.method==='POST')assert.equal(JSON.parse(options.body).revision,'plan-1');
      return {ok:true,json:async()=>options.method==='POST'?{...plan,approved:true,snapshot}:plan};}
  });
  get('button[data-sim-tab="tasks"]').click();
  for(let i=0;i<10;i++)await Promise.resolve();
  assert.equal(get('[data-plan="approve"]').disabled,false);
  const parts=get('.sim-plan-result').children;
  assert.match(parts[0].textContent,/đã xếp 2\/2 nhiệm vụ \(1 chạy trước, 1 gối đầu\)/);
  section.click({target:{closest:()=>({dataset:{plan:'approve'}})}});
  for(let i=0;i<10;i++)await Promise.resolve();
  assert.deepEqual(requests,[['/api/sandbox/plan','GET'],['/api/sandbox/plan/approve','POST']]);
  assert.equal(applied.length,1);assert.equal(applied[0],snapshot);
  assert.match(get('.sim-plan-message').textContent,/Đã duyệt kế hoạch/);
  assert.equal(get('[data-plan="match"]').disabled,false);
  assert.equal(get('[data-plan="approve"]').disabled,true);
});
