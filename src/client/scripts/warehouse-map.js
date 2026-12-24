(function initWarehouseMap(){
  const NS='http://www.w3.org/2000/svg';
  const state={map:null,agvs:[],telemetry:new Map(),simulationTelemetry:new Map(),alertByAgv:new Map(),activeRouteSteps:[],simulationRoutes:[],simulationBlockedEdges:new Set(),simulationDroppedCargo:null,validation:null,highlightedEdges:new Set(),loaded:false,loading:null};
  const token=()=>sessionStorage.getItem('agvSessionToken')||'';
  const currentUser=()=>{try{return JSON.parse(sessionStorage.getItem('agvSessionUser')||'null')}catch{return null}};
  const isAdmin=()=>currentUser()?.role==='admin';
  const notify=message=>{if(typeof toast==='function')toast(message)};
  const format=value=>new Intl.NumberFormat('vi-VN',{maximumFractionDigits:2}).format(Number(value||0));
  const svg=(tag,attributes={},text='')=>{const element=document.createElementNS(NS,tag);for(const [key,value] of Object.entries(attributes))element.setAttribute(key,String(value));if(text!==''&&text!==null)element.textContent=String(text);return element};
  async function api(url,options={}){
    const response=await fetch(url,{...options,headers:{Authorization:`Bearer ${token()}`,...(options.body?{'Content-Type':'application/json'}:{}),...(options.headers||{})}});
    const data=await response.json().catch(()=>({error:'Phản hồi máy chủ không hợp lệ.'}));
    if(!response.ok){const error=new Error(data.error||'Không thể xử lý yêu cầu.');error.taskImpact=data.task_impact;throw error}
    return data;
  }
  function scales(map){
    const plot=map.render.plot_bounds,cs=map.coordinate_system;
    return {
      x:value=>plot.x+Number(value)/Number(cs.width_m)*plot.width,
      y:value=>plot.y+(Number(cs.height_m)-Number(value))/Number(cs.height_m)*plot.height,
      w:value=>Number(value)/Number(cs.width_m)*plot.width,
      h:value=>Number(value)/Number(cs.height_m)*plot.height
    };
  }
  function appendText(parent,x,y,text,className,anchor='middle'){
    const node=svg('text',{x,y,class:className,'text-anchor':anchor,'dominant-baseline':'middle'},text);parent.appendChild(node);return node;
  }
  function renderRack(layer,rack,s){
    const x=s.x(rack.x_m),y=s.y(Number(rack.y_m)+Number(rack.height_m)),width=s.w(rack.width_m),height=s.h(rack.height_m);
    const group=svg('g',{'data-rack-id':rack.id});group.appendChild(svg('rect',{x,y,width,height,class:'map-rack'}));
    const bays=Math.max(1,Number(rack.bays||1)),levels=Math.max(1,Number(rack.levels||1));
    for(let bay=1;bay<bays;bay++)group.appendChild(svg('line',{x1:x+width*bay/bays,y1:y,x2:x+width*bay/bays,y2:y+height,class:'rack-cell'}));
    for(let level=1;level<levels;level++)group.appendChild(svg('line',{x1:x,y1:y+height*level/levels,x2:x+width,y2:y+height*level/levels,class:'rack-cell'}));
    const boxWidth=Math.min(74,width*.34),boxHeight=32;group.appendChild(svg('rect',{x:x+width/2-boxWidth/2,y:y+height/2-boxHeight/2,width:boxWidth,height:boxHeight,rx:4,class:'rack-label-box'}));appendText(group,x+width/2,y+height/2,rack.label,'rack-label');layer.appendChild(group);
  }
  function renderZone(layer,zone,s){
    const x=s.x(zone.x_m),y=s.y(Number(zone.y_m)+Number(zone.height_m)),width=s.w(zone.width_m),height=s.h(zone.height_m);
    layer.appendChild(svg('rect',{x,y,width,height,fill:zone.color||'#eaf5ff',class:'map-zone'}));appendText(layer,x+width/2,y+24,zone.label,'map-zone-label');
  }
  function renderServicePoints(layer,map,nodeById,s){
    for(const node of map.nodes.filter(item=>/^D[12]-\d+$/i.test(item.id))){
      const x=s.x(node.x_m),y=s.y(node.y_m),width=87,height=29;layer.appendChild(svg('rect',{x:x-width/2,y:y-height/2,width,height,class:'service-box'}));appendText(layer,x,y,node.id,'map-label');
    }
    for(const dock of map.docks||[]){const node=nodeById.get(dock.node_id);if(!node)continue;const x=s.x(node.x_m),y=s.y(node.y_m),width=80,height=29;layer.appendChild(svg('rect',{x:x-width/2,y:y-height/2,width,height,class:'dock-box'}));appendText(layer,x,y,dock.label,'map-label')}
    for(const station of map.stations||[]){const node=nodeById.get(station.node_id);if(!node)continue;const x=s.x(node.x_m),y=s.y(node.y_m),width=76,height=34;layer.appendChild(svg('rect',{x:x-width/2,y:y-height/2,width,height,class:'station-box'}));appendText(layer,x,y,station.label,'map-label')}
    const start=nodeById.get('N-START');if(start){const x=s.x(start.x_m),y=s.y(start.y_m);layer.appendChild(svg('circle',{cx:x,cy:y,r:16,class:'start-marker'}));appendText(layer,x,y,'START','start-label')}
  }
  const labelOffset=context=>context==='simulation'?[28,-26]:[15,-13];
  function renderAgvs(layer,s,live,context){
    for(const agv of state.agvs){
      const sample=live?(context==='simulation'?state.simulationTelemetry:state.telemetry).get(agv.agv_id):null;
      const xM=sample?.x_m??agv.initial_x_m,yM=sample?.y_m??agv.initial_y_m;
      if(!Number.isFinite(Number(xM))||!Number.isFinite(Number(yM)))continue;
      const x=s.x(xM),y=s.y(yM),disabled=agv.enabled===false,heading=Number(sample?.heading_deg??agv.initial_heading_deg??0);
      const group=svg('g',{class:'agv-symbol','data-agv-id':agv.agv_id,'data-operating-state':sample?.operating_state||'initial',
        'data-alert-level':context==='simulation'?'':state.alertByAgv.get(agv.agv_id)||'',transform:`translate(${x} ${y}) rotate(${heading})`});
      // Cùng biểu tượng dễ đọc ở Giám sát và Mô phỏng. Kích thước vật lý D2 dùng ở backend.
      group.appendChild(svg('rect',{x:-11,y:-9,width:22,height:18,rx:5,class:`agv-body${disabled?' disabled':''}`}));
      group.appendChild(svg('path',{d:'M -3 -5 L 7 0 L -3 5 Z',class:`agv-arrow${disabled?' disabled':''}`}));
      layer.appendChild(group);
      const [dx,dy]=labelOffset(context);
      appendText(layer,x+dx,y+dy,agv.agv_id,'agv-label','start').setAttribute('data-agv-label-id',agv.agv_id);
    }
  }
  function renderActiveRoutes(layer,s,context){
    if(!state.map)return;
    const byId=new Map(state.map.nodes.map(node=>[node.id,node]));
    for(const step of context==='simulation'?state.simulationRoutes:state.activeRouteSteps){const from=byId.get(step.from_node_id),to=byId.get(step.to_node_id);if(!from||!to)continue;
      layer.appendChild(svg('line',{x1:s.x(from.x_m),y1:s.y(from.y_m),x2:s.x(to.x_m),y2:s.y(to.y_m),class:'agv-active-route','data-route-agv-id':step.agv_id}));
    }
  }
  function updateMarkers(container){
    if(!state.map)return;
    const root=container.querySelector('.warehouse-map-svg');if(!root)return;
    const s=scales(state.map);
    for(const [id,sample] of container.dataset.mapContext==='simulation'?state.simulationTelemetry:state.telemetry){
      const marker=[...root.querySelectorAll('.agv-symbol')].find(node=>node.getAttribute('data-agv-id')===id);
      const label=[...root.querySelectorAll('.agv-label')].find(node=>node.getAttribute('data-agv-label-id')===id);
      if(!marker)continue;
      const x=s.x(sample.x_m),y=s.y(sample.y_m);
      marker.setAttribute('transform',`translate(${x} ${y}) rotate(${Number(sample.heading_deg||0)})`);
      marker.setAttribute('data-operating-state',sample.operating_state||'initial');
      let ring=marker.querySelector('.fault-ring');
      if(sample.operating_state==='fault') { if(!ring){ring=svg('circle',{cx:0,cy:0,r:container.dataset.mapContext==='simulation'?34:17,class:'fault-ring'});marker.prepend(ring)} }
      else ring?.remove();
      const link=sample.connection?.status||'online';
      marker.setAttribute('data-connection',link);
      const alertLevel=container.dataset.mapContext==='simulation'?'':state.alertByAgv.get(id)||'';
      marker.setAttribute('data-alert-level',alertLevel);
      let title=marker.querySelector('title');if(!title){title=svg('title');marker.prepend(title)}
      const linkLabel=link==='offline'?'mất kết nối':link==='unknown'?'chưa cập nhật':'dữ liệu cũ';
      title.textContent=sample.battery_soc_pct==null?id:`${id} · pin ${format(sample.battery_soc_pct)}% · ${format(sample.speed_mps)} m/s${sample.task_id?` · ${sample.task_id}`:''}${sample.operating_state==='charging'?' · đang sạc':''}${sample.fault_code?` · lỗi ${sample.fault_code}`:''}${alertLevel?' · cảnh báo an toàn':''}${link==='online'?'':` · ${linkLabel}`}`;
      const [dx,dy]=labelOffset(container.dataset.mapContext);
      if(label){label.setAttribute('x',x+dx);label.setAttribute('y',y+dy);label.setAttribute('data-connection',link);label.textContent=link==='online'?(sample.operating_state==='fault'?`${id} ⚠ SỰ CỐ`:sample.operating_state==='charging'&&container.dataset.mapContext==='simulation'?(sample.returned_to_station?`${id} ⚡ Đang sạc`:`${id} ⚡`):alertLevel?`${id} ⚠`:id):`${id} · ${linkLabel}`}
    }
  }
  function updateRouteLayer(container){
    const layer=container.querySelector('.agv-active-routes');if(!layer||!state.map)return;
    layer.replaceChildren();renderActiveRoutes(layer,scales(state.map),container.dataset.mapContext);
  }
  function renderDroppedCargo(root,s,cargo){
    const label=`Điểm rơi ${cargo.edge_id} · tải ban đầu ${format(cargo.weight_kg)} kg`;
    const mark=svg('g',{class:'simulation-dropped-cargo',transform:`translate(${s.x(cargo.x_m)} ${s.y(cargo.y_m)})`,'aria-label':label});
    mark.append(svg('title',{},label),
      svg('path',{d:'M 0 0 L -17 -14 H -22',fill:'none',stroke:'#9a3412','stroke-width':2}),
      svg('rect',{x:-35,y:-21,width:13,height:13,rx:2,fill:'#ffedd5',stroke:'#9a3412','stroke-width':2}));
    appendText(mark,-40,-10,label,'simulation-cargo-label','end');
    root.appendChild(mark);
  }
  // Nhân viên mang pin ra chỗ xe hết pin: chỉ cập nhật lớp này, không vẽ lại cả sơ đồ.
  function updateStaff(container){
    const root=container.querySelector('.warehouse-map-svg');if(!root||!state.map)return;
    const staff=state.simulationStaff;let mark=root.querySelector('.simulation-staff');
    if(!staff){mark?.remove();return}
    const s=scales(state.map),label=staff.label||(staff.installed?'Đã lắp pin · chờ chạy thử':staff.arrived?'Nhân viên đang thay pin':'Nhân viên mang pin ra');
    const kind=staff.kind||'battery';
    if(mark&&mark.getAttribute('data-kind')!==kind){mark.remove();mark=null}
    if(!mark){
      mark=svg('g',{class:'simulation-staff','data-kind':kind});
      // Nhân viên thay pin: biểu tượng pin. Xe nâng: thân xe, trụ nâng và càng.
      const icon=kind==='forklift'?[svg('rect',{x:15,y:27,width:9,height:7,rx:1,fill:'#1d4ed8'}),
          svg('path',{d:'M 26 22 V 34 H 31',fill:'none',stroke:'#1d4ed8','stroke-width':2}),
          svg('circle',{cx:17,cy:36,r:2,fill:'#1d4ed8'}),svg('circle',{cx:23,cy:36,r:2,fill:'#1d4ed8'})]
        :[svg('rect',{x:16,y:26,width:11,height:8,rx:1,fill:'#1d4ed8'}),svg('rect',{x:27,y:28,width:2,height:4,fill:'#1d4ed8'})];
      mark.append(svg('title'),svg('path',{d:'M 0 0 L 16 22',fill:'none',stroke:'#1d4ed8','stroke-width':2}),
        svg('circle',{cx:22,cy:30,r:12,fill:'#dbeafe',stroke:'#1d4ed8','stroke-width':2}),...icon);
      appendText(mark,38,35,label,'simulation-staff-label','start');
      root.appendChild(mark);
    }
    mark.querySelector('title').textContent=label;mark.querySelector('.simulation-staff-label').textContent=label;
    mark.style.transform=`translate(${s.x(staff.x_m)}px, ${s.y(staff.y_m)}px)`;
  }
  function renderMap(container){
    const map=state.map;if(!container||!map)return;
    const live=container.dataset.mapContext!=='configuration';
    const s=scales(map),view=map.render.svg_view_box,plot=map.render.plot_bounds,nodeById=new Map(map.nodes.map(node=>[node.id,node]));container.replaceChildren();
    const root=svg('svg',{viewBox:`0 0 ${view.width} ${view.height}`,class:'warehouse-map-svg',role:'img','aria-label':`${map.name}, bản đồ dữ liệu ${map.map_id}`});
    const defs=svg('defs');const marker=svg('marker',{id:'warehouse-arrow',viewBox:'0 0 10 10',refX:8,refY:5,markerWidth:5,markerHeight:5,orient:'auto-start-reverse'});marker.appendChild(svg('path',{d:'M 0 0 L 10 5 L 0 10 Z',class:'direction-arrow'}));defs.appendChild(marker);const activeMarker=svg('marker',{id:'warehouse-arrow-active',viewBox:'0 0 10 10',refX:8,refY:5,markerWidth:5,markerHeight:5,orient:'auto-start-reverse'});activeMarker.appendChild(svg('path',{d:'M 0 0 L 10 5 L 0 10 Z',class:'direction-arrow highlighted'}));defs.appendChild(activeMarker);root.appendChild(defs);
    root.appendChild(svg('rect',{x:0,y:0,width:view.width,height:view.height,fill:'#fff'}));appendText(root,plot.x,74,map.render.title,'map-title','start');
    const grid=svg('g',{'aria-label':`Lưới ${map.grid.cell_size_m} mét`});const stepX=s.w(map.grid.cell_size_m),stepY=s.h(map.grid.cell_size_m);
    for(let x=plot.x;x<=plot.x+plot.width+.1;x+=stepX)grid.appendChild(svg('line',{x1:x,y1:plot.y,x2:x,y2:plot.y+plot.height,stroke:'#f1f3f4','stroke-width':1}));
    for(let y=plot.y;y<=plot.y+plot.height+.1;y+=stepY)grid.appendChild(svg('line',{x1:plot.x,y1:y,x2:plot.x+plot.width,y2:y,stroke:'#f1f3f4','stroke-width':1}));root.appendChild(grid);
    const zones=svg('g');for(const zone of map.zones||[])renderZone(zones,zone,s);root.appendChild(zones);
    const routes=svg('g',{'aria-label':'Graph điều hướng'});
    for(const edge of map.edges||[]){
      if(edge.enabled===false)continue;
      const from=nodeById.get(edge.from),to=nodeById.get(edge.to);
      if(!from||!to)continue;
      const highlighted=state.highlightedEdges.has(edge.id);
      const markerUrl=`url(#${highlighted?'warehouse-arrow-active':'warehouse-arrow'})`;
      const blocked=container.dataset.mapContext==='simulation'&&state.simulationBlockedEdges.has(edge.id);
      const attributes={x1:s.x(from.x_m),y1:s.y(from.y_m),x2:s.x(to.x_m),y2:s.y(to.y_m),class:`map-route${highlighted?' highlighted':''}${blocked?' traffic-blocked':''}`,'data-edge-id':edge.id};
      if(blocked){const title=svg('title',{},`${edge.id} · Phong tỏa do AGV sự cố`);const line=svg('line',attributes);line.appendChild(title);routes.appendChild(line);continue}
      if(edge.render_arrow!==false){
        attributes['marker-end']=markerUrl;
        if(edge.direction==='bidirectional')attributes['marker-start']=markerUrl;
      }
      routes.appendChild(svg('line',attributes));
    }
    root.appendChild(routes);
    if(live){const activeRoutes=svg('g',{class:'agv-active-routes','aria-label':'Lộ trình AGV đang hoạt động'});renderActiveRoutes(activeRoutes,s,container.dataset.mapContext);root.appendChild(activeRoutes)}
    const racks=svg('g');for(const rack of map.racks||[])renderRack(racks,rack,s);root.appendChild(racks);
    const service=svg('g');renderServicePoints(service,map,nodeById,s);root.appendChild(service);
    const agvs=svg('g',{'aria-label':'Vị trí AGV'});renderAgvs(agvs,s,live,container.dataset.mapContext);root.appendChild(agvs);
    const nodes=svg('g');for(const node of map.nodes){const hit=svg('circle',{cx:s.x(node.x_m),cy:s.y(node.y_m),r:5,class:'node-hit','data-node-id':node.id});const title=svg('title',{},`${node.id} · (${node.x_m}, ${node.y_m}) m`);hit.appendChild(title);nodes.appendChild(hit)}root.appendChild(nodes);
    if(container.dataset.mapContext==='simulation'&&state.simulationDroppedCargo)renderDroppedCargo(root,s,state.simulationDroppedCargo);
    root.appendChild(svg('rect',{x:plot.x,y:plot.y,width:plot.width,height:plot.height,class:'map-border'}));container.appendChild(root);
    if(container.dataset.mapContext==='simulation')updateStaff(container);
  }
  function renderAllMaps(){document.querySelectorAll('.warehouse-map').forEach(renderMap)}
  function fillSelect(select,items,selected){if(!select)return;select.replaceChildren(...items.map(item=>{const option=document.createElement('option');option.value=item.id;option.textContent=item.label;if(item.id===selected)option.selected=true;return option}))}
  function renderConfiguration(){
    const map=state.map,checked=state.validation;if(!map||!checked)return;
    document.querySelectorAll('.warehouse-admin-only').forEach(element=>element.classList.toggle('hidden',!isAdmin()));
    const set=(id,value)=>{const element=document.getElementById(id);if(element)element.innerHTML=value};
    set('warehouseSizeMetric',`${format(map.coordinate_system.width_m)} × ${format(map.coordinate_system.height_m)} <small>m</small>`);set('warehouseGridMetric',`${format(map.grid.cell_size_m)} <small>m / ô</small>`);set('warehouseGraphMetric',`${checked.stats.nodes} <small>node · ${checked.stats.edges} edge</small>`);set('warehouseVersionMetric',`v${map.version}`);
    const title=document.getElementById('warehouseMapTitle');if(title)title.textContent=map.name;const subtitle=document.getElementById('warehouseMapSubtitle');if(subtitle)subtitle.textContent=`${map.map_id} · ${map.coordinate_system.width_m} × ${map.coordinate_system.height_m} m · ${map.grid.columns*map.grid.rows} ô dữ liệu`;
    const updated=document.getElementById('warehouseMapUpdated');if(updated)updated.textContent=`Cập nhật ${new Date(map.updated_at).toLocaleString('vi-VN')}`;
    document.querySelectorAll('[data-warehouse-summary]').forEach(element=>element.textContent=`${map.name} · Khu vực ${map.coordinate_system.width_m} × ${map.coordinate_system.height_m} m`);
    const trackingSummary=document.querySelector('#view-tracking .tracking-map-panel .panel-heading p');if(trackingSummary)trackingSummary.textContent=`${map.name} · Khu vực ${map.coordinate_system.width_m} × ${map.coordinate_system.height_m} m`;
    const trackingStatus=document.querySelector('#view-tracking .heading-status');if(trackingStatus)trackingStatus.innerHTML='<i class="live-dot"></i> Map D3 · sẵn sàng nhận telemetry';
    const badge=document.getElementById('warehouseValidationBadge');if(badge){badge.className=`warehouse-validation-badge ${checked.valid?'valid':'invalid'}`;badge.textContent=checked.valid?'D3 hợp lệ':'D3 có lỗi'}
    const d2Issues=checked.agv_reference_issues||[],details=document.getElementById('warehouseValidationDetails');if(details)details.innerHTML=[
      `<div class="warehouse-check ${checked.valid?'':'error'}"><i>${checked.valid?'✓':'!'}</i><div><b>Schema và phạm vi</b><small>${checked.valid?'Tọa độ, kích thước và tham chiếu hợp lệ.':checked.errors.slice(0,3).join(' ')}</small></div></div>`,
      `<div class="warehouse-check ${d2Issues.length?'error':''}"><i>${d2Issues.length?'!':'✓'}</i><div><b>Liên kết D2 ↔ D3</b><small>${d2Issues.length?d2Issues.slice(0,4).join(' '):`${state.agvs.length} AGV đã gắn map, node và trạm sạc.`}</small></div></div>`,
      `<div class="warehouse-check"><i>✓</i><div><b>Graph điều hướng</b><small>${checked.stats.one_way_edges} đường một chiều · ${checked.stats.nodes} node · ${checked.stats.edges} edge.</small></div></div>`
    ].join('');
    const locations=[...(map.nodes||[]).map(node=>({id:node.id,label:`${node.id} · (${node.x_m}, ${node.y_m})`}))];fillSelect(document.getElementById('routeFrom'),locations,state.agvs[0]?.initial_node_id||'N-START');fillSelect(document.getElementById('routeTo'),locations,'DOCK-1');fillSelect(document.getElementById('routeAgv'),state.agvs.map(agv=>({id:agv.agv_id,label:`${agv.agv_id} · ${agv.model}`})),state.agvs[0]?.agv_id);
  }
  async function load(){
    if(state.loading)return state.loading;
    state.loading=(async()=>{try{const [mapResponse,agvResponse]=await Promise.all([api('/api/warehouse/maps/current'),api('/api/agvs')]);state.map=mapResponse.map;state.validation=mapResponse.validation||{};state.agvs=agvResponse.agvs||[];state.loaded=true;renderConfiguration();renderAllMaps()}catch(error){document.querySelectorAll('.warehouse-map').forEach(container=>{container.textContent='';const message=document.createElement('div');message.className='warehouse-map-error';message.textContent=error.message;container.appendChild(message)});notify(error.message)}finally{state.loading=null}})();return state.loading;
  }
  async function estimate(){
    const result=document.getElementById('routeEstimateResult');if(!result)return;result.className='route-estimate-result';result.textContent='Đang tính lộ trình...';
    try{const data=await api('/api/warehouse/routes/estimate',{method:'POST',body:JSON.stringify({agv_id:document.getElementById('routeAgv').value,from:document.getElementById('routeFrom').value,to:document.getElementById('routeTo').value,payload_kg:Number(document.getElementById('routePayload').value||0)})});state.highlightedEdges=new Set(data.edge_path||[]);renderAllMaps();result.className='route-estimate-result success';result.innerHTML=`<b>${format(data.distance_m)} m · ${format(data.estimated_time_s)} giây</b><br>Năng lượng dự kiến: ${format(data.estimated_energy_wh)} Wh<br>${data.node_path.join(' → ')}`}
    catch(error){state.highlightedEdges.clear();renderAllMaps();result.className='route-estimate-result error';result.textContent=error.message}
  }
  function exportMap(){if(!state.map)return;const blob=new Blob([JSON.stringify(state.map,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`${state.map.map_id}-v${state.map.version}.json`;link.click();URL.revokeObjectURL(url)}
  function showMapImpact(impact){
    let panel=document.getElementById('warehouseTaskImpact');
    if(!panel){panel=document.createElement('div');panel.id='warehouseTaskImpact';panel.className='warehouse-task-impact';document.getElementById('warehouseValidationDetails').after(panel)}
    panel.replaceChildren();
    const heading=document.createElement('b');heading.textContent=impact.affected.length?`${impact.affected.length} nhiệm vụ đang chờ cần sửa trước khi đổi bản đồ`:`${impact.waiting_count} nhiệm vụ đang chờ sẽ được cập nhật theo bản đồ mới`;panel.appendChild(heading);
    if(impact.affected.length){const list=document.createElement('ul');for(const item of impact.affected){const row=document.createElement('li');row.textContent=`${item.task_id}: ${item.reasons.join('; ')}`;list.appendChild(row)}panel.appendChild(list)}
    panel.classList.toggle('error',impact.affected.length>0);
  }
  async function importMap(file){
    try{const candidate=JSON.parse(await file.text()),checked=await api('/api/warehouse/maps/validate',{method:'POST',body:JSON.stringify(candidate)});if(!checked.valid)throw new Error(`D3 không hợp lệ: ${checked.errors.slice(0,4).join(' ')}`);showMapImpact(checked.task_impact);if(checked.task_impact.affected.length){notify('Hãy sửa các nhiệm vụ được liệt kê trước khi cập nhật bản đồ.');return}if(!confirm(`Cập nhật ${candidate.map_id} từ file ${file.name}? ${checked.task_impact.waiting_count} nhiệm vụ đang chờ sẽ được cập nhật theo phiên bản mới.`))return;const saved=await api(`/api/warehouse/maps/${encodeURIComponent(candidate.map_id)}`,{method:'PUT',body:JSON.stringify(candidate)});state.loaded=false;await load();showMapImpact({waiting_count:saved.updated_waiting_tasks,affected:[]});notify('Đã cập nhật map D3.')}catch(error){if(error.taskImpact)showMapImpact(error.taskImpact);notify(error.message)}
  }
  document.querySelector('[data-view="warehouse"]')?.addEventListener('click',load);document.getElementById('estimateWarehouseRoute')?.addEventListener('click',estimate);document.getElementById('exportWarehouseMap')?.addEventListener('click',exportMap);document.getElementById('importWarehouseMap')?.addEventListener('click',()=>document.getElementById('warehouseMapFile')?.click());document.getElementById('warehouseMapFile')?.addEventListener('change',async event=>{const file=event.target.files?.[0];if(file)await importMap(file);event.target.value=''});
  const appPage=document.getElementById('appPage');if(appPage)new MutationObserver(()=>{if(!appPage.classList.contains('hidden'))load()}).observe(appPage,{attributes:true,attributeFilter:['class']});
  window.WarehouseMap={reload:load,render:renderAllMaps,
    updateAgvTelemetry(positions=[],unverifiedIds=[]){const next=new Map(positions.map(position=>[position.agv_id,position]));
      for(const id of unverifiedIds)if(state.telemetry.has(id))next.set(id,state.telemetry.get(id));
      state.telemetry=next;document.querySelectorAll('.warehouse-map:not([data-map-context])').forEach(updateMarkers)},
    updateAgvAlerts(alerts=[]){state.alertByAgv=new Map();for(const alert of alerts)for(const id of alert.agv_ids||[]){
      if(alert.severity==='critical'||!state.alertByAgv.has(id))state.alertByAgv.set(id,alert.severity)}
      const unverified=new Set(alerts.filter(item=>item.type==='position_anomaly').flatMap(item=>item.agv_ids||[]));
      document.querySelectorAll('.warehouse-map:not([data-map-context])').forEach(container=>{
        updateMarkers(container);
        container.querySelectorAll('.agv-symbol').forEach(marker=>{
          const id=marker.getAttribute('data-agv-id'),invalid=unverified.has(id);
          marker.setAttribute('data-position-unverified',String(invalid));
          marker.setAttribute('data-alert-level',state.alertByAgv.get(id)||'');
          marker.setAttribute('visibility',invalid&&!state.telemetry.has(id)?'hidden':'visible');
          if(invalid&&state.telemetry.has(id))marker.querySelector('title').textContent=`${id} · vị trí mới chưa xác minh; đang hiển thị vị trí hợp lệ cuối`;
        });
        container.querySelectorAll('.agv-label').forEach(label=>{
          const id=label.getAttribute('data-agv-label-id'),invalid=unverified.has(id);
          label.setAttribute('visibility',invalid&&!state.telemetry.has(id)?'hidden':'visible');
          if(invalid)label.textContent=`${id} ⚠ vị trí chưa xác minh`;
          else if(!state.telemetry.has(id))label.textContent=id;
        });
      })},
    updateSimulationTelemetry(positions=[]){state.simulationTelemetry=new Map(positions.map(position=>[position.agv_id,position]));document.querySelectorAll('.warehouse-map[data-map-context="simulation"]').forEach(updateMarkers)},
    updateActiveRoutes(positions=[],steps=[]){const ids=new Set(positions.map(position=>position.route_id).filter(Boolean));state.activeRouteSteps=steps.filter(step=>ids.has(step.route_id));document.querySelectorAll('.warehouse-map:not([data-map-context])').forEach(updateRouteLayer)},
    updateSimulationRoutes(positions=[],steps=[]){const ids=new Set(positions.map(position=>position.route_id).filter(Boolean));state.simulationRoutes=steps.filter(step=>ids.has(step.route_id));document.querySelectorAll('.warehouse-map[data-map-context="simulation"]').forEach(updateRouteLayer)},
    updateSimulationBlockedEdges(edgeIds=[]){const next=new Set(edgeIds);if(next.size===state.simulationBlockedEdges.size&&[...next].every(id=>state.simulationBlockedEdges.has(id)))return;state.simulationBlockedEdges=next;document.querySelectorAll('.warehouse-map[data-map-context="simulation"]').forEach(renderMap)},
    updateSimulationDroppedCargo(cargo=null){const previous=state.simulationDroppedCargo;if(previous?.elapsed_s===cargo?.elapsed_s&&previous?.edge_id===cargo?.edge_id&&previous?.x_m===cargo?.x_m&&previous?.y_m===cargo?.y_m&&previous?.weight_kg===cargo?.weight_kg)return;state.simulationDroppedCargo=cargo;document.querySelectorAll('.warehouse-map[data-map-context="simulation"]').forEach(renderMap)},
    updateSimulationStaff(staff=null){state.simulationStaff=staff;document.querySelectorAll('.warehouse-map[data-map-context="simulation"]').forEach(updateStaff)},
    getData(){return state.map?JSON.parse(JSON.stringify(state.map)):null}};
})();
