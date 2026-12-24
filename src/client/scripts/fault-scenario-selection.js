(function initSandboxSimulation(){
  const $=selector=>document.querySelector(selector);
  const select=$('#scenario'),controls=$('#view-simulation .sim-controls');
  if(!select||!controls)return;
  const map=$('#view-simulation .warehouse-map');if(map)map.dataset.mapContext='simulation';
  const run=$('#runSimulation'),reset=$('#resetSimulation');
  const replay=document.createElement('button');replay.type='button';replay.className='button button-outline hidden';replay.textContent='Phát lại lần mới';controls.append(replay);
  // Tốc độ phát: chặng từ trạm ra kệ khá dài nên cần tua nhanh.
  const speedSelect=document.createElement('select');speedSelect.className='sim-speed';speedSelect.ariaLabel='Tốc độ mô phỏng';speedSelect.title='Tốc độ mô phỏng';
  for(const value of [1,2,4,8,16,32])speedSelect.append(new Option(`Tốc độ ${value}×`,String(value)));
  select.after(speedSelect);
  const token=()=>sessionStorage.getItem('agvSessionToken');
  const role=()=>{try{return JSON.parse(sessionStorage.getItem('agvSessionUser')||'{}').role}catch{return null}};
  const username=()=>{try{return JSON.parse(sessionStorage.getItem('agvSessionUser')||'{}').username}catch{return null}};
  const clock=s=>`${String(Math.floor(s/60)).padStart(2,'0')}:${String(Math.floor(s%60)).padStart(2,'0')}`;
  const scenarios=[
    ['basic','Vận chuyển cơ bản','Phiên mô phỏng riêng của tài khoản.'],
    ['shelf_collision','AGV va vào kệ','10 nhiệm vụ được ghép ngay cho 5 AGV; AGV-02 lấy 120 kg hàng tại D-03 rồi va vào kệ D trên E-015 và dừng.'],
    ['battery_depleted','AGV hết pin giữa chừng','10 nhiệm vụ (mặc định hoặc file tự nhập) được ghép sẵn cho 5 AGV; AGV-02 hết pin trên đường giao, nhân viên mang pin ra thay tại chỗ.'],
    ['cargo_dropped','AGV rớt hàng giữa đường','5 AGV rời trạm; AGV-02 nhận hàng tại D-03, rớt 120 kg hàng trên E-015 và dừng.'],
    ['person_collision','AGV va vào người','Dataset đã chuẩn bị, chưa phát lại.']
  ];
  select.replaceChildren(...scenarios.map(([id,label])=>new Option(label,id)));
  const preview=document.createElement('div');preview.className='fault-scenario-preview';controls.after(preview);
  const panel=document.createElement('section');panel.className='panel incident-panel';
  // Biên bản hiện trường: mọi mục không bắt buộc; bấm Gửi một lần, sau đó chỉ hiển thị để đọc.
  const SCENE_FIELDS=[['description','Mô tả hiện trường',3],['agv_condition','Tình trạng AGV',2],['cargo_condition','Tình trạng hàng hóa',2],['affected','Người / thiết bị bị ảnh hưởng',2],['immediate_action','Biện pháp xử lý tạm thời',2]];
  panel.innerHTML='<h2>Sự cố trong phiên mô phỏng</h2><p id="incidentInstructions"></p><form id="incidentReportForm" class="scene-report-form"><h3>Biên bản hiện trường</h3><p class="scene-hint">Không bắt buộc điền hết. Bấm <b>Gửi biên bản</b> thì biên bản được lưu và không sửa được nữa. Xe vẫn chạy trong lúc bạn điền.</p><label id="cargoHandlingField" class="hidden">Cách xử lý hàng rớt (chọn 1)<select name="cargo_handling"><option value="reload">Xếp lại lên AGV, chạy tiếp</option><option value="forklift">Forklift chở về dock, xe đi sửa</option></select></label><label id="cargoStateField" class="hidden"><span id="cargoStateLabel">Hàng trên AGV (chọn 1)</span><select name="cargo_state"><option value="intact">Còn nguyên · chở về D-03 để xe khác giao</option><option value="damaged">Bị hư hỏng · tạm giữ, chờ hàng thay</option></select></label>'+SCENE_FIELDS.map(([name,label,rows])=>`<label>${label}<textarea name="${name}" maxlength="2000" rows="${rows}"></textarea></label>`).join('')+'<label>Ảnh hiện trường (không bắt buộc)<input type="file" name="photo" accept="image/jpeg,image/png,image/webp"></label><button type="submit" class="button button-primary button-small">Gửi biên bản</button></form><div id="sceneReportView" class="scene-report-view hidden"></div><p id="incidentMessage" role="status"></p><p id="trafficMessage" role="status"></p><p id="pendingReports" role="alert"></p><div id="incidentList"></div><div id="batteryHealth"></div>';
  controls.closest('.simulation-panel').after(panel);
  // Thông tin phong tỏa thuộc sơ đồ, dùng chung cho cả hai kịch bản sự cố.
  preview.after($('#trafficMessage'));
  const alertPanel=document.createElement('section');alertPanel.className='panel tracking-alerts-panel';
  alertPanel.innerHTML='<div class="panel-heading"><div><h2>Cảnh báo an toàn trong phiên mô phỏng</h2><p>Tính từ dữ liệu của chính phiên này, không lẫn với cảnh báo thật. Mọi cảnh báo, lần xem và lúc tự hết đều ghi vào Lịch sử mô phỏng.</p></div><b id="simAlertCount">0 cảnh báo</b></div><div id="simAlerts" class="tracking-alert-list" role="status"></div>';
  panel.after(alertPanel);
  const message=$('#incidentMessage');
  const state={snapshot:null,raf:0,prepared:false,lastRunId:null,incidents:[]};
  let simTabsReady=false;
  // Cùng quy tắc khóa với máy chủ: hồ sơ đã đóng hoặc báo cáo bị từ chối thì được đặt lại / đổi kịch bản.
  const incidentOpen=snapshot=>Boolean(snapshot.incident_stage)&&!['closed','rejected'].includes(snapshot.incident_stage);
  // Hồ sơ sự cố của đúng lần chạy đang xem (nếu có).
  const currentIncident=snapshot=>snapshot&&state.incidents.find(item=>item.session_id===snapshot.session_id&&
    item.history_run_id===snapshot.history_run_id&&item.status!=='rejected');
  function sceneLines(report){return SCENE_FIELDS.map(([name,label])=>{const line=document.createElement('p');const key=document.createElement('b');key.textContent=`${label}: `;line.append(key,report[name]||'—');return line})}
  function renderScene(snapshot){
    const incident=currentIncident(snapshot),report=incident?.scene_report,view=$('#sceneReportView');
    // Va kệ / hết pin / rớt hàng: gửi biên bản là báo sự cố (hồ sơ được lập lúc gửi).
    const canSubmit=!report&&(incident?true:['shelf_collision','battery_depleted','cargo_dropped'].includes(snapshot.scenario));
    reportForm.classList.toggle('hidden',!canSubmit);
    renderCargoFields(snapshot.scenario);
    // Hết pin: biên bản đã nằm trong "Chi tiết" của thẻ hồ sơ bên dưới, không lặp lại ở đây.
    view.classList.toggle('hidden',!report||snapshot.scenario==='battery_depleted');
    if(report&&view.dataset.reportId!==incident.id){
      const title=document.createElement('h3');title.textContent=`Biên bản hiện trường · ${incident.id}`;
      const meta=document.createElement('small');meta.textContent=`Gửi bởi ${report.submitted_by} lúc ${new Date(report.submitted_at).toLocaleString('vi-VN')} · không sửa được`;
      view.replaceChildren(title,...sceneLines(report),meta);view.dataset.reportId=incident.id;
    }
    $('#incidentInstructions').textContent=report?(snapshot.scenario==='shelf_collision'
        ?'Biên bản đã gửi. Đường tự mở khi AGV được đưa về trạm (quản trị viên có thể mở sớm hơn); mở khóa xe ở hồ sơ bên dưới sau khi sửa.'
        :snapshot.scenario==='battery_depleted'?(incident.status==='closed'?'':'Biên bản đã gửi. Làm bước tiếp theo ở hồ sơ bên dưới.')
        :incident?.cargo_handling==='forklift'?(incident.status==='closed'?'':'Biên bản đã gửi. AGV được kéo về trạm sửa, forklift chở hàng về dock; đường mở khi hàng đã về dock. Quản trị viên mở khóa xe ở hồ sơ bên dưới.')
        :'Biên bản đã gửi. Xe khác vẫn chạy; xe vướng đoạn phong tỏa tự đi đường vòng.')
      :incident?'Đã có hồ sơ sự cố. Điền biên bản hiện trường (không bắt buộc đủ mục) rồi bấm Gửi biên bản.'
      :snapshot.scenario==='cargo_dropped'?'Khi AGV rớt hàng và dừng, chọn cách xử lý, điền biên bản và bấm Gửi biên bản. Xếp lại được: 3 giây sau hàng lên lại AGV và xe chạy tiếp. Dùng forklift: kéo AGV về trạm sửa (khoảng 60 giây), forklift chở hàng về dock rồi đường mở; phiên vẫn chạy.'
      :snapshot.scenario==='shelf_collision'?'Khi AGV va vào kệ, chọn tình trạng hàng và bấm Gửi biên bản. Nhân viên chờ tuyến an toàn rồi kéo AGV về trạm, khoảng 60 giây nếu đường thông, rồi đường được mở lại; phiên vẫn chạy.'
      :snapshot.scenario==='battery_depleted'?'Khi AGV hết pin và dừng, điền biên bản hiện trường và bấm Gửi biên bản. Xe nằm lại chỗ dừng và đoạn đường đó bị chặn tạm; nhân viên mang pin ra lắp tại chỗ, AGV-02 giữ cả việc đang dở và việc kế tiếp. Phiên vẫn chạy.'
      :'Kịch bản Cơ bản chỉ có lỗi động cơ (hồ sơ phía trên). Chọn kịch bản sự cố để thử biên bản hiện trường.';
  }
  // Va kệ hỏi tình trạng hàng trên xe; rớt hàng hỏi cách xử lý, chọn forklift thì hỏi thêm tình trạng hàng rơi.
  const CARGO_STATE_TEXT={shelf_collision:['Hàng trên AGV (chọn 1)','Còn nguyên · chở về D-03 để xe khác giao','Bị hư hỏng · tạm giữ, chờ hàng thay'],
    cargo_dropped:['Hàng rớt (chọn 1)','Còn nguyên · hoàn thành','Hư hỏng · giữ tại dock']};
  function renderCargoFields(scenario){
    const dropped=scenario==='cargo_dropped';
    const forklift=dropped&&reportForm.querySelector('select[name="cargo_handling"]')?.value==='forklift';
    $('#cargoHandlingField').classList.toggle('hidden',!dropped);
    $('#cargoStateField').classList.toggle('hidden',scenario!=='shelf_collision'&&!forklift);
    const [label,intact,damaged]=CARGO_STATE_TEXT[forklift?'cargo_dropped':'shelf_collision'];
    $('#cargoStateLabel').textContent=label;
    const options=reportForm.querySelector('select[name="cargo_state"]')?.options;
    if(options){options[0].textContent=intact;options[1].textContent=damaged}
  }
  const statusNames={pending_confirmation:'Chờ xác nhận',rejected:'Báo cáo bị từ chối · cần báo lại',confirmed:'Đã xác nhận · chờ kiểm tra',inspected:'Đã kiểm tra · chờ sửa',repairing:'Đang sửa',repaired:'Đã sửa · chờ mở khóa',closed:'Đã đóng · AGV được mở khóa'};
  const actions={pending_confirmation:['confirm','Xác nhận sự cố',true],confirmed:['inspect','Ghi nhận đã kiểm tra',false],inspected:['start_repair','Bắt đầu sửa',false],repairing:['finish_repair','Sửa chữa xong',false],repaired:['close','Xác nhận an toàn, mở khóa',true]};
  const STEP_NAMES={confirm:'Xác nhận sự cố',reject:'Từ chối báo cáo',inspect:'Kiểm tra AGV',start_repair:'Bắt đầu sửa',finish_repair:'Sửa xong',close:'Đóng hồ sơ',
    confirm_zone:'Xác nhận vùng an toàn',agv_returned:'Đưa AGV về trạm',road_reopened:'Mở lại đường',cargo_returned:'Chuyển hàng khỏi AGV',cargo_recovered:'Thu hồi hàng',
    cargo_recovery_progress:'Cập nhật thu hồi hàng',battery_service:'Lắp pin tại chỗ',scene_report:'Gửi biên bản',supplement:'Bổ sung thông tin',photo:'Thêm ảnh',
    clear_scene:'Xác nhận an toàn, mở đường',release:'Mở khóa xe',replacement_ready:'Có hàng thay',task_disposition:'Quyết định nhiệm vụ',auto_confirm:'Hệ thống xác nhận',
    confirm_scene:'Xác nhận sự cố, mang pin ra',test_release:'Chạy thử đạt, mở khóa xe',test_failed:'Chạy thử không đạt',battery_checked:'Kiểm tra pin, gỡ cờ nghi lỗi'};
  const batteryStatusNames={confirmed:'Đã xác nhận sự cố · chờ lắp pin',repaired:'Đã lắp pin · chờ chạy thử'};
  // Nút "đã lắp pin" chỉ bật khi nhân viên trong đúng phiên đang xem đã tới chỗ xe (máy chủ cũng kiểm tra lại).
  const runKey=row=>`${row.session_id}:${row.history_run_id}`;
  const staffMissing=(run,snapshot)=>Boolean(snapshot)&&run===runKey(snapshot)&&!snapshot.battery_swap?.arrived;
  const BATTERY_CAUSES=[['not_charged','Không sạc đủ trước chuyến'],['degraded','Pin chai, sụt nhanh'],['cell_fault','Lỗi cell hoặc mạch quản lý pin'],['connector','Lỏng hoặc hỏng đầu nối'],['unknown','Chưa xác định']];
  async function api(url,options={}){
    const response=await fetch(url,{...options,headers:{Authorization:`Bearer ${token()}`,...(options.body?{'Content-Type':'application/json'}:{})}});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.error||'Không xử lý được yêu cầu.');return data;
  }
  async function photoData(file){
    if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>2*1024*1024)throw Error('Chỉ nhận JPEG, PNG hoặc WebP, tối đa 2 MB.');
    const bytes=new Uint8Array(await file.arrayBuffer());let binary='';
    for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return {filename:file.name,mime_type:file.type,data_base64:btoa(binary)};
  }
  async function viewPhoto(item,photo){
    const response=await fetch(`/api/incidents/${item.id}/photos/${photo.id}`,{headers:{Authorization:`Bearer ${token()}`}});
    if(!response.ok)throw Error('Không mở được ảnh hiện trường.');
    const url=URL.createObjectURL(await response.blob()),link=document.createElement('a');
    link.href=url;link.download=photo.filename;link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  function pose(rows){window.WarehouseMap?.updateSimulationTelemetry(rows)}
  // points: giây mô phỏng -> vị trí các xe; t: giây đang hiển thị trên sơ đồ.
  const playback={key:null,t:null,points:new Map()};
  function positionAt(row,times,t){
    let a=null,b=null;
    for(const time of times){if(time<=t)a=time;else{b=time;break}}
    const at=time=>time===null?null:playback.points.get(time).find(item=>item[0]===row.agv_id);
    const p=at(a)||at(b),q=at(b)||p;
    if(!p)return row;
    let share=a!==null&&b!==null?(t-a)/(b-a):1;
    // Cách xa bất thường giữa hai mẫu là xe được đưa đi (về trạm), không vẽ trượt xuyên kệ.
    if(Math.hypot(q[1]-p[1],q[2]-p[2])>6)share=0;
    return {...row,x_m:p[1]+(q[1]-p[1])*share,y_m:p[2]+(q[2]-p[2])*share,heading_deg:share>=1?q[3]:p[3]};
  }
  function animate(snapshot){
    if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}
    const key=[snapshot.session_id,snapshot.scenario,snapshot.history_run_id].join(':');
    const target=snapshot.feed.sample_elapsed_s;
    // Đổi phiên, đặt lại hoặc bỏ lỡ quá lâu: đặt xe thẳng vào vị trí mới.
    if(playback.key!==key||playback.t===null||target<playback.t||target-playback.t>128){playback.points.clear();playback.t=null}
    playback.key=key;
    for(const point of snapshot.trail||[])if(playback.t===null||point.t>playback.t-2)playback.points.set(point.t,point.p);
    const start=playback.t,moving=snapshot.feed.mode==='running'||(snapshot.feed.mode==='finished'&&target>start);
    if(!moving||start===null){playback.t=target;pose(snapshot.agvs);return}
    const times=[...playback.points.keys()].sort((a,b)=>a-b);
    const draw=t=>{playback.t=t;pose(snapshot.agvs.map(row=>positionAt(row,times,t)))};
    if(target===start){draw(start);return}
    let began=null;
    const frame=now=>{
      began??=now;
      const share=Math.min(1,(now-began)/2000);
      draw(start+(target-start)*share);
      if(share<1)state.raf=requestAnimationFrame(frame);
      else for(const time of times)if(time<target-2)playback.points.delete(time);
    };
    state.raf=requestAnimationFrame(frame);
  }
  const clockTime=iso=>new Date(iso).toLocaleTimeString('vi-VN');
  function alertDetail(item){
    const d=item.details||{},agv=item.agv_ids?.[0]||'';
    if(item.type==='report_missing'||item.type==='report_overdue')return `${agv} · sự cố đã ${d.waited_s} giây (mô phỏng) mà chưa có biên bản. Điền biên bản hiện trường rồi bấm Gửi.`;
    if(item.type==='service_missing')return `Pin đã tới chỗ ${agv} ${d.waited_s} giây (mô phỏng). Lắp pin rồi ghi vào hồ sơ sự cố.`;
    if(item.type==='motor_fault')return `${agv} · dừng trên ${d.current_edge_id||'đường'} · xử lý ở hồ sơ lỗi động cơ phía trên`;
    if(item.type==='battery_drop')return `${agv} · pin ${d.from_soc_pct}% → ${d.current_soc_pct}% trong ${d.window_s} giây${d.current_edge_id?` · ${d.current_edge_id}`:''}`;
    if(item.type==='battery_depleted')return `${agv} · pin 0% · ${d.current_edge_id||'chưa xác định đường'} · tải ${d.payload_kg} kg`;
    if(item.type==='cargo_dropped')return [agv,item.task_id,d.current_edge_id,
      d.confirmed?`Tải ${d.payload_before_kg} → ${d.payload_after_kg} kg · đã phong tỏa`:'Chờ xác minh tải, vị trí và trạng thái xe'].filter(Boolean).join(' · ');
    if(item.type==='shelf_collision')return [d.current_edge_id&&`Đoạn ${d.current_edge_id}`,
      item.task_id&&`Nhiệm vụ ${item.task_id}`,d.payload_kg!=null&&`Tải ${d.payload_kg} kg`].filter(Boolean).join(' · ');
    if(item.type==='rack_proximity')return `${agv} · kệ ${item.rack_id} · khoảng hở ${d.clearance_m} m, dự báo ${d.predicted_clearance_m} m`;
    if(item.type==='agv_proximity')return `${item.agv_ids.join(' ↔ ')} · khoảng hở ${d.clearance_m} m, dự báo ${d.predicted_clearance_m} m`;
    if(item.type==='battery_reserve')return `${agv} · pin ${d.current_soc_pct}% → dự kiến ${d.after_return_pct}% khi về trạm; cần dự phòng ${d.reserve_pct}%`;
    if(item.type==='task_link_loss')return `${agv} · ${item.task_id} · ${d.connection==='offline'?'mất kết nối':'dữ liệu cũ'} ${d.data_age_s} giây`;
    if(item.type==='position_anomaly')return `${agv} · ${(d.reasons||[]).join(' ')}`;
    return `${agv}${item.task_id?` · ${item.task_id}`:''} · đứng yên ${d.stopped_s} giây`;
  }
  // Kịch bản Cơ bản: hồ sơ lỗi động cơ và nút xác nhận đã xử lý.
  const motorBox=document.createElement('div');motorBox.className='sim-motor-fault hidden';
  motorBox.innerHTML='<h3></h3><p></p><textarea rows="2" maxlength="500" placeholder="Ghi chú xử lý (không bắt buộc)"></textarea><button type="button" class="button button-primary button-small">Đã sửa xong, cho xe chạy tiếp</button>';
  panel.prepend?.(motorBox);
  motorBox.querySelector?.('button')?.addEventListener('click',async event=>{const button=event.target;button.disabled=true;
    try{await api('/api/sandbox/motor_fault',{method:'POST',body:JSON.stringify({note:motorBox.querySelector('textarea').value})});await load()}
    catch(error){message.textContent=error.message}finally{button.disabled=false}});
  function renderMotor(snapshot){
    const fault=snapshot.motor_fault;motorBox.classList.toggle('hidden',!fault);
    if(!fault||!motorBox.querySelector)return;
    const open=fault.resolved_s===null;
    motorBox.querySelector('h3').textContent=`Hồ sơ lỗi động cơ · ${fault.agv_id} · ${open?'đang chờ xử lý':'đã xử lý'}`;
    motorBox.querySelector('p').textContent=open?`Xe dừng từ ${clock(fault.since_s)}. Xe phía sau phải chờ; xe khác vẫn chạy.`
      :`${fault.resolved_by} xác nhận, xe chạy tiếp từ ${clock(fault.resolved_s)}.${fault.note?` Ghi chú: ${fault.note}`:''}`;
    for(const node of [motorBox.querySelector('textarea'),motorBox.querySelector('button')])node.classList.toggle('hidden',!open);
  }
  function renderAlerts(snapshot){
    const active=snapshot.alerts||[],cleared=(snapshot.alerts_recent||[]).filter(item=>item.status!=='active').slice(0,5);
    $('#simAlertCount').textContent=`${active.length} cảnh báo đang xảy ra`;
    const host=$('#simAlerts');
    if(!active.length&&!cleared.length){const empty=document.createElement('p');empty.textContent='Chưa có cảnh báo an toàn trong phiên này.';host.replaceChildren(empty);return}
    host.replaceChildren(...[...active,...cleared].map(item=>{
      const line=document.createElement('article');line.className=`tracking-alert ${item.severity}${item.status==='active'?'':' telemetry-stale'}`;
      const title=document.createElement('b');title.textContent=item.title;
      const detail=document.createElement('p');detail.textContent=alertDetail(item);
      const time=document.createElement('small');
      time.textContent=`Từ ${clockTime(item.started_at)} · ${item.severity==='critical'?'Khẩn cấp':'Cần theo dõi'}${item.acknowledged_by?` · ${item.acknowledged_by} đã xem lúc ${clockTime(item.acknowledged_at)}`:''}${item.status==='active'?'':` · đã hết lúc ${clockTime(item.cleared_at)}`}${item.incident_id?` · gắn với sự cố ${item.incident_id}`:''}`;
      line.append(title,detail,time);
      if(item.status==='active'&&!item.acknowledged_at){const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent='Đã xem';
        button.addEventListener('click',async()=>{button.disabled=true;try{await api(`/api/sandbox/alerts/${encodeURIComponent(item.id)}/ack`,{method:'POST'});await load()}catch(error){message.textContent=error.message;button.disabled=false}});line.append(button)}
      return line;
    }));
  }
  function show(snapshot){
    const previous=state.snapshot;state.snapshot=snapshot;
    renderTasks(snapshot);
    if(!previous || previous.session_id!==snapshot.session_id || previous.scenario!==snapshot.scenario){
      select.value=snapshot.scenario;
      renderSelection();
    }
    // Khi xe vừa chạm kệ, hướng dẫn gửi báo cáo thay cho trạng thái trước va chạm.
    const impact=snapshot.alerts?.find(item=>item.type==='shelf_collision');
    const batteryScenario=snapshot.scenario==='battery_depleted';
    const dropScenario=snapshot.scenario==='cargo_dropped';
    renderScene(snapshot);
    renderMotor(snapshot);
    const dropAlert=snapshot.alerts?.find(item=>item.type==='cargo_dropped');
    if(dropScenario&&dropAlert&&!snapshot.incident_stage&&!sendReport.disabled&&!previous?.alerts?.some(item=>item.id===dropAlert.id))
      message.textContent=`AGV-02 vừa rớt hàng (${snapshot.dropped_cargo?.weight_kg??'—'} kg) và đã dừng. Bạn có thể gửi biên bản hiện trường; các xe khác vẫn chạy.`;
    if(dropScenario&&snapshot.cargo_reload&&!previous?.cargo_reload)
      message.textContent=`Nhân viên kho đã xếp lại ${snapshot.cargo_reload.weight_kg} kg hàng lên ${snapshot.cargo_reload.agv_id}; AGV ghi nhận đủ tải, đường ${snapshot.cargo_reload.edge_id} được mở lại và xe chạy tiếp ${snapshot.cargo_reload.task_id}.`;
    const batteryAlert=snapshot.alerts?.find(item=>item.type==='battery_depleted');
    if(batteryScenario&&batteryAlert&&!snapshot.incident_stage&&!sendReport.disabled&&!previous?.alerts?.some(item=>item.id===batteryAlert.id))
      message.textContent='AGV-02 đã hết pin và dừng. Bạn có thể gửi biên bản hiện trường; các xe khác vẫn chạy.';
    panel.classList.toggle('hidden',false);
    const shelf=snapshot.shelf_recovery,before=previous?.shelf_recovery;
    if(shelf&&!before)message.textContent=shelf.held
      ?`Nhân viên đã đưa ${shelf.agv_id} về trạm ${shelf.station}. Đường ${shelf.edge_id} đã mở, ${shelf.payload_kg} kg hàng hư hỏng được tạm giữ; ${shelf.task_id} chờ hàng thay.`
      :`Nhân viên đã đưa ${shelf.agv_id} về trạm ${shelf.station} và chở ${shelf.payload_kg} kg hàng nguyên vẹn về ${shelf.from}. Đường ${shelf.edge_id} đã mở; ${shelf.task_id} được ghép lại.`;
    if(shelf&&before?.held&&!shelf.held)message.textContent=`Đã có hàng thay tại ${shelf.from}; ${shelf.task_id} được ghép lại.`;
    const pin=snapshot.battery_swap,earlier=previous?.battery_swap;
    if(pin?.released_s!=null&&earlier&&earlier.released_s==null)message.textContent=`Đã mở đường ${pin.edge_id}. ${pin.agv_id} đã thay pin và chạy tiếp ${pin.task_id}.`;
    else if(pin?.arrived&&earlier&&!earlier.arrived)message.textContent=`Nhân viên đã mang pin tới chỗ ${pin.agv_id}. Lắp pin rồi bấm "Ghi đã lắp pin" trong hồ sơ.`;
    for(const button of document.querySelectorAll?.('[data-staff-run]')||[])button.disabled=staffMissing(button.dataset.staffRun,snapshot);
    if(impact&&!snapshot.incident_stage&&!sendReport.disabled&&!previous?.alerts?.some(item=>item.id===impact.id)){
      message.textContent='AGV-02 đã va vào kệ. Bạn có thể gửi biên bản hiện trường; các xe khác vẫn chạy.';
    }
    animate(snapshot);
    renderAlerts(snapshot);
    const routes=snapshot.routes||[];
    window.WarehouseMap?.updateSimulationBlockedEdges(snapshot.traffic?.blocked_edges||[]);
    window.WarehouseMap?.updateSimulationDroppedCargo?.(snapshot.dropped_cargo);
    window.WarehouseMap?.updateSimulationStaff?.(snapshot.battery_swap?.staff||snapshot.cargo_forklift?.marker||null);
    const fork=snapshot.cargo_forklift;
    if(fork?.delivered&&previous?.cargo_forklift&&!previous.cargo_forklift.delivered&&snapshot.incident_stage!=='closed')
      message.textContent=`Forklift đã đưa ${fork.weight_kg} kg hàng về dock ${fork.dock_node_id}; đường ${fork.edge_id} được mở lại. ${fork.agv_id} đang sửa tại trạm ${fork.station}, chờ mở khóa.`;
    window.WarehouseMap?.updateSimulationRoutes(routes,routes.flatMap(route=>route.steps.map(step=>({...step,route_id:route.route_id,agv_id:route.agv_id}))));
    const traffic=snapshot.traffic||{},held=traffic.waiting_agvs||[];
    // Xe không đi qua đoạn phong tỏa vẫn chạy; xe vướng thì đi vòng (có thể đi ngược chiều đoạn một chiều).
    const detours=(traffic.detours||[]).map(item=>item.ok
      ?`${item.agv_id} đi vòng ${item.from}→${item.to}${item.reversed_edges?.length?` (đi ngược chiều ${item.reversed_edges.join(', ')})`:''}`
      :`${item.agv_id} không có đường vòng`);
    const trafficText=['xe khác vẫn chạy',...detours].join(' · ');
    const waitingRoad=(snapshot.sim_tasks||[]).filter(task=>task.status==='waiting_road').map(task=>task.task_id);
    $('#trafficMessage').textContent=traffic.blocked_edges?.length?`Phong tỏa ${traffic.blocked_edges.join(', ')} · ${trafficText}${held.length?` · ${held.join(', ')} đang chờ`:''}${waitingRoad.length?` · ${waitingRoad.join(', ')} chờ mở đường`:''}`:'';
    $('.sim-clock').textContent=clock(snapshot.feed.sample_elapsed_s);
    const running=snapshot.feed.mode==='running', finished=snapshot.feed.mode==='finished';
    let status='Tạm dừng';
    if(pin&&pin.released_s==null&&snapshot.incident_stage!=='closed'){
      status=snapshot.feed.sample_elapsed_s<pin.fault_s?`${pin.agv_id} dừng đột ngột, pin đang sụt`
        :pin.serviced_s!=null?`${pin.agv_id} đã lắp pin ${pin.soc_pct.toLocaleString('vi-VN',{maximumFractionDigits:1})}% · chờ chạy thử`
        :pin.arrived?`Nhân viên đang thay pin cho ${pin.agv_id}`
        :pin.dispatched_s!=null?`Nhân viên đang mang pin ra ${pin.edge_id}`:`${pin.agv_id} hết pin, nằm chờ trên ${pin.edge_id}`;
      status+=running?' · các xe khác đang chạy':finished?'':' · tạm dừng';
    }
    else if(fork&&snapshot.incident_stage!=='closed')
      status=!fork.returned?`${fork.agv_id} đang được kéo về trạm`:!fork.picked_up?`${fork.agv_id} sửa tại trạm · forklift ra lấy hàng`
        :!fork.delivered?'Forklift đang chở hàng về dock':`Hàng đã về dock · ${fork.agv_id} chờ mở khóa`;
    else if(dropScenario&&snapshot.agvs.some(row=>row.fault_code==='CARGO_DROPPED'))
      status=['repairing','repaired'].includes(snapshot.incident_stage)?'AGV-02 đang bảo trì':'AGV-02 dừng vì rớt hàng';
    else if(running)status='Đang chạy';
    else if(finished)status='Đã chạy hết dữ liệu';
    else if(snapshot.incident_stage==='closed')status='Đã đóng sự cố';
    else if(impact)status='AGV-02 dừng tại kệ D';
    if(snapshot.tasks_cleared)status='Đã xóa nhiệm vụ';
    const scenarioName=scenarios.find(item=>item[0]===snapshot.scenario)?.[1]||snapshot.scenario;
    $('#simulationStatus').textContent=`Phiên ${snapshot.session_id.slice(0,8)} · ${status} · ${scenarioName}`;
    run.textContent=running?'Ⅱ Tạm dừng':finished?'▷ Phát lại từ đầu':snapshot.incident_stage==='closed'?'▷ Tiếp tục phiên':'▷ Chạy mô phỏng';
    const events=$('#eventLog');events.replaceChildren(...snapshot.events.map(event=>{const line=document.createElement('div');line.className='event-entry';line.textContent=`${clock(event.elapsed_s)} · ${event.agv_id} · ${event.event_type}${event.reason_code?' · '+event.reason_code:''}`;return line}));
    events.classList.toggle('empty-events',!snapshot.events.length);
    state.prepared=select.value===snapshot.scenario;
    if(document.activeElement!==speedSelect)speedSelect.value=String(snapshot.feed.speed||1);
    const openIncident=incidentOpen(snapshot);
    // Chọn kịch bản khác vẫn bấm Chạy / Đặt lại được: hai nút sẽ tự nạp kịch bản mới về giây 0.
    if(snapshot.imported_plan?.approval_pending)run.textContent='Chờ duyệt kế hoạch';
    run.disabled=state.prepared&&Boolean(snapshot.tasks_cleared||snapshot.imported_plan?.approval_pending||(!running&&openIncident&&finished));
    reset.disabled=openIncident;
    replay.classList.toggle('hidden',!dropScenario||snapshot.incident_stage!=='closed'||!state.prepared);
  }
  let loading=null,stateRevision=0,pendingChanges=0;
  async function load(){
    if(!token()||pendingChanges)return;
    if(loading)return loading;
    const revision=stateRevision;
    loading=(async()=>{
      try{
        if(window.WarehouseMap&&!window.WarehouseMap.getData())await window.WarehouseMap.reload();
        const snapshot=await api('/api/sandbox/state');
        // A read started before a control command must never overwrite the command's result.
        if(revision!==stateRevision)return false;
        show(snapshot);
        return true;
      }catch(error){if(revision===stateRevision)message.textContent=error.message;return false}
      finally{loading=null}
    })();
    return loading;
  }
  async function changeSession(url,body){
    if(pendingChanges)return false;
    ++stateRevision;pendingChanges++;
    run.disabled=true;reset.disabled=true;
    try{
      const snapshot=await api(url,{method:'POST',body:JSON.stringify(body)});
      if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}
      if(['reset','replay'].includes(body.action)||url==='/api/sandbox/select'){
        playback.key=null;playback.t=null;playback.points.clear();
      }
      show(snapshot);return true;
    }catch(error){message.textContent=error.message;return false}
    finally{
      ++stateRevision;pendingChanges--;
      const snapshot=state.snapshot,open=snapshot&&incidentOpen(snapshot);
      run.disabled=Boolean(snapshot&&select.value===snapshot.scenario&&
        (snapshot.tasks_cleared||snapshot.imported_plan?.approval_pending||(open&&snapshot.feed.mode==='finished')));
      reset.disabled=Boolean(open);
    }
  }
  const control=(action,speed)=>changeSession('/api/sandbox/control',{action,speed});
  // Nạp kịch bản đang chọn vào phiên riêng: mọi AGV về vị trí giây 0 (tại trạm).
  async function prepareSelected(){
    if(!supported(select.value)){message.textContent='Kịch bản này mới có dataset, chưa phát lại được.';return false}
    if(!await changeSession('/api/sandbox/select',{id:select.value}))return false;
    message.textContent='';return true;
  }
  run.addEventListener('click',async()=>{
    if(state.snapshot?.feed.mode==='running')return control('pause');
    if(state.snapshot?.scenario!==select.value&&!await prepareSelected())return;
    if(Number(speedSelect.value)!==(state.snapshot?.feed.speed||1))await control('speed',Number(speedSelect.value));
    await control('start');
  });
  reset.addEventListener('click',async()=>{
    // Đổi kịch bản thì nạp lại kịch bản mới; cùng kịch bản thì đặt lại về giây 0.
    if(state.snapshot?.scenario!==select.value)return prepareSelected();
    if(await control('reset'))message.textContent='Đã đặt lại: AGV về vị trí xuất phát.';
  });
  speedSelect.addEventListener('change',()=>control('speed',Number(speedSelect.value)));
  replay.addEventListener('click',async()=>{replay.disabled=true;try{await control('replay')}finally{replay.disabled=false}});
  const supported=id=>['basic','shelf_collision','battery_depleted','cargo_dropped'].includes(id);
  function renderSelection(){
    const entry=scenarios.find(row=>row[0]===select.value);state.prepared=state.snapshot?.scenario===select.value;
    replay.classList.toggle('hidden',true);
    preview.replaceChildren();const title=document.createElement('strong');title.textContent=entry[1];
    const detail=document.createElement('p');detail.textContent=entry[2];preview.append(title,detail);
    if(!supported(select.value)){
      const link=document.createElement('a');link.href=`/api/simulation/scenarios/${select.value}/download`;link.textContent='Tải dataset Excel';
      link.addEventListener('click',async event=>{event.preventDefault();try{const response=await fetch(link.href,{headers:{Authorization:`Bearer ${token()}`}});if(!response.ok)throw Error('Không tải được file.');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download=`${select.value}.xlsx`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}catch(error){message.textContent=error.message}});
      preview.append(link);return;
    }
    const prepare=document.createElement('button');prepare.type='button';prepare.className='button button-outline button-small';prepare.textContent='Nạp vào phiên riêng';
    prepare.addEventListener('click',async()=>{if(await prepareSelected())message.textContent='Đã nạp phiên mô phỏng riêng.'});preview.append(prepare);
  }
  select.addEventListener('change',renderSelection);renderSelection();
  let renderedIncidents=null;
  async function refreshIncidents({background=false}={}){
    if(!token())return;
    try{
      const {incidents,pending_reports:pending=[]}=await api('/api/incidents');
      state.incidents=incidents||[];
      if(state.snapshot)renderScene(state.snapshot);
      $('#pendingReports').textContent=pending.map(row=>`⚠ Báo quản trị viên: ${row.owner} có ${row.agv_id} gặp sự cố ${row.waited_s} giây (mô phỏng) mà chưa gửi biên bản.`).join(' ');
      await refreshBatteryHealth();
      if(background&&document.activeElement?.closest?.('#incidentList'))return true;
      const visible=incidents.filter(row=>['SHELF_COLLISION','BATTERY_DEPLETED','CARGO_DROPPED'].includes(row.fault_code)).slice(0,12);
      const signature=JSON.stringify([username(),role(),visible]);
      if(signature===renderedIncidents)return true;
      const list=$('#incidentList');list.replaceChildren();
      for(const item of visible){
        const box=document.createElement('article');box.className='incident-entry';
        const drop=item.fault_code==='CARGO_DROPPED', check=item.cargo_vehicle_check, recovered=item.cargo?.state==='recovered';
        const shelf=item.scope==='simulation'&&item.fault_code==='SHELF_COLLISION';
        const battery=item.scope==='simulation'&&item.fault_code==='BATTERY_DEPLETED';
        const forklift=item.cargo_handling==='forklift';
        const statusName=(battery&&batteryStatusNames[item.status])||statusNames[item.status]||item.status;
        const status=forklift&&item.status==='confirmed'?(recovered?'Hàng đã về dock · AGV đang sửa'
            :item.agv_returned_at?'AGV đang sửa tại trạm · chờ forklift':'Đã xác nhận · đang kéo AGV về trạm')
          :drop&&item.status==='inspected'&&check?.result==='safe'?'Đã kiểm tra · cơ cấu giữ hàng an toàn'
          :shelf&&item.zone?.reopened_at&&!['closed','rejected'].includes(item.status)?'Đường đã mở · chờ sửa xe'
          :battery&&item.zone?.reopened_at&&!['closed','rejected'].includes(item.status)?`Đường đã mở · ${statusName}`
          :statusName;
        const heading=document.createElement('strong');heading.textContent=`${item.id} · ${item.fault_name} · ${status}`;
        const detail=document.createElement('p');
        const reporter=item.reported_by_system?'Hệ thống mô phỏng':item.reporter;
        detail.textContent=`${item.agv_id} · ${item.task_id} · ${reporter}: ${item.description}`;
        const conditions={unknown:'Chưa rõ tình trạng',intact:'Nguyên vẹn',damaged:'Hư hỏng',missing:'Thiếu hoặc thất lạc'};
        const cargoText=drop?(item.cargo.state!=='on_floor'?`${item.cargo.recovered_weight_kg}/${item.cargo.weight_kg} kg tại ${item.cargo.location} · ${conditions[item.cargo.condition]} · ${recovered?'đã dọn sạch mặt đường':'mặt đường còn vật cản'}`
          :`${item.cargo.weight_kg} kg trên mặt đường ${item.edge_id}`)
          :item.cargo?.state==='on_faulted_agv'?(battery&&item.status==='closed'?'giữ trên AGV, xe giao tiếp':'còn trên AGV'):recovered?`${item.cargo.condition==='damaged'?'hư hỏng, ':''}đã thu hồi tại ${item.cargo.location}`:'ở điểm lấy hàng';
        const cargo=document.createElement('p');cargo.textContent=`Nhiệm vụ: ${item.task?.state||'—'} · Hàng: ${cargoText}${item.task?.reassignment_pickup_id?` · Điểm lấy lại ${item.task.reassignment_pickup_id}`:''}`;
        if(battery){
          const at=item.evidence;
          heading.textContent=`${item.agv_id} hết pin · ${item.status==='closed'?'Đã đóng':status}`;
          detail.textContent=[item.task_id,at&&`dừng lúc ${clock(at.occurred_s)} trên ${at.edge_id}`,item.id].filter(Boolean).join(' · ');
          box.append(heading,detail);
          if(!['closed','rejected'].includes(item.status)&&item.zone?.edge_ids?.length&&!item.zone.reopened_at){
            const road=document.createElement('p');road.textContent=`Đường ${item.zone.edge_ids.join(', ')} đang chặn tạm.`;box.append(road)}
          if(item.status==='rejected'){const why=document.createElement('p');why.textContent=`Lý do từ chối: ${item.notifications?.at(-1)?.note||'—'}`;box.append(why)}
          box.append(...outcomeLines(item));
        }else box.append(heading,detail,cargo);
        if(!battery&&item.scene_report){const scene=document.createElement('div');scene.className='scene-report-view';
          const title=document.createElement('b');title.textContent='Biên bản hiện trường (đã khóa)';scene.append(title,...sceneLines(item.scene_report),...evidenceLines(item.evidence));box.append(scene)}
        if(!battery&&item.task?.decision_reasons?.length){
          const decision=document.createElement('p');decision.textContent=item.task.decision_reasons.join(' ');box.append(decision);
        }
        if(!battery&&item.alerts?.length){const linked=document.createElement('p');linked.textContent=`Cảnh báo gắn với hồ sơ: ${item.alerts.map(a=>`${a.title} (${a.severity==='critical'?'khẩn cấp':'theo dõi'})`).join(' · ')}`;box.append(linked)}
        if(!battery&&item.zone?.edge_ids?.length){const zone=document.createElement('p');zone.textContent=`${item.status==='closed'||item.zone.reopened_at?'Đã mở lại đường':'Đường phong tỏa'}: ${item.zone.edge_ids.join(', ')} · ${item.zone.confirmed_at?'Đã kiểm tra vùng an toàn':'Chưa xác nhận vùng an toàn'}`;box.append(zone)}
        if(!battery&&item.reporter===username()&&item.notifications?.length){const notice=document.createElement('p');notice.className='report-notice';const latest=item.notifications.at(-1);notice.textContent=`Thông báo từ ${new Date(latest.at).toLocaleString('vi-VN')}: ${status}${latest.note?` · ${latest.note}`:''}`;box.append(notice)}
        if(!drop||item.status!=='closed'){
          const join=document.createElement('button');join.type='button';join.className='button button-outline button-small';join.textContent='Xem phiên này';
          join.addEventListener('click',async()=>{try{const snap=await api('/api/sandbox/join',{method:'POST',body:JSON.stringify({incident_id:item.id})});select.value=snap.scenario;renderSelection();show(snap)}catch(error){message.textContent=error.message}});box.append(join);
        }
        if(drop&&item.history_run_id){
          const historyButton=document.createElement('button');historyButton.type='button';historyButton.className='button button-outline button-small';historyButton.textContent='Tra cứu lần chạy';
          historyButton.addEventListener('click',()=>window.SimulationHistory?.openRun(item.session_id,item.history_run_id));box.append(historyButton);
        }
        if(shelf)shelfControls(box,item);
        if(battery)batteryControls(box,item);
        if(forklift)forkliftControls(box,item);
        const step=shelf||battery||forklift?null:drop&&item.status==='inspected'&&check?.result==='safe'?actions.repaired:actions[item.status];
        const readyForStep=!drop||!['start_repair','close'].includes(step?.[0])||Boolean(item.zone?.confirmed_at&&recovered);
        if(step&&readyForStep&&(!step[2]||role()==='admin')){
          const note=document.createElement('textarea');note.rows=2;note.placeholder='Ghi chú xử lý';
          const button=document.createElement('button');button.type='button';button.className='button button-primary button-small';button.textContent=step[1];
          let restraintResult,verified,parked;
          box.append(note);
          if(drop&&step[0]==='inspect'){
            restraintResult=document.createElement('select');restraintResult.setAttribute('aria-label','Kết quả kiểm tra cơ cấu giữ hàng');
            for(const [value,label] of [['','Chọn kết quả kiểm tra cơ cấu giữ hàng'],['safe','Cơ cấu giữ hàng an toàn'],['needs_repair','Cơ cấu giữ hàng cần sửa']])restraintResult.append(new Option(label,value));
            box.append(restraintResult);
          }
          if(drop&&step[0]==='finish_repair'){
            const label=document.createElement('label');verified=document.createElement('input');verified.type='checkbox';
            label.append(verified,' Đã thử lại cơ cấu giữ hàng sau sửa');box.append(label);
          }
          if(drop&&step[0]==='close'){
            const label=document.createElement('label');parked=document.createElement('input');parked.type='checkbox';
            label.append(parked,' Đã đưa AGV trống ra khỏi đoạn phong tỏa đến D2-01');box.append(label);
          }
          button.addEventListener('click',async()=>{button.disabled=true;try{
            await api(`/api/incidents/${item.id}/${step[0]}`,{method:'POST',body:JSON.stringify({note:note.value,restraint_result:restraintResult?.value,restraint_verified:verified?.checked,agv_at_safe_point:parked?.checked})});
            message.textContent=step[0]==='close'?`Đã đóng hồ sơ ${item.id}.`:'Đã lưu bước xử lý.';
            await refreshIncidents();await load();
          }catch(error){message.textContent=error.message;button.disabled=false}});box.append(button);
        }
        if(item.status==='pending_confirmation'&&role()==='admin'){
          const reason=document.createElement('textarea');reason.rows=2;reason.placeholder='Lý do từ chối báo cáo sai (bắt buộc)';
          const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent='Từ chối báo cáo';
          button.addEventListener('click',async()=>{button.disabled=true;try{await api(`/api/incidents/${item.id}/reject`,{method:'POST',body:JSON.stringify({note:reason.value})});await refreshIncidents();await load()}catch(error){message.textContent=error.message;button.disabled=false}});box.append(reason,button);
        }
        if(!shelf&&!battery&&['confirmed','inspected','repairing','repaired'].includes(item.status)&&role()==='admin'&&!item.zone?.confirmed_at){
          const note=document.createElement('textarea');note.rows=2;note.placeholder='Đã kiểm tra người, hàng và đường quanh AGV; ghi điều kiện an toàn';
          const button=document.createElement('button');button.type='button';button.className='button button-primary button-small';button.textContent='Xác nhận vùng an toàn';
          button.addEventListener('click',async()=>{button.disabled=true;try{await api(`/api/incidents/${item.id}/confirm_zone`,{method:'POST',body:JSON.stringify({note:note.value})});message.textContent='Đã xác nhận vùng an toàn.';await refreshIncidents();await load()}catch(error){message.textContent=error.message;button.disabled=false}});box.append(note,button);
        }
        // Biên bản hiện trường gửi một lần ở khung phía trên; hồ sơ chỉ hiển thị để đọc.
        if(!battery&&item.supplements?.length){const updates=document.createElement('p');updates.textContent=item.supplements.map(entry=>`${entry.actor}: ${entry.text}`).join(' · ');box.append(updates)}
        if(!battery&&item.photos?.length){const photos=document.createElement('div');photos.className='report-photo-list';for(const photo of item.photos){const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent=`Ảnh: ${photo.filename}`;button.addEventListener('click',()=>viewPhoto(item,photo).catch(error=>{message.textContent=error.message}));photos.append(button)}box.append(photos)}
        if(!shelf&&!battery&&!forklift&&(item.cargo?.state==='on_faulted_agv'||(drop&&!recovered&&item.zone?.confirmed_at))&&['confirmed','inspected','repairing','repaired'].includes(item.status)){
          const location=document.createElement('input');location.placeholder=drop?'Mã điểm lấy lại hoặc nơi lưu hàng':'Vị trí hàng sau thu hồi';
          const condition=document.createElement('select');condition.setAttribute('aria-label','Tình trạng hàng');
          for(const [value,label] of Object.entries(conditions))if(drop||value!=='missing')condition.append(new Option(label,value));
          box.append(location,condition);
          let weight,clearance,recoveryNote;
          if(drop){
            weight=document.createElement('input');weight.type='number';weight.min='0';weight.max=String(item.cargo.weight_kg);weight.step='any';weight.placeholder='Tổng khối lượng đã thu hồi (kg)';weight.setAttribute('aria-label','Tổng khối lượng đã thu hồi (kg)');
            const label=document.createElement('label');clearance=document.createElement('input');clearance.type='checkbox';label.append(clearance,' Đã dọn hết hàng và vật cản khỏi mặt đường');
            recoveryNote=document.createElement('textarea');recoveryNote.rows=2;recoveryNote.placeholder='Ghi chú thu hồi, mô tả vật cản nếu đường chưa sạch';
            if(item.cargo.state==='recovery_in_progress'){
              location.value=item.cargo.location;condition.value=item.cargo.condition;weight.value=String(item.cargo.recovered_weight_kg);recoveryNote.value=item.cargo.note;
            }
            box.append(weight,label,recoveryNote);
          }
          const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent=drop?'Lưu kết quả thu hồi':'Ghi nhận đã thu hồi hàng';
          button.addEventListener('click',async()=>{button.disabled=true;try{
            await api(`/api/incidents/${item.id}/cargo`,{method:'POST',body:JSON.stringify({location:location.value,condition:condition.value,
              recovered_weight_kg:weight?.value?weight.valueAsNumber:undefined,floor_cleared:clearance?.checked,note:recoveryNote?.value})});
            message.textContent='Đã lưu kết quả thu hồi.';
            await refreshIncidents();if(drop)await load();
          }catch(error){message.textContent=error.message;button.disabled=false}});box.append(button);
        }
        if(check){const result=document.createElement('p');
          result.textContent=`Cơ cấu giữ hàng: ${check.repair_verified_at?'Đã thử sau sửa':check.result==='safe'?'Đã kiểm tra, an toàn':'Cần sửa'} · ${check.note}`;box.append(result)}
        if(item.agv_clearance){const parked=document.createElement('p');parked.textContent=`AGV trống tại ${item.agv_clearance.node_id} sau giải tỏa.`;box.append(parked)}
        if(!battery&&item.history?.length){const history=document.createElement('small');history.textContent=item.history.map(row=>`${new Date(row.at).toLocaleString('vi-VN')} ${row.actor==='system'?'Hệ thống':row.actor}: ${STEP_NAMES[row.action]||row.action}`).join(' · ');box.append(history)}
        if(battery)box.append(batteryDetails(item));
        list.append(box);
      }
      renderedIncidents=signature;
      return true;
    }catch(error){message.textContent=error.message;return false}
  }
  // Biên bản tổng hợp do máy chủ dựng: in qua khung ẩn (lưu PDF được) hoặc tải về thành tệp HTML.
  async function exportReport(item,print){
    const response=await fetch(`/api/incidents/${item.id}/report`,{headers:{Authorization:`Bearer ${token()}`}});
    if(!response.ok)throw Error('Không tạo được biên bản.');
    const html=await response.text();
    if(print){
      $('#reportPrintFrame')?.remove();
      const frame=document.createElement('iframe');frame.id='reportPrintFrame';frame.title='Biên bản để in';
      frame.style.cssText='position:fixed;right:0;bottom:0;width:0;height:0;border:0';
      frame.addEventListener('load',()=>frame.contentWindow.print(),{once:true});
      frame.srcdoc=html;document.body.append(frame);return;
    }
    const url=URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'})),link=document.createElement('a');
    link.href=url;link.download=`bien-ban-${item.id}.html`;link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  // Kết quả sau sự cố của hồ sơ hết pin: xe nhận thay, giờ giao xong, thời gian ngừng, cờ pin.
  function outcomeLines(item){
    const span=seconds=>`${Math.floor(seconds/60)} phút ${String(Math.round(seconds%60)).padStart(2,'0')} giây`;
    const outcome=item.outcome,closing=item.closing,flag=item.battery_flag,parts=[];
    const delivered=outcome?.completed_s!=null?`giao xong ${clock(outcome.completed_s)}`:'đang giao';
    // replacement_agv / reason chỉ còn ở hồ sơ cũ (trước khi đổi sang thay pin tại chỗ).
    if(outcome)parts.push(outcome.resumed_s!=null
      ?`chạy lại ${clock(outcome.resumed_s)}, ${delivered}`
      :outcome.replacement_agv?`${outcome.replacement_agv} nhận thay ${item.task_id}, ${delivered}`
      :`Chưa ghép được xe thay${outcome.reason?`: ${outcome.reason}`:''}`);
    if(closing?.downtime_s!=null)parts.push(`xe ngừng ${span(closing.downtime_s)}`);
    if(flag)parts.push(flag.cleared_at?`Đã gỡ cờ pin ${flag.battery_id}`:`Pin ${flag.battery_id} nghi lỗi: ${item.agv_id} chưa được ghép việc trong mô phỏng`);
    const failed=(item.failed_services||[]).length;if(failed)parts.push(`Chạy thử không đạt ${failed} lần`);
    if(!parts.length)return [];
    const line=document.createElement('p'),key=document.createElement('b');key.textContent='Kết quả: ';line.append(key,parts.join(' · '));return [line];
  }
  // Phần phụ của thẻ hết pin gấp trong "Chi tiết"; cảnh báo, số liệu pin... nằm ở biên bản in/tải.
  const openDetails=new Set();
  function batteryDetails(item){
    const wrap=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Chi tiết';
    wrap.append(summary);wrap.open=openDetails.has(item.id);
    wrap.addEventListener('toggle',()=>{if(wrap.open)openDetails.add(item.id);else openDetails.delete(item.id)});
    const add=text=>{const line=document.createElement('p');line.textContent=text;wrap.append(line)};
    const report=item.scene_report,pin=item.battery_service;
    // Chỉ liệt kê mục có ghi.
    for(const [name,label] of SCENE_FIELDS)if(report?.[name])add(`${label}: ${report[name]}`);
    if(report)add(`Biên bản do ${report.submitted_by} gửi lúc ${new Date(report.submitted_at).toLocaleString('vi-VN')}`);
    if(pin)add([`${pin.method==='charge'?'Đã sạc':'Đã thay pin'} ${pin.old_battery_id||''}${pin.new_battery_id?` → ${pin.new_battery_id}`:''}`,
      `${pin.battery_soc_pct}%`,pin.cause&&`nguyên nhân: ${pin.cause}`,pin.note].filter(Boolean).join(' · '));
    for(const row of item.history||[])add(`${clockTime(row.at)} · ${STEP_NAMES[row.action]||row.action} · ${row.actor==='system'?'Hệ thống':row.actor}`);
    for(const entry of item.supplements||[])add(`${entry.actor}: ${entry.text}`);
    for(const photo of item.photos||[]){const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';
      button.textContent=`Ảnh: ${photo.filename}`;button.addEventListener('click',()=>viewPhoto(item,photo).catch(error=>{message.textContent=error.message}));wrap.append(button)}
    return wrap;
  }
  // Dữ liệu hiện trường hệ thống tự đính kèm biên bản.
  function evidenceLines(data){
    if(!data)return [];
    const number=value=>value.toLocaleString('vi-VN',{maximumFractionDigits:1});
    return [['Ghi nhận tự động',`hết pin ở giây ${clock(data.occurred_s)} · ${data.edge_id} (x ${number(data.x_m)} m, y ${number(data.y_m)} m)`],
      ['Nhiệm vụ lúc dừng',`${data.task_id} → ${data.destination_node_id||'—'} · tải ${data.payload_kg} kg`],
      ['Pin phút cuối',data.soc_series.map(point=>`${point.before_s?`-${point.before_s}s`:'lúc dừng'}: ${number(point.soc_pct)}%`).join(' · ')]]
      .map(([name,value])=>{const line=document.createElement('p'),key=document.createElement('b');key.textContent=`${name}: `;line.append(key,value);return line});
  }
  // Hết pin: mỗi lúc chỉ hiện đúng bước kế tiếp. Người báo sự cố (hoặc quản trị viên) mang pin ra và lắp; chạy thử chỉ quản trị viên.
  function batteryControls(box,item){
    for(const [label,print] of [['In biên bản',true],['Tải biên bản',false]]){
      const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent=label;
      button.addEventListener('click',()=>exportReport(item,print).catch(error=>{message.textContent=error.message}));box.append(button);
    }
    const admin=role()==='admin';
    if((!admin&&item.reporter!==username())||['closed','rejected'].includes(item.status))return;
    const input=(placeholder,type)=>{const field=document.createElement(type==='textarea'?'textarea':'input');
      if(type==='textarea')field.rows=2;else if(type)field.type=type;field.placeholder=placeholder;field.setAttribute('aria-label',placeholder);return field};
    const select=(label,options)=>{const field=document.createElement('select');field.setAttribute('aria-label',label);
      for(const [value,text] of options)field.append(new Option(text,value));return field};
    // Lỗi của bước xử lý hiện ngay dưới nút: dòng thông báo chung nằm xa phía trên, dễ không thấy.
    const problem=document.createElement('p');problem.className='incident-action-error';
    const act=(action,label,body,done)=>{
      const button=document.createElement('button');button.type='button';button.className='button button-primary button-small';button.textContent=label;
      button.addEventListener('click',async()=>{button.disabled=true;problem.textContent='';try{
        await api(`/api/incidents/${item.id}/${action}`,{method:'POST',body:JSON.stringify(body())});
        message.textContent=done;await refreshIncidents();await load();
      }catch(error){message.textContent=error.message;problem.textContent=`Chưa lưu được: ${error.message}`;button.disabled=false}});
      return button;
    };
    if(!item.zone?.confirmed_at){
      const note=input('Ghi chú kiểm tra hiện trường (không bắt buộc)','textarea');
      box.append(note,act('confirm_scene','1. Xác nhận sự cố, mang pin ra chỗ xe',()=>({note:note.value}),
        `Đã xác nhận ${item.id}. Nhân viên đang mang pin ra chỗ ${item.agv_id} (khoảng 60 giây mô phỏng).`),problem);
    }else if(!item.battery_service){
      const cause=select('Nguyên nhân hết pin',[['','Chọn nguyên nhân hết pin'],...BATTERY_CAUSES]);
      const oldId=input('Mã pin trên xe lúc hết pin'),newId=input('Mã pin mới');
      const location=input('Vị trí thay pin'),soc=input('Mức pin mới lắp (%)','number');soc.min='20';soc.max='100';soc.step='any';
      // Điền sẵn để bấm một lần là xong; sửa nếu thực tế khác.
      const tries=item.failed_services?.length||0;
      location.value=`Tại chỗ · ${item.edge_id||''}`;cause.value='unknown';soc.value='100';
      oldId.value=item.failed_services?.at(-1)?.new_battery_id||`PIN-${item.agv_id}`;newId.value=`PIN-DU-PHONG-${tries+1}`;
      const note=input('Ghi chú xử lý (không bắt buộc)','textarea');
      const hint=document.createElement('p');hint.textContent='Các ô đã điền sẵn, sửa nếu khác. Nút ghi bật khi nhân viên tới chỗ xe (khoảng 60 giây mô phỏng, phiên phải đang chạy).';
      const done=act('battery_service','2. Ghi đã lắp pin',()=>({method:'replace',
        cause:cause.value,old_battery_id:oldId.value,new_battery_id:newId.value,location:location.value,battery_soc_pct:soc.value,note:note.value}),
        'Đã ghi lắp pin. Quản trị viên cho xe chạy thử rồi mở đường.');
      done.dataset.staffRun=runKey(item);done.disabled=staffMissing(runKey(item),state.snapshot);
      box.append(cause,oldId,newId,location,soc,note,hint,done,problem);
    }else if(!admin){
      const waiting=document.createElement('p');waiting.textContent='Đã lắp pin. Chờ quản trị viên cho xe chạy thử và mở đường.';box.append(waiting);
    }else{
      const next=document.createElement('p');next.textContent='Đã lắp pin. Bước cuối: bấm "3. Chạy thử đạt, mở đường" để gỡ phong tỏa và cho xe chạy tiếp.';
      const note=input('Ghi chú chạy thử (bắt buộc nếu không đạt)','textarea');
      const failed=act('test_release','Chạy thử không đạt',()=>({test_passed:false,note:note.value}),
        'Đã ghi chạy thử không đạt. Thay pin lại ở bước 2.');
      failed.className='button button-outline button-small';
      box.append(note,act('test_release','3. Chạy thử đạt, mở đường',()=>({test_passed:true,note:note.value}),
        `Đã đóng hồ sơ ${item.id}; đường được mở và ${item.agv_id} chạy tiếp.`),failed,problem);
      box.insertBefore?.(next,note);
    }
  }
  // Lịch sử pin từng xe và cờ pin nghi lỗi (xe đang gắn cờ không được ghép việc trong mô phỏng).
  let renderedBattery=null;
  async function refreshBatteryHealth(){
    const host=$('#batteryHealth');
    if(document.activeElement?.closest?.('#batteryHealth'))return;
    const {vehicles=[]}=await api('/api/battery-health');
    const signature=JSON.stringify([role(),vehicles]);
    if(signature===renderedBattery)return;
    const title=document.createElement('summary');title.textContent='Lịch sử pin theo xe';
    const boxes=vehicles.map(vehicle=>{
      const box=document.createElement('article');box.className='incident-entry';
      const head=document.createElement('strong');
      head.textContent=`${vehicle.agv_id} · ${vehicle.flagged?`PIN NGHI LỖI (${vehicle.flag.battery_id}: ${vehicle.flag.reason}) · chưa được ghép việc trong mô phỏng`:'không gắn cờ'}`;
      box.append(head);
      for(const event of vehicle.events){
        const line=document.createElement('p');
        line.textContent=[new Date(event.at).toLocaleString('vi-VN'),STEP_NAMES[event.action]||event.action,
          event.action==='battery_service'&&`${event.method==='charge'?'sạc':'thay pin'} · ${event.old_battery_id}${event.new_battery_id?` → ${event.new_battery_id}`:''} · ${event.cause}`,
          event.action==='battery_checked'&&(event.result==='replaced'?`đã thay pin ${event.new_battery_id}`:'pin đạt'),
          event.note,event.incident_id].filter(Boolean).join(' · ');
        box.append(line);
      }
      if(vehicle.flagged&&role()==='admin'){
        const result=document.createElement('select');result.setAttribute('aria-label','Kết quả kiểm tra pin');
        for(const [value,text] of [['passed','Kiểm tra pin đạt'],['replaced','Pin không đạt, đã thay pin']])result.append(new Option(text,value));
        const newId=document.createElement('input');newId.placeholder='Mã pin mới';newId.setAttribute('aria-label','Mã pin mới sau kiểm tra');newId.className='hidden';
        result.addEventListener('change',()=>{newId.className=result.value==='replaced'?'':'hidden'});
        const note=document.createElement('textarea');note.rows=2;note.placeholder='Đã đo / kiểm tra gì (bắt buộc)';
        const button=document.createElement('button');button.type='button';button.className='button button-primary button-small';button.textContent='Ghi kết quả, gỡ cờ';
        button.addEventListener('click',async()=>{button.disabled=true;try{
          await api(`/api/battery-health/${vehicle.agv_id}/check`,{method:'POST',body:JSON.stringify({result:result.value,new_battery_id:newId.value,note:note.value})});
          message.textContent=`Đã gỡ cờ pin của ${vehicle.agv_id}.`;document.activeElement?.blur?.();await refreshIncidents();
        }catch(error){message.textContent=error.message;button.disabled=false}});
        box.append(result,newId,note,button);
      }
      return box;
    });
    const fold=document.createElement('details');fold.append(title,...boxes);fold.open=vehicles.some(vehicle=>vehicle.flagged);
    host.replaceChildren(...(boxes.length?[fold]:[]));
    renderedBattery=signature;
  }
  function shelfControls(box,item){
    const act=(action,label,note,done,primary=true)=>{
      const button=document.createElement('button');button.type='button';button.className=`button ${primary?'button-primary':'button-outline'} button-small`;button.textContent=label;
      button.addEventListener('click',async()=>{button.disabled=true;try{
        await api(`/api/incidents/${item.id}/${action}`,{method:'POST',body:JSON.stringify({note:note?.value||''})});
        message.textContent=done;await refreshIncidents();await load();
      }catch(error){message.textContent=error.message;button.disabled=false}});
      box.append(button);
    };
    const open=!['closed','rejected'].includes(item.status);
    if(open&&role()==='admin'){
      const note=document.createElement('textarea');note.rows=2;note.placeholder='Ghi chú xử lý (không bắt buộc)';box.append(note);
      if(!item.zone?.reopened_at)act('clear_scene','1. Xác nhận an toàn, mở đường',note,`Đã xác nhận an toàn và mở lại ${item.edge_id}.`);
      else act('release',`${item.zone.reopened_by==='system'?'':'2. '}Sửa xong, mở khóa xe`,note,`Đã đóng hồ sơ ${item.id}; ${item.agv_id} được mở khóa.`);
    }
    if(item.status!=='rejected'&&item.cargo?.condition==='damaged'&&!item.cargo.replacement_ready_at)
      act('replacement_ready','Đã có hàng thay tại D-03',null,`Đã ghi nhận hàng thay; ${item.task_id} được ghép lại.`,false);
  }
  // Nhánh forklift: chỉ còn một bước cho quản trị viên, bật sau khi hàng đã về dock.
  function forkliftControls(box,item){
    if(['closed','rejected'].includes(item.status))return;
    if(item.cargo?.state!=='recovered'||role()!=='admin'){
      const waiting=document.createElement('p');waiting.textContent=item.cargo?.state!=='recovered'
        ?'Chờ xe về trạm và forklift đưa hàng về dock (khoảng 2 phút mô phỏng, phiên phải đang chạy).':'Chờ quản trị viên mở khóa xe sau khi sửa.';
      box.append(waiting);return;
    }
    const note=document.createElement('textarea');note.rows=2;note.placeholder='Ghi chú sửa xe (không bắt buộc)';
    const button=document.createElement('button');button.type='button';button.className='button button-primary button-small';button.textContent='Sửa xong, mở khóa xe';
    button.addEventListener('click',async()=>{button.disabled=true;try{
      await api(`/api/incidents/${item.id}/release`,{method:'POST',body:JSON.stringify({note:note.value})});
      message.textContent=`Đã đóng hồ sơ ${item.id}; ${item.agv_id} được mở khóa.`;await refreshIncidents();await load();
    }catch(error){message.textContent=error.message;button.disabled=false}});
    box.append(note,button);
  }
  const reportForm=$('#incidentReportForm');
  reportForm.querySelector('select[name="cargo_handling"]')?.addEventListener('change',()=>{if(state.snapshot)renderCargoFields(state.snapshot.scenario)});
  const sendReport=reportForm.querySelector('button[type="submit"]');
  const descriptionField=reportForm.querySelector('textarea[name="description"]');
  reportForm.addEventListener('submit',async event=>{
    event.preventDefault();
    if(sendReport.disabled)return;
    const fields=Object.fromEntries(SCENE_FIELDS.map(([name])=>[name,reportForm.querySelector(`[name="${name}"]`)?.value||'']));
    if(state.snapshot?.scenario==='cargo_dropped')fields.cargo_handling=reportForm.querySelector('select[name="cargo_handling"]')?.value||'reload';
    if(state.snapshot?.scenario==='shelf_collision'||fields.cargo_handling==='forklift')fields.cargo_state=reportForm.querySelector('select[name="cargo_state"]')?.value||'intact';
    const photo=reportForm.querySelector('input[name="photo"]')?.files?.[0];
    const existing=currentIncident(state.snapshot);
    sendReport.disabled=true;
    descriptionField.readOnly=true;
    message.textContent='Đang gửi biên bản…';
    let savedId;
    try{
      // Va kệ: gửi biên bản là báo sự cố. Sự cố hệ thống tự lập: gắn biên bản vào hồ sơ có sẵn.
      const {incident}=existing&&!existing.scene_report
        ?await api(`/api/incidents/${existing.id}/scene_report`,{method:'POST',body:JSON.stringify(fields)})
        :await api('/api/incidents',{method:'POST',body:JSON.stringify(fields)});
      savedId=incident.id;
      if(photo)await api(`/api/incidents/${savedId}/photos`,{method:'POST',body:JSON.stringify(await photoData(photo))});
      reportForm.reset();
      const saved=`Đã gửi biên bản ${savedId}. Biên bản đã khóa, không sửa được.`;
      message.textContent=saved;
      const refreshed=await Promise.all([refreshIncidents(),load()]);
      if(!refreshed.every(Boolean))message.textContent=`${saved} Chưa cập nhật được toàn bộ phiên. Vui lòng tải lại trang.`;
    }catch(error){
      message.textContent=savedId?`Đã gửi biên bản ${savedId}. ${error.message}`:error.message;
    }finally{
      sendReport.disabled=false;
      descriptionField.readOnly=false;
    }
  });  setInterval(()=>{if(token()&&$('#view-simulation.active')){load();if(!document.activeElement?.closest?.('#incidentList'))refreshIncidents({background:true})}},2000);
  // ---- Ba tab con của Mô phỏng: bản đồ, nhiệm vụ & ghép AGV, lịch sử mô phỏng (tách khỏi lịch sử thực tế) ----
  const view=$('#view-simulation'),heading=typeof view?.querySelector==='function'?view.querySelector('.page-heading'):null;
  if(heading){
  const tabBar=document.createElement('div');tabBar.className='sim-tabs';tabBar.setAttribute?.('role','tablist');
  const TABS=[['map','Bản đồ mô phỏng'],['tasks','Nhiệm vụ & ghép AGV'],['history','Lịch sử mô phỏng']];
  const panes={};
  for(const [id,label] of TABS){
    const button=document.createElement('button');button.type='button';button.dataset.simTab=id;button.textContent=label;tabBar.append(button);
    const pane=document.createElement('div');pane.className='sim-tab-pane';pane.dataset.simPane=id;panes[id]=pane;
  }
  // Mọi phần hiện có của trang (sơ đồ, sự cố, cảnh báo...) thuộc tab Bản đồ.
  for(const node of [...view.children])if(node!==heading)panes.map.append(node);
  panes.tasks.innerHTML='<section class="panel sim-task-panel"><div class="panel-heading"><div><h2>Nhiệm vụ trong phiên mô phỏng</h2><p>Nhiệm vụ của kịch bản và trạng thái theo đúng giây mô phỏng đang phát. Không lẫn với danh sách nhiệm vụ thật.</p></div><span class="sim-clock sim-clock-copy">00:00</span></div><div class="sim-plan-actions"><button type="button" class="button button-outline button-small" data-session-tasks="clear_tasks">Xóa danh sách</button><button type="button" class="button button-outline button-small hidden" data-session-tasks="reset">Khôi phục danh sách</button></div><p class="sim-plan-message sim-session-message" role="status"></p><div class="table-wrap"><table><thead><tr><th>NHIỆM VỤ</th><th>LẤY → GIAO</th><th>TẢI</th><th>AGV</th><th>TRẠNG THÁI</th></tr></thead><tbody id="simTaskRows"></tbody></table></div></section><section class="panel sim-match-panel"><div class="panel-heading"><div><h2>Ghép AGV ↔ nhiệm vụ</h2><p>Cơ bản và va kệ ghép bằng thuật toán của hệ thống; va kệ ghép cả 10 nhiệm vụ ngay từ đầu (giao ngay hoặc giữ chỗ), xe dỡ hàng xong chạy thẳng sang việc kế tiếp. Kịch bản khác lấy lần ghép đầu từ dataset. Khi có sự cố, nhiệm vụ bị gián đoạn được đưa vào hàng đợi và ghép lại. Riêng hết pin: thay pin tại chỗ, xe giữ cả việc đang dở và việc kế tiếp.</p></div></div><div id="simMatching"></div></section>';
  panes.history.innerHTML='<div id="simHistoryHost" class="sim-history-host"></div>';
  heading.after(tabBar);tabBar.after(panes.map,panes.tasks,panes.history);
  panes.tasks.addEventListener?.('click',async event=>{
    const button=event.target.closest?.('button[data-session-tasks]');if(!button)return;
    const note=panes.tasks.querySelector('.sim-session-message');note.textContent='';
    try{await control(button.dataset.sessionTasks)}
    catch(error){note.textContent=error.message}
  });
  let activeTab='map';
  function selectTab(id){
    activeTab=id;
    for(const button of tabBar.querySelectorAll('button')){const on=button.dataset.simTab===id;button.classList.toggle('active',on);button.ariaSelected=String(on)}
    for(const [key,pane] of Object.entries(panes))pane.classList.toggle('hidden',key!==id);
    if(id==='history')window.SimulationHistory?.mount?.($('#simHistoryHost'));
    if(id==='tasks'&&state.snapshot)renderTasks(state.snapshot);
  }
  tabBar.addEventListener('click',event=>{const button=event.target.closest?.('button[data-sim-tab]');if(button)selectTab(button.dataset.simTab)});
  window.SimulationTabs={select:selectTab,get active(){return activeTab}};
  selectTab('map');simTabsReady=true;
  }
  const TASK_STATUS={pending:'Chưa bắt đầu',assigned:'Đã giao',in_progress:'Đang thực hiện',interrupted:'Bị gián đoạn (AGV gặp sự cố)',
    queued:'Trong hàng đợi, chưa ghép được',held:'Tạm giữ · chờ hàng thay',reassigned:'Đã ghép lại',resumed:'Tiếp tục sau khi xếp lại hàng',completed:'Hoàn thành',
    reserved:'Đã giữ chỗ',waiting_road:'Chờ mở đường',damaged_at_dock:'Chưa hoàn thành · hàng hư tạm giữ tại dock'};
  const PHASES={to_pickup:'đến điểm lấy',loading:'đang bốc hàng',to_dropoff:'đang giao',unloading:'đang dỡ hàng',to_charger:'về trạm'};
  function cell(text,className){const td=document.createElement('td');td.textContent=text;if(className)td.className=className;return td}
  function renderTasks(snapshot){
    if(!simTabsReady)return;
    const body=$('#simTaskRows');if(!body)return;
    const copy=view.querySelector('.sim-clock-copy');if(copy)copy.textContent=clock(snapshot.feed.sample_elapsed_s);
    const tasks=snapshot.sim_tasks||[];
    const cleared=Boolean(snapshot.tasks_cleared);
    const clearButton=view.querySelector('[data-session-tasks="clear_tasks"]'),restoreButton=view.querySelector('[data-session-tasks="reset"]');
    if(clearButton){clearButton.classList.toggle('hidden',cleared);clearButton.disabled=incidentOpen(snapshot)}
    restoreButton?.classList.toggle('hidden',!cleared);
    const rows=tasks.map(task=>{const tr=document.createElement('tr');
      const agv=!task.agv_id?'—':task.reassigned?`${task.agv_id} (thay ${task.original_agv_id})`:task.agv_id;
      const order=task.status==='reserved'&&task.order?` · việc kế thứ ${task.order}`:'';
      tr.append(cell(task.task_id),cell(`${task.from} → ${task.to}`),cell(`${task.payload_kg} kg`),cell(agv),
        cell(`${task.by_forklift&&task.status==='completed'?'Hoàn thành · forklift giao (AGV gặp sự cố)':TASK_STATUS[task.status]||task.status}${order}${task.phase&&!['completed','pending'].includes(task.status)?` · ${PHASES[task.phase]||task.phase}`:''}`,`sim-task-${task.status}`));
      return tr});
    if(!rows.length){const tr=document.createElement('tr');const td=cell(cleared?'Đã xóa danh sách nhiệm vụ của phiên. Bấm Khôi phục danh sách để nạp lại.':'Kịch bản này không có nhiệm vụ.');td.colSpan=5;tr.append(td);rows.push(tr)}
    body.replaceChildren(...rows);
    const box=$('#simMatching');if(!box)return;
    if(cleared){box.replaceChildren();return}
    const parts=[];
    const initial=document.createElement('div');initial.className='sim-match-block';
    const shelfRun=['shelf_collision','battery_depleted'].includes(snapshot.scenario);
    const title=document.createElement('h3');title.textContent=shelfRun?'Ghép ngay từ đầu (giao ngay và giữ chỗ)':snapshot.scenario==='basic'?'Ghép bằng thuật toán':'Ghép ban đầu (dataset kịch bản)';
    const list=document.createElement('ul');
    for(const task of tasks){const li=document.createElement('li');const held=task.initial_order?`giữ chỗ, việc kế thứ ${task.initial_order}`:'giao';li.textContent=`${task.original_agv_id||'—'} ↔ ${task.task_id}: ${task.from} → ${task.to}, ${task.payload_kg} kg${task.match_reason?` · ${held} lúc ${clock(task.match_s)}. ${task.match_reason}`:''}`;list.append(li)}
    initial.append(title,list);parts.push(initial);
    const plan=snapshot.traffic?.reassignment;
    if(plan){
      const block=document.createElement('div');block.className='sim-match-block sim-rematch';
      const h=document.createElement('h3');h.textContent=`Ghép lại ${plan.task_id||''} lúc ${clock(plan.recover_s)}`;
      const lead=document.createElement('p');
      const cargoNote=plan.cargo==='damaged'?`Hàng hư hỏng bị tạm giữ; có hàng thay lúc ${clock(plan.recover_s)}. `
        :plan.cargo==='intact'?`Hàng nguyên vẹn được chở về ${plan.from}. `:'';
      lead.textContent=`${plan.agv_id} gặp sự cố, được nhân viên đưa về trạm ${plan.station||'—'} lúc ${clock(plan.returned_s??plan.recover_s)} (${snapshot.scenario==='shelf_collision'?`${Math.round((plan.returned_s??plan.recover_s)-plan.recorded_s)} giây, gồm thời gian chờ đường`:snapshot.scenario!=='cargo_dropped'?'sau khoảng 60 giây kéo xe':'3 giây sau khi gửi sự cố'}). `+cargoNote
        +(plan.matched_agv_id?`Thuật toán chọn ${plan.matched_agv_id}${plan.order&&!plan.launched?` (việc kế thứ ${plan.order}, xe làm xong việc đang chạy thì nhận)`:''}: ${plan.reason}`:`Chưa ghép được: ${plan.reason||'không có AGV phù hợp'}`);
      block.append(h,lead);
      if(plan.candidates?.length){
        const table=document.createElement('table');table.className='sim-candidates';
        // Va kệ: xe đang bận cũng được xét, chọn theo lúc giao xong sớm nhất như hàng đợi của hệ thống chính.
        const timed=plan.candidates.some(item=>item.done_s!=null);
        const head=document.createElement('tr');for(const label of ['AGV','KHẢ THI','CHẠY RỖNG','PIN','PHẠT PIN','CHI PHÍ',...(timed?['GIAO XONG LÚC']:[]),''])head.append(cell(label));
        const thead=document.createElement('thead');thead.append(head);const tbody=document.createElement('tbody');
        for(const item of plan.candidates){const tr=document.createElement('tr');
          tr.append(cell(item.agv_id),cell(item.ok?'Có':'Không'),cell(item.ok?`${Math.round(item.empty_distance_m*10)/10} m`:item.reason||'—'),
            cell(item.ok?`${Math.round(item.battery_pct*10)/10}%`:'—'),cell(item.ok?`${item.battery_penalty_m} m`:'—'),cell(item.ok?`${item.cost_m} m`:'—'),...(timed?[cell(item.ok?clock(item.done_s):'—')]:[]),cell(item.chosen?'✓ Được chọn':''));
          if(item.chosen)tr.className='chosen';tbody.append(tr)}
        table.append(thead,tbody);block.append(table);
      }
      if(plan.matched_agv_id){const note=document.createElement('p');note.className='sim-note';
        note.textContent=`${plan.length_m!=null?`Tuyến ${plan.length_m} m tránh đoạn phong tỏa`:'Tuyến tránh đoạn phong tỏa'}${plan.reversed_edges?.length?`; khu giao chỉ vào được qua đoạn đang phong tỏa nên xe đi ngược chiều ${plan.reversed_edges.join(', ')}`:''}.${plan.ends_s!=null?` Dự kiến xong lúc ${clock(plan.ends_s)}.`:''}`;
        block.append(note)}
      parts.push(block);
    }
    box.replaceChildren(...parts);
  }  // Nhiệm vụ tự nhập chạy theo kịch bản đang chọn (Cơ bản / hết pin), kể cả khi chưa bấm "Nạp vào phiên riêng".
  async function ensureScenario(){
    if(!['basic','battery_depleted'].includes(select.value)||!state.snapshot||state.snapshot.scenario===select.value)return true;
    return prepareSelected();
  }
  window.SandboxPlayback={load,refreshIncidents,ensureScenario,applySnapshot(snapshot){
    ++stateRevision;
    playback.key=null;playback.t=null;playback.points.clear();
    show(snapshot);
  }};
  if(token())load();
})();
