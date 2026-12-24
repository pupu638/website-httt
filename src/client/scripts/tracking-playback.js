(function initTrackingPlayback(){
  // Giám sát AGV (process 4.0): nhận bản tin telemetry từ kênh /api/agv/realtime cứ 2 giây một lần.
  // Vị trí đúng theo bản tin mới nhất; giữa hai bản tin, xe được di chuyển mượt (có thể tắt) để dễ theo dõi.
  const $=selector=>document.querySelector(selector);
  const token=()=>sessionStorage.getItem('agvSessionToken')||'';
  const POLL_MS=2000,FRAME_MS=40,JUMP_M=8;
  const state={snapshot:null,from:new Map(),to:new Map(),shown:new Map(),tweenStart:0,tweenMs:POLL_MS,smooth:true,raf:0,lastPaint:0,polling:null,lastError:'',feedError:false,routeKey:'',eventKey:''};
  const labels={idle:'Rảnh',working:'Đang hoạt động',charging:'Đang sạc',fault:'Sự cố',maintenance:'Sửa chữa',paused:'Tạm ngưng'};
  const links={stale:'Dữ liệu cũ',offline:'Mất kết nối',unknown:'Chưa cập nhật'};
  const phases={to_pickup:'Đến điểm lấy',loading:'Bốc hàng',to_dropoff:'Đến điểm giao',unloading:'Dỡ hàng',to_charger:'Về trạm sạc'};
  const eventLabels={task_assigned:'Nhận nhiệm vụ',task_cancelled:'Đã hủy nhiệm vụ',task_interrupted:'Nhiệm vụ dừng vì sự cố',loading_started:'Bắt đầu bốc hàng',loading_completed:'Bốc hàng xong',route_started:'Bắt đầu tuyến',arrived_dropoff:'Đã tới điểm giao',unloading_started:'Bắt đầu dỡ hàng',unloading_completed:'Dỡ hàng xong',task_completed:'Hoàn tất nhiệm vụ',charging_started:'Bắt đầu sạc',charging_completed:'Sạc xong',fault_detected:'Phát hiện sự cố',maintenance_started:'Bắt đầu sửa chữa',maintenance_completed:'Sửa chữa xong',task_paused:'Nhiệm vụ tạm ngưng',operator_resumed:'Người vận hành cho chạy tiếp',arrived_pickup:'Đã tới điểm lấy',arrived_charger:'Đã về trạm',link_lost:'Mất liên lạc',link_restored:'Có lại liên lạc',safe_stop:'Dừng lại vì pin tụt'};
  const feed=()=>state.snapshot?.feed||null;
  const durationMs=()=>Number(feed()?.duration_s||0)*1000;
  const clock=seconds=>`${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(Math.floor(seconds%60)).padStart(2,'0')}`;
  const isAdmin=()=>{try{return JSON.parse(sessionStorage.getItem('agvSessionUser')||'null')?.role==='admin'}catch{return false}};
  const linkOf=row=>row.connection?.status||'online';
  const hhmmss=iso=>iso?new Date(iso).toLocaleTimeString('vi-VN'):'—';
  async function request(url,options={}){
    const response=await fetch(url,{...options,headers:{Authorization:`Bearer ${token()}`,...(options.body?{'Content-Type':'application/json'}:{})}});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.error||'Không kết nối được kênh telemetry.');
    return data;
  }
  function setUnavailable(value){
    for(const selector of ['#view-tracking','#view-overview'])$(selector)?.classList.toggle('telemetry-unavailable',value);
  }
  function setupControls(){
    const tracking=$('#view-tracking .tracking-map-panel .panel-heading');
    if(tracking){
      tracking.querySelector('button')?.remove();
      const controls=document.createElement('div');controls.className='tracking-playback-controls';
      controls.innerHTML='<span id="trackingClock">00:00 / 00:00</span><label class="tracking-smooth"><input type="checkbox" id="trackingSmooth" checked /> Chuyển động mượt</label><button type="button" class="button button-small button-primary" id="trackingRun">▷ Chạy thử</button><button type="button" class="button button-small button-outline" id="trackingReset">↻ Đặt lại</button>';
      tracking.appendChild(controls);
    }
    const kicker=$('#view-tracking .section-kicker');if(kicker)kicker.textContent='GIÁM SÁT TELEMETRY AGV';
    const layout=$('#view-tracking .tracking-layout');
    if(layout&&!$('#trackingAlerts')){
      const panel=document.createElement('section');panel.className='panel tracking-alerts-panel';
      panel.innerHTML='<div class="panel-heading"><div><h2>Cảnh báo an toàn</h2><p>Nguy cơ được phát hiện từ telemetry; không phải báo cáo sự cố.</p></div><b id="trackingAlertCount">0 cảnh báo</b></div><div id="trackingAlerts" class="tracking-alert-list" role="status"></div>';
      layout.after(panel);
    }
    $('#trackingRun')?.addEventListener('click',toggle);
    $('#trackingReset')?.addEventListener('click',reset);
    $('#trackingSmooth')?.addEventListener('change',event=>{state.smooth=event.target.checked;if(!state.smooth)paintFinal()});
    $('#view-tracking .search-box input')?.addEventListener('input',()=>renderFleet());
    setUnavailable(true);updateControls();
  }
  function statusText(){
    const meta=feed();
    if(state.lastError)return state.lastError;
    if(!meta)return 'Đang chờ telemetry...';
    const down=currentRows().filter(row=>linkOf(row)!=='online');
    const alert=down.length?` · ${down.map(row=>`${row.agv_id} ${links[linkOf(row)].toLowerCase()}`).join(', ')}`:'';
    if(meta.mode==='running')return `Đang nhận telemetry · ${meta.interval_s} giây/lần · cập nhật ${hhmmss(state.snapshot.generated_at)}${alert}`;
    if(meta.mode==='finished')return `Đã hết dữ liệu · tự dừng${alert}`;
    return meta.sample_elapsed_s?`Tạm dừng · nguồn mô phỏng${alert}`:`Sẵn sàng · nguồn mô phỏng${alert}`;
  }
  function updateControls(){
    const meta=feed(),elapsed=meta?.sample_elapsed_s||0;
    const display=$('#trackingClock');if(display)display.textContent=`${clock(elapsed)} / ${clock((durationMs()||0)/1000)}`;
    const playing=meta?.mode==='running',finished=meta?.mode==='finished';
    const runLabel=playing?'Ⅱ Tạm dừng':finished?'↻ Chạy lại':elapsed?'▷ Tiếp tục':'▷ Chạy thử';
    const resetButton=$('#trackingReset');if(resetButton)resetButton.hidden=!isAdmin();
    const button=$('#trackingRun');if(button)button.textContent=runLabel;
    const text=statusText();
    const tracking=$('#view-tracking .heading-status');if(tracking)tracking.textContent=text;
  }
  // Lỗi kết nối trình duyệt–server không chứng minh AGV mất kết nối; chỉ đánh dấu
  // ảnh chụp cuối là chưa được cập nhật, giữ nguyên dữ liệu gốc để khôi phục khi poll thành công.
  function displayRow(row){return state.feedError?{...row,connection:{...row.connection,status:'unknown'}}:row}
  function currentRows(){return [...state.to.values()].map(displayRow)}
  function lerpAngle(a,b,p){const d=((Number(b)-Number(a)+540)%360)-180;return (Number(a)+d*p+360)%360}
  function pose(id,p){
    const to=state.to.get(id),from=state.from.get(id)||to;
    if(!to)return null;
    if(p>=1||!from)return {...to};
    return {...to,x_m:from.x_m+(to.x_m-from.x_m)*p,y_m:from.y_m+(to.y_m-from.y_m)*p,heading_deg:lerpAngle(from.heading_deg,to.heading_deg,p)};
  }
  function paint(p){
    if(!window.WarehouseMap)return;
    const unverified=new Set((state.snapshot?.alerts||[]).filter(item=>item.type==='position_anomaly').flatMap(item=>item.agv_ids||[]));
    const poses=[...state.to.keys()].filter(id=>!unverified.has(id)).map(id=>displayRow(pose(id,p)));
    state.shown=new Map(poses.map(item=>[item.agv_id,item]));
    window.WarehouseMap.updateAgvTelemetry(poses,[...unverified]);
  }
  function paintFinal(){if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}paint(1)}
  function frame(now){
    state.raf=0;
    const p=Math.min(1,(now-state.tweenStart)/state.tweenMs);
    if(now-state.lastPaint>=FRAME_MS||p>=1){paint(p);state.lastPaint=now}
    if(p<1)state.raf=requestAnimationFrame(frame);
  }
  function routeText(row){
    const distance=Number(row.route_remaining_m);
    if(row.route_remaining_m==null||row.route_remaining_m===''||!Number.isFinite(distance)||distance<0)return '';
    const eta=Number(row.route_eta_s);
    const etaText=row.route_eta_s!=null&&row.route_eta_s!==''&&Number.isFinite(eta)&&eta>=0?` (~${clock(eta)})`:'';
    return ` · còn ${Math.round(distance)} m${etaText}`;
  }
  function renderFleet(){
    const rows=currentRows();
    if(!rows.length){
      for(const selector of ['#trackingFleet','#fleetList']){const host=$(selector);if(!host)continue;
        const note=document.createElement('p');note.textContent='Chưa có dữ liệu telemetry AGV.';host.replaceChildren(note)}
      const summary=$('#view-tracking .tracking-fleet .panel-heading p');if(summary)summary.textContent='Chưa có dữ liệu AGV';
      renderOverview(rows);return;
    }
    const search=$('#view-tracking .search-box input')?.value.trim().toLowerCase()||'';
    const overviewSearch=$('#agvSearch')?.value.trim().toLowerCase()||'';
    for(const [selector,term] of [['#trackingFleet',search],['#fleetList',overviewSearch]]){
      const host=$(selector);if(!host)continue;
      host.replaceChildren(...rows.filter(row=>row.agv_id.toLowerCase().includes(term)).map(row=>{
        const line=document.createElement('div');line.className=`fleet-row tracking-row${linkOf(row)!=='online'?' link-down':''}`;
        const icon=document.createElement('span');icon.className='fleet-icon';icon.textContent=row.agv_id.slice(-2);
        const info=document.createElement('span');info.className='fleet-info';
        const name=document.createElement('b');name.textContent=row.agv_id;
        const detail=document.createElement('small');
        const route=routeText(row);
        detail.textContent=linkOf(row)==='unknown'?`Không lấy được dữ liệu mới · vị trí cuối lúc ${hhmmss(state.snapshot?.generated_at)} · (${row.x_m.toFixed(1)}, ${row.y_m.toFixed(1)}) m`
          :linkOf(row)!=='online'?`${links[linkOf(row)]} · nhận lần cuối ${hhmmss(row.connection.last_seen_at)} · (${row.x_m.toFixed(1)}, ${row.y_m.toFixed(1)}) m`
          :`${row.task_id||'Chưa phân công'} · ${phases[row.task_phase]||'—'}${route} · (${row.x_m.toFixed(1)}, ${row.y_m.toFixed(1)}) m`;
        info.append(name,detail);
        const status=document.createElement('span');status.className=`fleet-state playback-state state-${linkOf(row)!=='online'?'offline':row.operating_state}`;status.textContent=linkOf(row)!=='online'?links[linkOf(row)]:labels[row.operating_state]||row.operating_state;
        const battery=document.createElement('span');battery.className='battery';battery.textContent=`${row.battery_soc_pct.toFixed(1)}%`;
        line.append(icon,info,status,battery);return line;
      }));
    }
    const summary=$('#view-tracking .tracking-fleet .panel-heading p');
    if(summary)summary.textContent=`${rows.length} AGV · ${(state.snapshot?.alerts?.length||0)+rows.filter(row=>['fault','maintenance'].includes(row.operating_state)||linkOf(row)!=='online').length} cảnh báo`;
    renderOverview(rows);
  }
  function alertDetail(item){
    const d=item.details||{};
    if(item.type==='rack_proximity')return `${item.agv_ids[0]} · kệ ${item.rack_id} · khoảng hở ${d.clearance_m} m, dự báo ${d.predicted_clearance_m} m`;
    if(item.type==='agv_proximity')return `${item.agv_ids.join(' ↔ ')} · khoảng hở ${d.clearance_m} m, dự báo ${d.predicted_clearance_m} m`;
    if(item.type==='battery_drop')return `${item.agv_ids[0]} · pin ${d.from_soc_pct}% → ${d.current_soc_pct}% trong ${d.window_s} giây${d.current_edge_id?` · ${d.current_edge_id}`:''}`;
    if(item.type==='report_missing'||item.type==='report_overdue')return `${item.agv_ids[0]} · sự cố đã ${d.waited_s} giây mà chưa có biên bản`;
    if(item.type==='battery_reserve')return `${item.agv_ids[0]} · pin ${d.current_soc_pct}% → dự kiến ${d.after_return_pct}% khi về trạm; cần dự phòng ${d.reserve_pct}%`;
    if(item.type==='task_link_loss')return `${item.agv_ids[0]} · ${item.task_id} · ${d.connection==='offline'?'mất kết nối':'dữ liệu cũ'} ${d.data_age_s} giây`;
    if(item.type==='position_anomaly')return `${item.agv_ids[0]} · ${(d.reasons||[]).join(' ')}`;
    return `${item.agv_ids[0]}${item.task_id?` · ${item.task_id}`:''} · đứng yên ${d.stopped_s} giây trong pha ${phases[d.phase]||d.phase||'di chuyển'}`;
  }
  function renderAlerts(){
    const alerts=state.snapshot?.alerts||[];
    const stale=state.feedError;
    window.WarehouseMap?.updateAgvAlerts?.(alerts);
    const count=$('#trackingAlertCount');if(count)count.textContent=stale
      ?state.snapshot?`${alerts.length} cảnh báo từ dữ liệu cuối`:'Chưa cập nhật được cảnh báo'
      :`${alerts.length} cảnh báo đang xảy ra`;
    const bell=$('#notificationButton');
    if(bell){bell.querySelector('i').hidden=!alerts.length;bell.setAttribute('aria-label',alerts.length?`Thông báo: ${alerts.length} cảnh báo đang xảy ra`:'Thông báo: không có cảnh báo');bell.title=bell.getAttribute('aria-label')}
    const host=$('#trackingAlerts');if(!host)return;
    if(!alerts.length){const empty=document.createElement('p');empty.textContent=stale
      ?'Không cập nhật được cảnh báo; chưa xác minh được trạng thái hiện tại.':'Chưa có cảnh báo an toàn đang xảy ra.';host.replaceChildren(empty);return}
    const cards=alerts.map(item=>{
      const line=document.createElement('article');line.className=`tracking-alert ${item.severity}${stale?' telemetry-stale':''}`;
      const title=document.createElement('b');title.textContent=item.title;
      const detail=document.createElement('p');detail.textContent=alertDetail(item);
      const time=document.createElement('small');time.textContent=stale
        ?`Dữ liệu cuối lúc ${hhmmss(state.snapshot.generated_at)} · trạng thái hiện tại chưa xác minh`
        :`Từ ${hhmmss(item.started_at)} · ${item.severity==='critical'?'Khẩn cấp':'Cần theo dõi'}${item.acknowledged_by?` · ${item.acknowledged_by} đã xem`:''}`;
      line.append(title,detail,time);
      if(!item.acknowledged_at){const button=document.createElement('button');button.type='button';button.className='button button-outline button-small';button.textContent='Đã xem';button.disabled=stale;
        button.addEventListener('click',async()=>{button.disabled=true;try{await request(`/api/alerts/${encodeURIComponent(item.id)}/ack`,{method:'POST'});await poll()}
          catch(error){state.lastError=error.message;updateControls();button.disabled=false}});line.append(button)}
      return line;
    });
    if(stale){const notice=document.createElement('p');notice.className='tracking-alert-stale-note';
      notice.textContent='Mất kết nối máy chủ. Các cảnh báo dưới đây là dữ liệu cuối, chưa xác nhận còn xảy ra.';
      host.replaceChildren(notice,...cards)}else host.replaceChildren(...cards);
  }
  function renderOverview(rows){
    const cards=[...document.querySelectorAll('#view-overview > .metric-grid .metric-card')];
    const setMetric=(index,count,suffix)=>{const value=cards[index]?.querySelector('.metric-value');if(value){value.textContent=String(count).padStart(2,'0')+' ';const unit=document.createElement('small');unit.textContent=suffix;value.appendChild(unit)}};
    const active=rows.filter(row=>linkOf(row)==='online'&&row.operating_state==='working').length;
    const alerts=rows.filter(row=>['fault','maintenance','paused'].includes(row.operating_state)||linkOf(row)!=='online');
    const safety=state.snapshot?.alerts||[];
    setMetric(0,rows.length,'xe');setMetric(1,active,'xe');setMetric(3,alerts.length+safety.length,'cảnh báo');
    const totalFoot=cards[0]?.querySelector('.metric-foot');if(totalFoot)totalFoot.textContent=`${rows.length} xe từ kênh telemetry`;
    const activeFoot=cards[1]?.querySelector('.metric-foot');if(activeFoot)activeFoot.textContent=state.feedError?'Chưa có dữ liệu mới':'Cập nhật mỗi 2 giây';
    const alertFoot=cards[3]?.querySelector('.metric-foot');if(alertFoot)alertFoot.textContent=state.feedError?'Chưa xác nhận được cảnh báo mới':safety.length?`${safety[0].title} · xem Giám sát AGV`:alerts.length?`${alerts.map(row=>row.agv_id).join(', ')} cần theo dõi`:'Chưa có cảnh báo trong phiên';
    const fleetSummary=$('#view-overview .fleet-panel .panel-heading p');if(fleetSummary)fleetSummary.textContent=`${rows.length} phương tiện trong kịch bản`;
    const mapSummary=$('#view-overview .map-panel .panel-heading p');if(mapSummary)mapSummary.textContent=state.feedError?'Vị trí cuối đã nhận · chưa có dữ liệu mới':'Vị trí và lộ trình AGV · telemetry 2 giây/lần';
    const alertPanel=$('#view-overview .alerts-panel');if(alertPanel){
      const count=alertPanel.querySelector('.alert-count');if(count)count.textContent=`${alerts.length+safety.length} cảnh báo`;
      const first=alerts[0],item=alertPanel.querySelector('.alert-item');
      if(item){item.hidden=!first&&!safety.length;if(safety.length){
        const title=item.querySelector('b'),detail=item.querySelector('p'),note=item.querySelector('small');
        if(title)title.textContent=safety[0].title;
        if(detail)detail.textContent=alertDetail(safety[0]);
        if(note)note.textContent=safety[0].acknowledged_at?'Đã xem · điều kiện vẫn còn':'Cần xem tại Giám sát AGV';
      }else if(first){
        const title=item.querySelector('b'),detail=item.querySelector('p'),note=item.querySelector('small');
        const down=linkOf(first)!=='online';
        if(title)title.textContent=`${first.agv_id} · ${down?links[linkOf(first)]:labels[first.operating_state]}`;
        if(detail)detail.textContent=linkOf(first)==='unknown'?`Dữ liệu cuối lúc ${hhmmss(state.snapshot?.generated_at)}`
          :down?`Nhận lần cuối lúc ${hhmmss(first.connection.last_seen_at)}`:first.fault_code||`${phases[first.task_phase]||'Đang chờ xử lý'} · ${clock(first.elapsed_s)}`;
        if(note)note.textContent='Kênh telemetry mô phỏng';
      }}
      const foot=alertPanel.querySelector('.alert-foot');if(foot)foot.textContent=state.feedError?'Chưa xác nhận được trạng thái xe mới':safety.length?'Cảnh báo là nguy cơ từ telemetry, chưa phải sự cố đã xác nhận':alerts.length?'Theo dõi trạng thái xe trong phiên mô phỏng':'Không có sự cố trong phiên mô phỏng';
    }
  }
  function renderEvents(){
    const host=$('#eventLog');if(!host)return;
    const events=state.snapshot.events||[];
    host.classList.toggle('empty-events',events.length===0);
    host.replaceChildren(...events.map(event=>{
      const line=document.createElement('div');line.className='event-entry';
      const time=document.createElement('time');time.textContent=clock(event.elapsed_s);
      const message=document.createElement('span');message.textContent=`${event.agv_id} · ${eventLabels[event.event_type]||event.event_type}${event.reason_code?' · '+event.reason_code:''}`;
      line.append(time,message);return line;
    }));
  }
  function applySnapshot(snapshot){
    const previousTo=state.to;
    const interrupted=state.shown;
    state.snapshot=snapshot;state.lastError='';state.feedError=false;setUnavailable(false);
    const nextTo=new Map(snapshot.agvs.map(row=>[row.agv_id,row]));
    const nextFrom=new Map();
    let jumped=false;
    for(const [id,row] of nextTo){
      const shown=interrupted.get(id)||previousTo.get(id);
      if(shown&&Math.hypot(shown.x_m-row.x_m,shown.y_m-row.y_m)<=JUMP_M)nextFrom.set(id,shown);else{nextFrom.set(id,row);if(shown)jumped=true}
    }
    const moved=snapshot.agvs.some(row=>{const from=nextFrom.get(row.agv_id);return from&&(from.x_m!==row.x_m||from.y_m!==row.y_m)});
    state.from=nextFrom;state.to=nextTo;
    if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}
    if(state.smooth&&moved&&!jumped&&snapshot.feed?.mode==='running'){
      state.tweenMs=(snapshot.feed.interval_s||2)*1000;state.tweenStart=performance.now();state.lastPaint=0;
      paint(0);state.raf=requestAnimationFrame(frame);
    }else paint(1);
    const routes=snapshot.routes||[];
    const routeKey=routes.map(route=>route.route_id).join(',');
    if(routeKey!==state.routeKey&&window.WarehouseMap){
      state.routeKey=routeKey;
      window.WarehouseMap.updateActiveRoutes(routes.map(route=>({agv_id:route.agv_id,route_id:route.route_id})),
        routes.flatMap(route=>route.steps.map(step=>({...step,route_id:route.route_id,agv_id:route.agv_id}))));
    }
    renderFleet();renderAlerts();updateControls();
  }
  async function poll(){
    if(!token())return null;
    if(state.polling)return state.polling;
    state.polling=request('/api/agv/realtime').then(applySnapshot).catch(error=>{
      state.feedError=true;
      state.lastError=`Không cập nhật được telemetry. Vị trí xe là dữ liệu cuối lúc ${hhmmss(state.snapshot?.generated_at)}. ${error.message}`;
      setUnavailable(true);
      paintFinal();renderFleet();renderAlerts();updateControls();
    }).finally(()=>{state.polling=null});
    return state.polling;
  }
  async function load(){
    if(window.WarehouseMap&&!window.WarehouseMap.getData())await window.WarehouseMap.reload();
    await poll();return state.snapshot;
  }
  async function control(action,failure){
    try{await request('/api/simulation/control',{method:'POST',body:JSON.stringify({action})});await poll()}
    catch(error){state.lastError=error.message||failure;updateControls()}
  }
  async function toggle(){await load();return control(feed()?.mode==='running'?'pause':'start','Không điều khiển được phiên mô phỏng.')}
  async function reset(){
    if(!window.confirm('Đặt lại phiên vận hành? Xe về trạm và đồng hồ về 00:00. Nhiệm vụ đang chạy sẽ trở về Chờ ghép; nhiệm vụ đã xong hoặc đã hủy được giữ nguyên.'))return;
    await load();return control('reset','Không đặt lại được phiên mô phỏng.');
  }
  function stop(){
    if(state.raf)cancelAnimationFrame(state.raf);
    state.raf=0;state.snapshot=null;state.from=new Map();state.to=new Map();state.shown=new Map();state.routeKey='';state.lastError='';state.feedError=false;setUnavailable(true);
    renderAlerts();updateControls();
  }
  setupControls();
  window.AgvPlayback={load,toggle,reset,stop,reload:poll};
  setInterval(()=>{if(token())poll()},POLL_MS);
  if(token())load().catch(()=>{});
})();
