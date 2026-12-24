(function initAgvManagement(){
  const view=document.getElementById('view-agvs');
  if(!view)return;

  const fieldGroups=[
    {title:'Nhận dạng và tích hợp',fields:[
      ['agv_id','Mã AGV','text'],['model','Model','text'],['manufacturer','Nhà sản xuất','text'],
      ['drive_type','Kiểu truyền động','select',['differential','omnidirectional']],
      ['communication_protocol','Giao thức','select',['MQTT','OPC UA','HTTP']],['firmware_version','Firmware','text'],
      ['enabled','Cho phép vận hành','select',['true','false']]
    ]},
    {title:'Kích thước, tải trọng và chuyển động',fields:[
      ['width_m','Rộng (m)','number'],['length_m','Dài (m)','number'],['height_m','Cao (m)','number'],
      ['empty_weight_kg','Khối lượng rỗng (kg)','number'],['max_payload_kg','Tải tối đa (kg)','number'],
      ['max_speed_mps','Tốc độ tối đa (m/s)','number'],['nominal_speed_mps','Tốc độ danh định (m/s)','number'],
      ['max_acceleration_mps2','Gia tốc tối đa (m/s²)','number'],['max_deceleration_mps2','Giảm tốc tối đa (m/s²)','number'],
      ['min_turning_radius_m','Bán kính quay (m)','number'],['safe_distance_m','Khoảng cách an toàn (m)','number']
    ]},
    {title:'Pin và mô hình tiêu thụ năng lượng',fields:[
      ['battery_chemistry','Loại pin','select',['LiFePO4','NMC']],['battery_nominal_voltage_v','Điện áp (V)','number'],
      ['battery_capacity_ah','Dung lượng (Ah)','number'],['battery_capacity_wh','Năng lượng (Wh)','number','readonly'],
      ['battery_usable_capacity_pct','Dung lượng sử dụng (%)','number'],['max_charge_power_w','Công suất sạc tối đa (W)','number'],
      ['max_discharge_power_w','Công suất xả tối đa (W)','number'],['charging_efficiency_pct','Hiệu suất sạc (%)','number'],
      ['energy_consumption_empty_wh_per_m','Tiêu thụ không tải (Wh/m)','number'],['energy_consumption_loaded_wh_per_m','Tiêu thụ có tải (Wh/m)','number'],
      ['idle_power_w','Công suất chờ (W)','number'],['charging_station_id','Trạm sạc mặc định','text']
    ]},
    {title:'Định vị và vị trí khởi tạo',fields:[
      ['localization_type','Công nghệ định vị','select',['LiDAR SLAM','QR + encoder','RFID']],['position_accuracy_m','Sai số vị trí (m)','number'],
      ['initial_map_id','Mã bản đồ','text'],['initial_node_id','Node ban đầu','text'],['initial_x_m','Tọa độ X (m)','number'],
      ['initial_y_m','Tọa độ Y (m)','number'],['initial_heading_deg','Hướng ban đầu (°)','number']
    ]}
  ];
  const allFields=fieldGroups.flatMap(group=>group.fields);
  const labels=Object.fromEntries(allFields.map(field=>[field[0],field[1]]));
  let agvs=[];

  const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const token=()=>sessionStorage.getItem('agvSessionToken')||'';
  const currentUser=()=>{try{return JSON.parse(sessionStorage.getItem('agvSessionUser')||'null')}catch{return null}};
  const isAdmin=()=>currentUser()?.role==='admin';
  const notify=message=>{if(typeof toast==='function')toast(message)};
  async function api(url,options={}){
    const response=await fetch(url,{...options,headers:{Authorization:`Bearer ${token()}`,...(options.body?{'Content-Type':'application/json'}:{}),...(options.headers||{})}});
    const data=await response.json().catch(()=>({error:'Phản hồi máy chủ không hợp lệ.'}));
    if(!response.ok){const error=new Error(data.error||'Không thể xử lý yêu cầu.');error.details=data.errors||[];error.issues=data.issues||[];throw error}
    return data;
  }
  function applyRole(){document.querySelectorAll('.agv-admin-only').forEach(element=>element.classList.toggle('hidden',!isAdmin()))}
  function metric(id,value,unit){const element=document.getElementById(id);if(element)element.innerHTML=`${value} <small>${unit}</small>`}
  function render(){
    const query=(document.getElementById('agvManagementSearch')?.value||'').trim().toLowerCase();
    const filtered=agvs.filter(agv=>[agv.agv_id,agv.model,agv.manufacturer].some(value=>String(value).toLowerCase().includes(query)));
    const rows=document.getElementById('agvManagementRows');
    rows.innerHTML=filtered.map(agv=>`<tr>
      <td><b>${escapeHtml(agv.agv_id)}</b><small>${escapeHtml(agv.model)} · ${escapeHtml(agv.manufacturer)}</small></td>
      <td><b>${agv.width_m} × ${agv.length_m} × ${agv.height_m} m</b><small>${escapeHtml(agv.drive_type)}</small></td>
      <td><b>${agv.max_payload_kg} kg</b><small>Xe rỗng ${agv.empty_weight_kg} kg</small></td>
      <td><b class="battery-spec">${agv.battery_capacity_wh} Wh</b><small>${agv.battery_nominal_voltage_v} V · ${agv.battery_capacity_ah} Ah · ${escapeHtml(agv.battery_chemistry)}</small></td>
      <td><b>${agv.nominal_speed_mps} m/s</b><small>Tối đa ${agv.max_speed_mps} m/s · an toàn ${agv.safe_distance_m} m</small></td>
      <td><b>${escapeHtml(agv.localization_type)}</b><small>${escapeHtml(agv.initial_map_id)} / ${escapeHtml(agv.initial_node_id)} · (${agv.initial_x_m}, ${agv.initial_y_m})</small></td>
      <td><span class="${agv.enabled&&!agv.disable_after_task?'agv-enabled-badge':'agv-disabled-badge'}">${agv.disable_after_task?'Chờ tạm ngưng':agv.enabled?'Đang bật':'Tạm ngưng'}</span></td>
      <td><div class="agv-table-actions"><button data-agv-action="detail" data-id="${escapeHtml(agv.agv_id)}">Chi tiết</button>${isAdmin()?`<button data-agv-action="edit" data-id="${escapeHtml(agv.agv_id)}">Sửa</button><button class="${agv.enabled?'agv-toggle-off':''}" data-agv-action="toggle" data-id="${escapeHtml(agv.agv_id)}" data-enabled="${agv.enabled}">${agv.disable_after_task?'Hủy hẹn':agv.enabled?'Tạm ngưng':'Bật'}</button><button class="agv-delete" data-agv-action="delete" data-id="${escapeHtml(agv.agv_id)}">Xóa</button>`:''}</div></td>
    </tr>`).join('');
    document.getElementById('agvEmptyState').classList.toggle('hidden',filtered.length>0);
    document.getElementById('agvListSummary').textContent=`${filtered.length} / ${agvs.length} AGV trong kho thông tin D2`;
    metric('agvTotalMetric',String(agvs.length).padStart(2,'0'),'xe');
    metric('agvEnabledMetric',String(agvs.filter(agv=>agv.enabled).length).padStart(2,'0'),'xe');
    metric('agvDisabledMetric',String(agvs.filter(agv=>!agv.enabled).length).padStart(2,'0'),'xe');
    metric('agvBatteryMetric',(agvs.reduce((sum,agv)=>sum+Number(agv.battery_capacity_wh||0),0)/1000).toFixed(1),'kWh');
  }
  async function loadAgvs(){
    applyRole();
    try{agvs=(await api('/api/agvs')).agvs||[];render()}catch(error){document.getElementById('agvListSummary').textContent=error.message;notify(error.message)}
  }
  function modalShell(title,body,modalClass=''){
    const overlay=document.createElement('div');overlay.className='agv-modal-overlay';
    overlay.innerHTML=`<div class="agv-modal ${modalClass}" role="dialog" aria-modal="true"><div class="agv-modal-head"><div><span class="section-kicker">PROCESS 2.1</span><h2>${escapeHtml(title)}</h2></div><button class="agv-modal-close" type="button" aria-label="Đóng">×</button></div>${body}</div>`;
    document.body.appendChild(overlay);
    const close=()=>overlay.remove();overlay.querySelector('.agv-modal-close').addEventListener('click',close);overlay.addEventListener('click',event=>{if(event.target===overlay)close()});
    const escapeHandler=event=>{if(event.key==='Escape'){close();document.removeEventListener('keydown',escapeHandler)}};document.addEventListener('keydown',escapeHandler);
    return {overlay,close};
  }
  function inputHtml(field,record){
    const [name,label,type,choicesOrMode,maybeMode]=field,mode=type==='select'?maybeMode:choicesOrMode;
    const value=record?.[name]??(name==='enabled'?true:'');
    if(type==='select')return `<label class="agv-form-field">${escapeHtml(label)}<select name="${name}">${choicesOrMode.map(choice=>`<option value="${escapeHtml(choice)}" ${String(value)===String(choice)?'selected':''}>${escapeHtml(choice)}</option>`).join('')}</select></label>`;
    return `<label class="agv-form-field">${escapeHtml(label)}<input name="${name}" type="${type}" ${type==='number'?'step="any"':''} value="${escapeHtml(value)}" ${mode==='readonly'?'readonly':''}></label>`;
  }
  function readForm(form){
    const result={};
    for(const [name,,type] of allFields){const value=new FormData(form).get(name);result[name]=type==='number'?(String(value).trim()===''?'':Number(value)):type==='select'&&name==='enabled'?value==='true':String(value??'').trim()}
    return result;
  }
  function bindBatteryCalculation(form){
    const voltage=form.elements.battery_nominal_voltage_v,capacity=form.elements.battery_capacity_ah,energy=form.elements.battery_capacity_wh;
    const update=()=>{const wh=Number(voltage.value)*Number(capacity.value);energy.value=Number.isFinite(wh)&&wh>0?Number(wh.toFixed(2)):''};
    voltage.addEventListener('input',update);capacity.addEventListener('input',update);
  }
  function openForm(record){
    if(!isAdmin())return;
    const editing=Boolean(record),body=`<form class="agv-form" id="agvConfigForm">${fieldGroups.map(group=>`<section class="agv-form-section"><h3>${escapeHtml(group.title)}</h3><div class="agv-form-grid">${group.fields.map(field=>inputHtml(field,record)).join('')}</div></section>`).join('')}<p class="agv-form-error" id="agvFormError"></p><div class="agv-form-actions"><button type="button" class="button button-outline" data-cancel>Hủy</button><button type="submit" class="button button-primary">${editing?'Lưu cập nhật':'Tạo AGV'}</button></div></form>`;
    const {overlay,close}=modalShell(editing?`Cập nhật ${record.agv_id}`:'Thêm AGV mới',body),form=overlay.querySelector('form'),error=overlay.querySelector('#agvFormError');
    if(editing)form.elements.agv_id.readOnly=true;
    bindBatteryCalculation(form);overlay.querySelector('[data-cancel]').addEventListener('click',close);
    form.addEventListener('submit',async event=>{event.preventDefault();error.textContent='';try{const payload=readForm(form),url=editing?`/api/agvs/${encodeURIComponent(record.agv_id)}`:'/api/agvs',method=editing?'PUT':'POST';await api(url,{method,body:JSON.stringify(payload)});close();await loadAgvs();notify(editing?'Đã cập nhật AGV.':'Đã tạo AGV mới.')}catch(err){error.textContent=[err.message,...err.details.slice(0,8)].join('\n')}});
  }
  function openDetails(agv){
    const body=`<div class="agv-detail-grid"><div class="agv-detail-item"><span>Trạng thái</span><b>${agv.disable_after_task?'Chờ tạm ngưng sau nhiệm vụ':agv.enabled?'Đang bật':'Tạm ngưng'}</b></div>${allFields.map(([name,label])=>`<div class="agv-detail-item"><span>${escapeHtml(label)}</span><b>${escapeHtml(agv[name])}</b></div>`).join('')}</div>`;
    modalShell(`Thông tin ${agv.agv_id}`,body,'agv-detail-modal');
  }
  async function handleRowAction(event){
    const button=event.target.closest('[data-agv-action]');if(!button)return;
    try{
      const id=button.dataset.id,agv=(await api(`/api/agvs/${encodeURIComponent(id)}`)).agv;
      if(button.dataset.agvAction==='detail')openDetails(agv);
      if(button.dataset.agvAction==='edit')openForm(agv);
      if(button.dataset.agvAction==='delete'){
        if(!confirm(`Xóa ${id} khỏi đội xe? Lịch sử hoạt động của xe vẫn được giữ. Nếu chỉ muốn cho xe nghỉ, hãy dùng Tạm ngưng.`))return;
        await api(`/api/agvs/${encodeURIComponent(id)}`,{method:'DELETE'});await loadAgvs();notify(`Đã xóa ${id}.`);return;
      }
      if(button.dataset.agvAction==='toggle'){
        if(agv.disable_after_task){if(!confirm(`Hủy hẹn tạm ngưng ${id}?`))return;await api(`/api/agvs/${encodeURIComponent(id)}/disable-after-task`,{method:'DELETE'});await loadAgvs();notify(`Đã hủy hẹn tạm ngưng ${id}.`);return}
        if(!agv.enabled){if(!confirm(`Bật lại ${id}?`))return;await api(`/api/agvs/${encodeURIComponent(id)}`,{method:'PUT',body:JSON.stringify({enabled:true})});await loadAgvs();notify(`Đã bật ${id}.`);return}
        if(!confirm(`Tạm ngưng ${id}? Nếu xe đang có nhiệm vụ, hệ thống sẽ tạm ngưng sau khi hoàn thành.`))return;
        const result=await api(`/api/agvs/${encodeURIComponent(id)}/disable-after-task`,{method:'POST'});await loadAgvs();notify(result.deferred?`Đã hẹn tạm ngưng ${id} sau nhiệm vụ.`:`Đã tạm ngưng ${id}.`);
      }
    }catch(error){notify(error.message)}
  }
  function normalizeHeader(value){return String(value??'').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/g,'d').replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'')}
  function parseCsv(text){
    const clean=String(text).replace(/^\uFEFF/,''),firstLine=clean.split(/\r?\n/,1)[0]||'',delimiter=(firstLine.match(/;/g)||[]).length>(firstLine.match(/,/g)||[]).length?';':',';
    const rows=[];let row=[],field='',quoted=false,line=1,rowLine=1;
    for(let index=0;index<clean.length;index++){const char=clean[index];if(char==='"'){if(quoted&&clean[index+1]==='"'){field+='"';index++}else quoted=!quoted}else if(char===delimiter&&!quoted){row.push(field);field=''}else if(char==='\n'||char==='\r'){if(char==='\r'&&clean[index+1]==='\n')index++;line++;if(quoted)field+='\n';else{row.push(field);field='';if(row.some(cell=>String(cell).trim()!==''))rows.push({values:row,line:rowLine});row=[];rowLine=line}}else field+=char}
    row.push(field);if(row.some(cell=>String(cell).trim()!==''))rows.push({values:row,line:rowLine});if(rows.length<2)throw new Error('File chưa có dữ liệu AGV.');
    const headers=rows[0].values.map(normalizeHeader);return rows.slice(1).map(({values,line})=>({...Object.fromEntries(headers.map((header,index)=>[header,values[index]??''])),__row_number:line}));
  }
  function loadXlsxLibrary(){
    if(window.XLSX)return Promise.resolve();
    return new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/vendor/xlsx.full.min.js';script.onload=resolve;script.onerror=()=>reject(new Error('Không tải được bộ đọc Excel.'));document.head.appendChild(script)});
  }
  async function readImportRows(file){
    const extension=(file.name.split('.').pop()||'').toLowerCase();
    if(extension==='csv')return parseCsv(await file.text());
    if(['xlsx','xls'].includes(extension)){await loadXlsxLibrary();const workbook=window.XLSX.read(await file.arrayBuffer(),{type:'array'}),sheet=workbook.Sheets.AGVs||workbook.Sheets[workbook.SheetNames[0]];if(!sheet)throw new Error('File Excel không có sheet AGVs.');const grid=window.XLSX.utils.sheet_to_json(sheet,{header:1,defval:'',raw:true,blankrows:true}),firstRow=window.XLSX.utils.decode_range(sheet['!ref']).s.r+1,headers=(grid[0]||[]).map(normalizeHeader);return grid.slice(1).flatMap((values,index)=>values.some(value=>String(value??'').trim()!=='')?[{...Object.fromEntries(headers.map((header,column)=>[header,values[column]??''])),__row_number:firstRow+index+1}]:[])}
    throw new Error('Chỉ hỗ trợ CSV, XLSX hoặc XLS.');
  }
  async function importFile(file){
    const result=document.getElementById('agvImportResult');result.classList.remove('hidden','error');result.textContent='Đang kiểm tra dữ liệu...';
    try{const rows=await readImportRows(file),data=await api('/api/agvs/import',{method:'POST',body:JSON.stringify({rows})});result.textContent=`Đã kiểm tra và cập nhật ${file.name}: tạo ${data.created}, cập nhật ${data.updated}, tổng ${data.total} AGV.`;await loadAgvs();notify('Import AGV thành công.')}catch(error){result.classList.add('error');if(error.issues?.length)renderImportIssues(result,error.issues,file.name);else result.textContent=[error.message,...error.details].join(' ')}
  }
  function renderImportIssues(container,issues,fileName){
    container.innerHTML=`<b>File ${escapeHtml(fileName)} có ${issues.length} lỗi. Chưa cập nhật AGV nào.</b><div class="agv-import-errors"><table><thead><tr><th>Dòng</th><th>Cột</th><th>Giá trị</th><th>Cần sửa</th></tr></thead><tbody>${issues.map(issue=>`<tr><td>${escapeHtml(issue.row??'—')}</td><td>${escapeHtml(issue.column??'—')}</td><td>${escapeHtml(issue.value)}</td><td>${escapeHtml(issue.message)}</td></tr>`).join('')}</tbody></table></div><button type="button" class="button button-outline button-small">Tải danh sách lỗi CSV</button>`;
    container.querySelector('button').addEventListener('click',()=>{
      const quote=value=>`"${String(value??'').replace(/"/g,'""')}"`;
      const lines=[['Dòng','Cột','Giá trị','Cần sửa'],...issues.map(issue=>[issue.row??'',issue.column??'',issue.value,issue.message])];
      const blob=new Blob(['\uFEFF'+lines.map(row=>row.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
      const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`${fileName.replace(/\.[^.]+$/,'')}-loi-agv.csv`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }

  document.querySelector('[data-view="agvs"]')?.addEventListener('click',loadAgvs);
  document.getElementById('agvManagementSearch')?.addEventListener('input',render);
  document.getElementById('agvManagementRows')?.addEventListener('click',handleRowAction);
  document.getElementById('createAgv')?.addEventListener('click',()=>openForm(null));
  document.getElementById('importAgvFile')?.addEventListener('click',()=>document.getElementById('agvFileInput').click());
  document.getElementById('agvFileInput')?.addEventListener('change',async event=>{const file=event.target.files?.[0];if(file)await importFile(file);event.target.value=''});
  new MutationObserver(()=>{if(view.classList.contains('active'))loadAgvs()}).observe(view,{attributes:true,attributeFilter:['class']});
})();
