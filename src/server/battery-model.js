// Mô hình ước lượng pin cho một chuyến: xe → điểm lấy → điểm giao (→ trạm sạc để kiểm tra dự phòng).
// Dựa trên thông số D2, không phải mô hình học máy:
//   năng lượng di chuyển = quãng đường × Wh/m (nội suy tuyến tính giữa xe rỗng và đầy tải theo khối lượng hàng)
//   năng lượng nghỉ      = công suất nghỉ (W) × thời gian (di chuyển + bốc + dỡ)
// Hệ số tốc độ 0.9 trùng với bộ mô phỏng (xe chạy 90% tốc độ danh định) nên thời gian dài hơn ước lượng đường đi thuần.
const SPEED_FACTOR = 0.9;
const RESERVE_PERCENT = 20;
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');

const round = (value, digits = 2) => Number(Number(value).toFixed(digits));

function estimateTrip({ agv, empty, loaded, returnRoute, socPct, loadingS = LOAD_SECONDS, unloadingS = UNLOAD_SECONDS, reservePct = RESERVE_PERCENT }) {
  const capacity = Number(agv.battery_capacity_wh), usablePct = Number(agv.battery_usable_capacity_pct);
  if (!(capacity > 0) || !(usablePct > 0) || !(Number(agv.energy_consumption_empty_wh_per_m) > 0)) {
    return { ok: false, reason: 'D2 thiếu thông số năng lượng.' };
  }
  const idleW = Number(agv.idle_power_w || 0);
  const handlingS = Number(loadingS) + Number(unloadingS);
  const emptyTimeS = Number(empty.estimated_time_s) / SPEED_FACTOR;
  const loadedTimeS = Number(loaded.estimated_time_s) / SPEED_FACTOR;
  const returnTimeS = returnRoute ? Number(returnRoute.estimated_time_s) / SPEED_FACTOR : 0;
  const idleToDropoffWh = idleW * (emptyTimeS + loadedTimeS + handlingS) / 3600;
  const toDropoffWh = Number(empty.estimated_energy_wh) + Number(loaded.estimated_energy_wh) + idleToDropoffWh;
  const returnWh = returnRoute ? Number(returnRoute.estimated_energy_wh) + idleW * returnTimeS / 3600 : 0;
  const totalWh = toDropoffWh + returnWh;
  if (!Number.isFinite(totalWh)) return { ok: false, reason: 'Không ước lượng được năng lượng chuyến đi.' };
  const availableWh = capacity * Math.min(Number(socPct), usablePct) / 100;
  const afterDropoffPct = (availableWh - toDropoffWh) / capacity * 100;
  const afterReturnPct = (availableWh - totalWh) / capacity * 100;
  return {
    ok: true,
    energy_to_pickup_wh: round(Number(empty.estimated_energy_wh)),
    energy_delivery_wh: round(Number(loaded.estimated_energy_wh)),
    energy_idle_wh: round(idleToDropoffWh),
    energy_to_dropoff_wh: round(toDropoffWh),
    energy_return_wh: round(returnWh),
    energy_total_wh: round(totalWh),
    duration_to_dropoff_s: round(emptyTimeS + loadedTimeS + handlingS, 1),
    soc_before_pct: round(Number(socPct), 1),
    soc_after_dropoff_pct: round(afterDropoffPct, 1),
    soc_after_return_pct: round(afterReturnPct, 1),
    reserve_pct: reservePct,
    feasible: afterReturnPct >= reservePct
  };
}

module.exports = { estimateTrip, SPEED_FACTOR, RESERVE_PERCENT };
