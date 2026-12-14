"use strict";

const fieldsByType = {
  imu: ["ax", "ay", "az", "gx", "gy", "gz"],
};
const envScales = {
  temperature: {
    title: "온도", unit: "°C", min: 10, max: 40, capped: true,
    bands: [
      { tone: "cool", label: "서늘", limit: 20, range: "20 °C 미만" },
      { tone: "comfort", label: "쾌적", limit: 26, inclusive: true, range: "20–26 °C" },
      { tone: "warm", label: "더움", range: "26 °C 초과" },
    ],
  },
  humidity: {
    title: "상대습도", unit: "%", min: 0, max: 100,
    bands: [
      { tone: "cool", label: "건조", limit: 40, range: "40% 미만" },
      { tone: "comfort", label: "쾌적", limit: 60, inclusive: true, range: "40–60%" },
      { tone: "warm", label: "습함", range: "60% 초과" },
    ],
  },
  discomfort: {
    title: "불쾌지수", unit: "", min: 55, max: 95, capped: true,
    bands: [
      { tone: "cool", label: "낮음", limit: 68, range: "68 미만" },
      { tone: "moderate", label: "보통", limit: 75, range: "68–75 미만" },
      { tone: "warm", label: "높음", limit: 80, range: "75–80 미만" },
      { tone: "high", label: "매우 높음", range: "80 이상" },
    ],
  },
};
const stateLabels = {
  door: { closed: "닫힘", open: "열림" },
  vent: { off: "꺼짐", on: "켜짐" },
};
const alertLabels = {
  overheat: "과열", co2_high: "CO₂ 급증", overload: "전력 과부하",
  over_capacity: "정원 초과", door_open_long: "문 열림 지속", fall: "낙상",
};
const rooms = new Map();
const devices = new Map();
const alertNodes = new Map();
const ui = Object.fromEntries(
  ["login", "login-error", "session", "prefix", "role", "logout", "dashboard",
   "connection", "alerts", "no-alerts", "no-devices", "rooms"].map(id => [id, document.getElementById(id)]),
);
const clock = new Intl.DateTimeFormat("ko-KR", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
const values = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 3 });
const indexValue = new Intl.NumberFormat("ko-KR", {
  minimumFractionDigits: 1, maximumFractionDigits: 1, roundingMode: "trunc",
});
const occupancyPercent = new Intl.NumberFormat("ko-KR", {
  style: "percent", maximumFractionDigits: 1, roundingMode: "trunc",
});
const occupancyCrowding = .8;
const metricAlertColor = "#bd5425";
const co2Windows = [5, 30];
const longHistoryLimit = 1801;
const dayMs = 86_400_000;
let session;
let powerOverloadWatts;
let co2AlertPpm;
let ventStaleMs;
let serverClock = Date.now() - performance.now();

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function showTime(element, timestamp) {
  element.textContent = timestamp == null ? "데이터 없음" : clock.format(timestamp);
  if (timestamp != null) element.dateTime = new Date(timestamp).toISOString();
}

function getRoom(name) {
  if (!rooms.has(name)) {
    const room = node("section");
    room.append(node("h2", name));
    ui.rooms.append(room);
    rooms.set(name, room);
  }
  return rooms.get(name);
}

function addChart(container, field, states) {
  const figure = node("figure");
  const caption = node("figcaption", field);
  const canvas = node("canvas");
  canvas.setAttribute("role", "img");
  figure.append(caption, canvas);
  container.append(figure);
  return { field, states, figure, caption, canvas, points: [], unit: "", latest: undefined };
}

function addOccupancyChart(container) {
  const chart = addChart(container, "count", null);
  const { figure, caption, canvas } = chart;
  figure.className = "occupancy-panel";
  caption.className = "occupancy-heading";
  canvas.className = "occupancy-history";

  const status = node("span", "수신 대기", "occupancy-status");
  caption.replaceChildren(node("span", "현재 재실 인원"), status);

  const count = node("span", "—", "occupancy-count");
  const capacity = node("span", " / —명", "occupancy-capacity");
  const rate = node("span", "—%", "occupancy-rate");
  const excess = node("span", "", "occupancy-excess");
  excess.hidden = true;
  const totals = node("div", "", "occupancy-totals");
  totals.append(count, capacity);
  const utilization = node("div", "", "occupancy-utilization");
  utilization.append(rate, excess);

  const readout = node("div", "", "occupancy-readout");
  readout.append(totals, utilization);
  const meter = node("div", "", "occupancy-meter");
  meter.setAttribute("role", "meter");
  meter.setAttribute("aria-label", "정원 대비 점유율");
  meter.setAttribute("aria-valuemin", "0");
  meter.setAttribute("aria-valuemax", "100");
  meter.setAttribute("aria-hidden", "true");
  const fill = node("div", "", "occupancy-fill");
  meter.append(fill);

  const crowdingMark = occupancyPercent.format(occupancyCrowding);
  figure.style.setProperty("--occupancy-crowding", crowdingMark);
  const scale = node("div", "", "occupancy-scale");
  scale.setAttribute("aria-hidden", "true");
  scale.append(node("span", "0%"), node("span", crowdingMark, "occupancy-crowding"), node("span", "100%"));

  figure.insertBefore(readout, canvas);
  figure.insertBefore(meter, canvas);
  figure.insertBefore(scale, canvas);
  chart.occupancy = { figure, status, count, capacity, rate, excess, meter, fill };
  return chart;
}

function updateOccupancy(panel, { count, capacity }) {
  const ratio = capacity > 0 ? count / capacity : null;
  const overCapacity = count > capacity;
  let tone = "neutral";
  let label = "정원 0명";
  if (overCapacity) {
    tone = "exceeded";
    label = "정원 초과";
  } else if (ratio != null) {
    tone = ratio >= occupancyCrowding ? "crowded" : "available";
    label = count === capacity ? "만석" : tone === "crowded" ? "혼잡" : "여유";
  }

  let rate = ratio == null ? "—%" : occupancyPercent.format(ratio);
  if (overCapacity && ratio != null && (!Number.isFinite(ratio) || rate === "100%")) rate = ">100%";
  panel.figure.dataset.tone = tone;
  panel.count.textContent = formatValue(count);
  panel.capacity.textContent = ` / ${formatValue(capacity)}명`;
  panel.status.textContent = label;
  panel.rate.textContent = rate;
  panel.excess.hidden = !overCapacity;
  panel.excess.textContent = overCapacity ? `${formatValue(count - capacity)}명 초과` : "";

  const fill = Math.min(1, ratio ?? 0) * 100;
  panel.fill.style.width = `${fill}%`;
  panel.meter.setAttribute("aria-hidden", String(ratio == null));
  panel.meter.setAttribute("aria-valuenow", String(fill));
  panel.meter.setAttribute("aria-valuetext", `${rate} · ${label}`);
}

function addMetricChart(container, field, { title, unit, axisTitle, threshold, thresholdName }) {
  const chart = addChart(container, field, null);
  chart.figure.className = "metric-panel";
  chart.caption.className = "metric-heading";
  chart.caption.replaceChildren(node("span", title));
  chart.axisTitle = axisTitle;
  chart.threshold = threshold;
  if (threshold != null) {
    chart.thresholdLabel = `${thresholdName} ${formatValue(threshold)} ${unit}`;
    chart.caption.append(node("span", chart.thresholdLabel, "metric-limit"));
  }
  const metric = node("div", "", "metric-value");
  chart.readout = node("span", "—");
  metric.append(chart.readout, node("span", ` ${unit}`, "metric-unit"));
  chart.figure.insertBefore(metric, chart.canvas);
  return chart;
}

function addStateChart(container, deviceId, labels) {
  const chart = addChart(container, "state", Object.keys(labels));
  const { figure, caption, canvas } = chart;
  figure.className = "metric-panel state-panel";
  caption.className = "metric-heading";
  chart.axisTitle = "상태";
  chart.stateLabels = labels;
  const title = node("span");
  const button = node("button", "", "state-toggle");
  button.type = "button";
  canvas.id = `state-history-${encodeURIComponent(deviceId)}`;
  button.setAttribute("aria-controls", canvas.id);
  caption.replaceChildren(title, button);

  const readout = node("div", "수신 대기", "metric-value state-readout");
  figure.insertBefore(readout, canvas);
  chart.stateReadout = readout;

  function showHistory(show) {
    title.textContent = show ? "상태 이력" : "현재 상태";
    button.textContent = show ? "현재 상태 보기" : "이력 보기";
    button.setAttribute("aria-expanded", String(show));
    readout.hidden = show;
    canvas.hidden = !show;
  }

  showHistory(session.stateHistory.has(deviceId));
  button.addEventListener("click", () => {
    const show = canvas.hidden;
    if (show) session.stateHistory.add(deviceId);
    else session.stateHistory.delete(deviceId);
    showHistory(show);
    if (show) renderCharts();
  });
  return chart;
}

function addCo2Chart(container, deviceId) {
  const chart = addMetricChart(container, "co2", {
    title: "현재 CO₂ 농도", unit: "ppm", axisTitle: "CO₂ (ppm)",
    threshold: co2AlertPpm, thresholdName: "CO₂ 경보 기준",
  });
  chart.canvas.className = "co2-history";
  chart.windowMinutes = session.co2View.get(deviceId) ?? co2Windows[0];
  const options = node("div", "", "co2-window");
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", "CO₂ 조회 기간");
  const buttons = co2Windows.map(minutes => {
    const button = node("button", `${minutes}분`);
    button.type = "button";
    button.setAttribute("aria-pressed", String(minutes === chart.windowMinutes));
    button.addEventListener("click", () => {
      chart.windowMinutes = minutes;
      session.co2View.set(deviceId, minutes);
      buttons.forEach(option => option.setAttribute("aria-pressed", String(option === button)));
      renderCharts();
    });
    return button;
  });
  options.append(...buttons);
  const toolbar = node("div", "", "co2-toolbar");
  chart.figure.insertBefore(toolbar, chart.canvas);
  toolbar.append(chart.readout.parentElement, options);
  chart.ventLegend = node("div", "환기 가동", "vent-legend");
  chart.ventLegend.hidden = true;
  chart.figure.append(chart.ventLegend);
  return chart;
}

function addEnergyPanel(container) {
  const figure = node("figure", "", "metric-panel");
  const caption = node("figcaption", "", "metric-heading");
  caption.append(node("span", "오늘 에너지 사용량"), node("span", "한국 시간", "power-panel-context"));

  const metric = node("div", "", "metric-value");
  const readout = node("span", "—");
  const unit = node("span", " Wh", "metric-unit");
  metric.append(readout, unit);

  const plot = node("div", "", "energy-plot");
  const scale = node("div", "", "energy-scale");
  scale.setAttribute("aria-hidden", "true");
  const ticks = [node("span"), node("span"), node("span")];
  scale.append(...ticks);

  const bars = node("ol", "", "energy-bars");
  bars.setAttribute("role", "list");
  bars.setAttribute("aria-label", "시간별 에너지 사용량");
  const hours = Array.from({ length: 24 }, (_, hour) => {
    const bar = node("li", "", "energy-bar");
    const fill = node("span", "", "energy-bar-fill");
    const interval = `${String(hour).padStart(2, "0")}:00–${String(hour + 1).padStart(2, "0")}:00`;
    const label = node("span", "", "energy-bar-label");
    bar.append(fill, label);
    bars.append(bar);
    return { bar, fill, interval, label };
  });
  const noData = node("p", "사용량을 계산할 측정값이 없습니다.", "energy-empty");
  const axis = node("div", "", "energy-axis");
  axis.setAttribute("aria-hidden", "true");
  axis.append(...["00시", "06시", "12시", "18시", "24시"].map(text => node("span", text)));
  plot.append(scale, bars, noData, axis);
  figure.append(caption, metric, plot);
  container.append(figure);
  const panel = { readout, unit, hours, ticks, noData, bars, scale, axis };
  renderEnergy(panel, []);
  return panel;
}

function renderEnergy(panel, hourlyWh) {
  const measured = hourlyWh.filter(wh => wh != null);
  const total = measured.reduce((sum, wh) => Math.min(sum + wh, Number.MAX_VALUE), 0);
  const totalInKwh = total >= 1000;
  panel.readout.textContent = measured.length ? formatValue(totalInKwh ? total / 1000 : total) : "—";
  panel.unit.textContent = totalInKwh ? " kWh" : " Wh";
  panel.noData.hidden = measured.length > 0;
  panel.bars.hidden = panel.scale.hidden = panel.axis.hidden = measured.length === 0;
  if (!measured.length) return;

  const maximum = Math.max(1, ...measured);
  const axisInKwh = maximum >= 1000;
  const useAxisUnit = wh => `${formatValue(axisInKwh ? wh / 1000 : wh)} ${axisInKwh ? "kWh" : "Wh"}`;
  [maximum, maximum / 2, 0].forEach((value, index) => {
    panel.ticks[index].textContent = useAxisUnit(value);
  });
  panel.hours.forEach(({ bar, fill, interval, label }, index) => {
    const wh = hourlyWh[index];
    const description = `${interval} · ${wh == null ? "측정 없음" : useAxisUnit(wh)}`;
    bar.dataset.measured = String(wh != null);
    bar.title = label.textContent = description;
    fill.style.height = `${(wh ?? 0) / maximum * 100}%`;
  });
}

function updateEnergy(panel, usage, now) {
  if (!usage || usage.revision <= (panel.revision ?? 0) || now >= usage.day_start + dayMs) return;
  panel.revision = usage.revision;
  panel.dayStart = usage.day_start;
  renderEnergy(panel, usage.hourly_wh);
}

function addGauge(container, scale) {
  const { title, unit, min, max, capped, bands } = scale;
  const gauge = node("figure", "", "env-gauge");
  const caption = node("figcaption", title, "env-gauge-title");
  const status = node("span", "수신 대기", "env-gauge-status");

  const dial = node("div", "", "env-gauge-dial");
  const track = node("div", "", "env-gauge-track");
  const pointer = node("div", "", "env-gauge-pointer");
  const readout = node("div", "", "env-gauge-readout");
  const measurement = node("span", "—");
  let start = 0;
  const stops = bands.map(band => {
    const end = ((band.limit ?? max) - min) / (max - min) * 180;
    const segment = `var(--gauge-${band.tone}) ${start}deg ${end}deg`;
    start = end;
    return segment;
  });
  track.style.setProperty("--gauge-bands", stops.join(", "));
  track.setAttribute("aria-hidden", "true");
  pointer.setAttribute("aria-hidden", "true");
  pointer.hidden = true;
  readout.append(measurement);
  if (unit) readout.append(node("span", ` ${unit}`, "env-gauge-unit"));
  dial.append(track, pointer, readout);

  const endpoints = node("div", "", "env-gauge-endpoints");
  endpoints.setAttribute("aria-hidden", "true");
  endpoints.append(node("span", `${capped ? "≤" : ""}${min}`), node("span", `${capped ? "≥" : ""}${max}`));
  const display = node("div", "", "env-gauge-display");
  display.append(dial, endpoints);

  const legend = node("ul", "", "env-gauge-legend");
  legend.setAttribute("role", "list");
  for (const band of bands) {
    const key = node("li", "", "env-gauge-key");
    key.dataset.tone = band.tone;
    key.append(node("span", band.label, "env-gauge-key-label"), node("span", band.range, "env-gauge-range"));
    legend.append(key);
  }
  gauge.append(caption, status, display, legend);
  container.append(gauge);
  return { scale, pointer, measurement, status };
}

function updateGauge(gauge, value, formatted) {
  const { scale: { min, max, bands }, pointer, measurement, status } = gauge;
  const band = bands.find(({ limit, inclusive }) =>
    limit === undefined || value < limit || (inclusive && value === limit),
  );
  const fraction = Math.max(0, Math.min(1, (value - min) / (max - min)));
  pointer.style.setProperty("--gauge-angle", `${(fraction - 0.5) * 180}deg`);
  pointer.hidden = false;
  measurement.textContent = formatted;
  status.textContent = band.label;
  status.dataset.tone = band.tone;
}

function updateEnvGauges(gauges, { temperature, humidity }) {
  const scaledTemperature = temperature * 1.8;
  const discomfort = scaledTemperature - 0.55 * (1 - humidity / 100) * (scaledTemperature - 26) + 32;
  updateGauge(gauges.temperature, temperature, formatValue(temperature));
  updateGauge(gauges.humidity, humidity, formatValue(humidity));
  updateGauge(gauges.discomfort, discomfort, indexValue.format(discomfort));
}

function isLaterReading(reading, previous) {
  return !previous || reading.received_at > previous.received_at
    || (reading.received_at === previous.received_at && reading.seq > previous.seq);
}

function updateDevice(summary) {
  let device = devices.get(summary.device_id);
  if (!device) {
    const card = node("article", "", "device");
    const title = node("h3", summary.device_id);
    const status = node("span", "", "status");
    const time = node("time");
    const header = node("div", "", "device-header");
    header.append(title, status, time);
    const meta = node("p", "", "device-meta");
    meta.hidden = true;
    const isEnv = summary.type === "env";
    const isPower = summary.type === "power";
    const isVent = summary.type === "vent";
    const isCo2 = summary.type === "co2";
    const binaryLabels = stateLabels[summary.type];
    const hasPowerChart = isPower || isVent;
    const chartGroup = node("div", "", hasPowerChart || isCo2 || binaryLabels ? "metric-panels" : isEnv ? "env-gauges" : "charts");
    const gauges = isEnv ? Object.fromEntries(Object.entries(envScales).map(([field, scale]) => [
      field, addGauge(chartGroup, scale),
    ])) : null;
    const charts = new Map();
    if (summary.type === "occupancy") {
      charts.set("count", addOccupancyChart(chartGroup));
    } else if (isCo2) {
      charts.set("co2", addCo2Chart(chartGroup, summary.device_id));
    } else if (binaryLabels) {
      charts.set("state", addStateChart(chartGroup, summary.device_id, binaryLabels));
    } else {
      for (const field of fieldsByType[summary.type] ?? []) {
        charts.set(field, addChart(chartGroup, field, null));
      }
    }
    if (hasPowerChart) {
      charts.set("power", addMetricChart(chartGroup, "power", {
        title: "현재 전력", unit: "W", axisTitle: "전력 (W)",
        threshold: isPower ? powerOverloadWatts : undefined, thresholdName: "과부하 기준",
      }));
    }
    const energy = isPower ? addEnergyPanel(chartGroup) : null;
    card.append(header, meta);
    if (isVent && session.role === "manager") {
      const controls = node("div", "", "controls");
      const on = node("button", "환기 켜기");
      const off = node("button", "환기 끄기");
      const feedback = node("span");
      feedback.setAttribute("role", "status");
      const buttons = [on, off];
      on.addEventListener("click", () => sendCommand(summary.device_id, "on", buttons, feedback));
      off.addEventListener("click", () => sendCommand(summary.device_id, "off", buttons, feedback));
      controls.append(on, off, feedback);
      card.append(controls);
    }
    card.append(chartGroup);
    const historyLimit = isCo2 || isVent ? longHistoryLimit : summary.type === "imu" ? 1200 : 500;
    device = { card, status, time, charts, gauges, energy, meta, historyLimit, type: summary.type, seen: new Set() };
    devices.set(summary.device_id, device);
    ui["no-devices"].hidden = true;
  }
  if (summary.room !== device.room) {
    const previousRoom = rooms.get(device.room);
    getRoom(summary.room).append(device.card);
    if (previousRoom && previousRoom.children.length === 1) {
      previousRoom.remove();
      rooms.delete(device.room);
    }
    device.room = summary.room;
  }
  if (summary.status) {
    device.status.textContent = summary.status;
    device.status.dataset.state = summary.status;
  }
  if (summary.last_seen != null && (device.lastSeen == null || summary.last_seen >= device.lastSeen)) {
    device.lastSeen = summary.last_seen;
  }
  showTime(device.time, device.lastSeen);
  return device;
}

function addPoint(chart, at, value, unit, sequence) {
  if (typeof unit === "string") chart.unit = unit;
  const numeric = chart.states ? chart.states.indexOf(value) : value;
  chart.points.push([at, numeric, sequence]);
  chart.latest = value;
}

function addReading(reading, device) {
  if (device.energy) updateEnergy(device.energy, reading.energy_usage, serverClock + performance.now());
  if (device.seen.has(reading.seq)) return;
  device.seen.add(reading.seq);
  const seenLimit = device.type === "imu" ? 512 : Math.max(512, device.historyLimit);
  if (device.seen.size > seenLimit) device.seen.delete(device.seen.values().next().value);
  const { received_at: at, data, unit } = reading;
  if (device.lastSeen == null || at >= device.lastSeen) {
    device.lastSeen = at;
    showTime(device.time, at);
  }
  if (device.gauges) {
    if (isLaterReading(reading, device.envReading)) {
      updateEnvGauges(device.gauges, data);
      device.envReading = reading;
    }
    return;
  }
  if (device.type === "imu") {
    data.fields.forEach((field, column) => {
      const chart = device.charts.get(field);
      const axisUnit = unit[field] ?? (field.startsWith("a") ? unit.acc : unit.gyro);
      data.samples.forEach((sample, index) => {
        const sampleAt = at - (data.samples.length - 1 - index) * 1000 / data.hz;
        addPoint(chart, sampleAt, sample[column], axisUnit);
      });
    });
    device.meta.hidden = false;
    device.meta.textContent = `${data.hz} Hz`;
  } else {
    for (const [field, chart] of device.charts) {
      addPoint(chart, at, data[field], unit[field], reading.seq);
    }
    if (device.type === "vent" && data.last_cmd) {
      device.meta.hidden = false;
      device.meta.textContent = `마지막 명령 ${data.last_cmd}`;
    }
  }
  for (const chart of device.charts.values()) {
    const limit = device.historyLimit;
    if (chart.points.length > limit) chart.points.splice(0, chart.points.length - limit);
    if (chart.stateReadout || chart.readout || chart.occupancy) {
      if (!isLaterReading(reading, chart.latestReading)) continue;
      chart.latestReading = reading;
      if (chart.occupancy) {
        updateOccupancy(chart.occupancy, data);
      } else if (chart.stateReadout) {
        chart.stateReadout.textContent = chart.stateLabels[data.state];
        chart.stateReadout.dataset.state = data.state;
      } else {
        chart.readout.textContent = formatValue(chart.latest);
        chart.readout.dataset.alert = String(chart.threshold != null && chart.latest >= chart.threshold);
      }
    } else {
      const label = chart.latest === undefined ? "—" : formatValue(chart.latest);
      chart.caption.textContent = `${chart.field} · ${label}${chart.unit ? " " + chart.unit : ""}`;
    }
  }
}

function formatValue(value) {
  if (typeof value !== "number") return value;
  return Math.abs(value) >= 1e6 ? value.toExponential(2) : values.format(value);
}

function drawVentilation(ctx, tracks, start, now, x, top) {
  const height = 5;
  ctx.fillStyle = "#e4ebf0";
  ctx.fillRect(x(start), top, x(now) - x(start), height);
  ctx.fillStyle = "#238576";
  ctx.beginPath();
  for (const { points, online } of tracks) {
    for (const [index, [at, state]] of points.entries()) {
      if (at >= now) break;
      if (state !== 1) continue;
      const until = points[index + 1]?.[0] ?? (online ? now : at);
      const from = Math.max(start, at);
      const end = Math.min(until, at + ventStaleMs, now);
      if (end > from) ctx.rect(x(from), top, x(end) - x(from), height);
    }
  }
  ctx.fill();
}

function drawChart(chart, now, windowSeconds, online, ventTracks) {
  const { canvas, unit, field, states, threshold, occupancy, windowMinutes } = chart;
  const stepped = states || occupancy;
  const minuteAxis = states || chart.readout || occupancy;
  const showVent = Boolean(ventTracks?.length);
  if (chart.ventLegend) chart.ventLegend.hidden = !showVent;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * pixelRatio);
  const pixelHeight = Math.round(height * pixelRatio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "11px system-ui";
  ctx.fillStyle = "#485867";
  ctx.textBaseline = "middle";

  const start = now - 1000 * windowSeconds;
  const history = stepped ? chart.points.toSorted((a, b) => a[0] - b[0] || a[2] - b[2]) : chart.points;
  const plotPoints = history.filter(([at]) => at >= start);
  if (!stepped) plotPoints.sort((a, b) => a[0] - b[0]);
  if (stepped) {
    const before = history.findLast(([at]) => at < start);
    const recentBaseline = before && (!occupancy || start - before[0] <= 30_000);
    if (recentBaseline && (plotPoints.length || online)) plotPoints.unshift([start, before[1]]);
    if (plotPoints.length && online) plotPoints.push([now, plotPoints.at(-1)[1]]);
  }

  let low = 0;
  let high = 1;
  if (occupancy) {
    const peak = Math.max(2, ...plotPoints.map(([, value]) => value));
    high = Math.ceil(peak / 2) * 2;
  } else if (threshold != null) {
    const peak = Math.max(threshold * 1.25, ...plotPoints.map(([, value]) => value * 1.08));
    const increment = peak > 1000 ? 500 : 100;
    high = Math.ceil(peak / increment) * increment;
  } else if (!states && plotPoints.length) {
    const series = plotPoints.map(([, value]) => value);
    low = Math.min(...series);
    high = Math.max(...series);
    if (low === high) {
      const padding = Math.max(Math.abs(low) * 0.1, 0.1);
      low -= padding;
      high = Math.min(Number.MAX_VALUE, high + padding);
    }
  }
  const yTicks = states ? [0, 1] : [low, low / 2 + high / 2, high];
  const yLabels = yTicks.map(value => states ? chart.stateLabels[states[value]] : formatValue(value));
  const left = Math.ceil(Math.max(...yLabels.map(label => ctx.measureText(label).width))) + 8;
  const right = width - 15;
  const top = 24;
  const bottom = height - (showVent ? 46 : 34);
  if (left >= right) return;

  const x = at => left + (Math.min(at, now) - start) / (1000 * windowSeconds) * (right - left);
  const y = value => bottom - (value - low) / (high - low) * (bottom - top);

  const yTitle = chart.axisTitle ?? (occupancy ? "재실 인원 (명)" : unit ? `${field} (${unit})` : field);
  ctx.textAlign = "left";
  ctx.fillText(yTitle, 2, 9);
  ctx.textAlign = "right";
  yTicks.forEach((value, index) => {
    const row = y(value);
    ctx.fillText(yLabels[index], left - 5, row);
    ctx.strokeStyle = "#dee4e9";
    ctx.beginPath();
    ctx.moveTo(left, row);
    ctx.lineTo(right, row);
    ctx.stroke();
  });

  ctx.strokeStyle = "#8d9aa6";
  ctx.beginPath();
  ctx.moveTo(left, top);
  ctx.lineTo(left, bottom);
  ctx.lineTo(right, bottom);
  ctx.stroke();

  if (threshold != null) {
    ctx.save();
    ctx.strokeStyle = "#788791";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(left, y(threshold));
    ctx.lineTo(right, y(threshold));
    ctx.stroke();
    ctx.restore();
  }

  if (showVent) {
    ctx.save();
    drawVentilation(ctx, ventTracks, start, now, x, bottom + 6);
    ctx.restore();
  }

  const minuteTicks = windowMinutes === 30 ? [30, 20, 10, 0] : [5, 3, 1, 0];
  const tickRow = height - 23;
  ctx.textAlign = "center";
  for (let step = 0; step <= 3; step++) {
    if (minuteAxis) {
      const minutes = minuteTicks[step];
      ctx.textAlign = step === 3 ? "right" : step === 0 ? "left" : "center";
      ctx.fillText(minutes ? `−${minutes}분` : "현재", x(now - minutes * 60_000), tickRow);
    } else {
      const seconds = Math.round((-windowSeconds * (3 - step)) / 3);
      ctx.fillText(String(seconds), x(now + seconds * 1000), tickRow);
    }
  }
  const period = `최근 ${windowSeconds / 60}분`;
  ctx.textAlign = "center";
  ctx.fillText(minuteAxis ? period : "Time (s)", (left + right) / 2, height - 8);
  canvas.setAttribute("aria-label", minuteAxis
    ? `${period} ${yTitle}${chart.thresholdLabel ? `, ${chart.thresholdLabel}` : ""}${showVent ? ", 환기 가동 구간" : ""}`
    : `${yTitle}, Time (s)`);

  if (!plotPoints.length) return;
  ctx.strokeStyle = "#1b65a3";
  ctx.fillStyle = "#1b65a3";
  ctx.beginPath();
  const [firstAt, firstValue] = plotPoints[0];
  ctx.moveTo(x(firstAt), y(firstValue));
  let previous = firstValue;
  for (const [at, value] of plotPoints.slice(1)) {
    if (stepped) ctx.lineTo(x(at), y(previous));
    ctx.lineTo(x(at), y(value));
    previous = value;
  }
  ctx.stroke();
  if (threshold != null && plotPoints.some(([, value]) => value >= threshold)) {
    const alertArea = new Path2D();
    alertArea.rect(0, 0, width, y(threshold) + 0.5);
    ctx.save();
    ctx.clip(alertArea);
    ctx.strokeStyle = metricAlertColor;
    ctx.stroke();
    ctx.restore();
  }
  if (plotPoints.length === 1) {
    if (threshold != null && firstValue >= threshold) ctx.fillStyle = metricAlertColor;
    ctx.beginPath();
    ctx.arc(x(firstAt), y(firstValue), 2.5, 0, 2 * Math.PI);
    ctx.fill();
  }
}

function renderCharts() {
  if (!session || document.hidden) return;
  const now = serverClock + performance.now();
  const ventilationByRoom = new Map();
  for (const device of devices.values()) {
    if (device.type !== "vent") continue;
    const tracks = ventilationByRoom.get(device.room) ?? [];
    const points = device.charts.get("state").points.toSorted((a, b) => a[0] - b[0] || a[2] - b[2]);
    tracks.push({ points, online: device.status.dataset.state === "online" });
    ventilationByRoom.set(device.room, tracks);
  }
  for (const device of devices.values()) {
    if (device.energy?.dayStart != null && now >= device.energy.dayStart + dayMs) {
      device.energy.dayStart = undefined;
      renderEnergy(device.energy, []);
    }
    if (!device.charts.size) continue;
    const bounds = device.card.getBoundingClientRect();
    if (bounds.bottom < 0 || bounds.top > window.innerHeight) continue;
    for (const chart of device.charts.values()) {
      if (chart.canvas.hidden) continue;
      const windowSeconds = chart.windowMinutes ? chart.windowMinutes * 60 : device.type === "imu" ? 15 : 300;
      const ventTracks = chart.windowMinutes ? ventilationByRoom.get(device.room) : undefined;
      drawChart(chart, now, windowSeconds, device.status.dataset.state === "online", ventTracks);
    }
  }
}

function addAlert(alert) {
  if (alertNodes.has(alert.alert_id)) return;
  const item = node("li");
  const time = node("time");
  showTime(time, alert.started_at);
  item.append(time, ` · ${alertLabels[alert.type]} · ${alert.room} / ${alert.device_id} · ${alert.message}`);
  ui.alerts.prepend(item);
  alertNodes.set(alert.alert_id, item);
  if (alertNodes.size > 100) {
    const [oldest, previous] = alertNodes.entries().next().value;
    previous.remove();
    alertNodes.delete(oldest);
  }
  ui["no-alerts"].hidden = true;
}

function applyEvent(name, payload) {
  if (name === "alert") {
    addAlert(payload);
  } else if (name === "status") {
    updateDevice(payload);
  } else {
    const device = devices.get(payload.device_id) ?? updateDevice(payload);
    addReading(payload, device);
  }
}

async function api(path, options = {}, client = session) {
  const headers = new Headers(options.headers);
  if (client) headers.set("Authorization", `Bearer ${client.token}`);
  return fetch("/api/v1" + path, { ...options, headers, cache: "no-store" });
}

function clearDashboard() {
  rooms.clear();
  devices.clear();
  alertNodes.clear();
  ui.rooms.replaceChildren();
  ui.alerts.replaceChildren();
  ui["no-devices"].hidden = false;
  ui["no-alerts"].hidden = false;
}

function logout(message = "") {
  session?.stream.close();
  session = undefined;
  clearDashboard();
  ui.session.hidden = true;
  ui.dashboard.hidden = true;
  ui.login.hidden = false;
  ui["login-error"].textContent = message;
}
ui.logout.addEventListener("click", () => logout());

function startStream(client) {
  const { stream } = client;
  let pending = [];
  let generation = 0;
  for (const name of ["reading", "status", "alert"]) {
    stream.addEventListener(name, event => {
      if (session !== client) return;
      const payload = JSON.parse(event.data);
      if (pending) pending.push([name, payload]);
      else applyEvent(name, payload);
    });
  }
  stream.addEventListener("open", async () => {
    const version = ++generation;
    pending = [];
    try {
      const response = await api("/dashboard", {}, client);
      if (session !== client || generation !== version) return;
      if (response.status === 401) return logout("다시 로그인해 주세요.");
      if (!response.ok) throw new Error("Dashboard request failed");
      const snapshot = await response.json();
      if (session !== client || generation !== version) return;
      serverClock = snapshot.server_time - performance.now();
      powerOverloadWatts = snapshot.power_overload_watts;
      co2AlertPpm = snapshot.co2_alert_ppm;
      ventStaleMs = snapshot.vent_stale_ms;
      ui.prefix.textContent = snapshot.topic_prefix;
      clearDashboard();
      for (const summary of snapshot.devices) {
        const device = updateDevice(summary);
        if (device.energy) updateEnergy(device.energy, summary.energy_usage, snapshot.server_time);
        const readings = device.gauges ? summary.readings.slice(-1) : summary.readings;
        for (const reading of readings) addReading(reading, device);
      }
      for (const alert of snapshot.alerts.toReversed()) addAlert(alert);
      for (const [name, payload] of pending) applyEvent(name, payload);
      pending = null;
      ui.connection.textContent = "실시간 연결됨";
      renderCharts();
    } catch {
      if (session !== client || generation !== version) return;
      ui.connection.textContent = "데이터 연결을 다시 시도하는 중입니다.";
      // Let EventSource open a fresh connection so the snapshot and stream stay in sync.
      stream.close();
      setTimeout(() => {
        if (session !== client) return;
        client.stream = connect(client.token);
        startStream(client);
      }, 2000);
    }
  });
  stream.addEventListener("error", () => {
    if (session !== client) return;
    generation++;
    pending = [];
    if (stream.readyState === EventSource.CLOSED) logout("연결이 종료되었습니다. 다시 로그인해 주세요.");
    else ui.connection.textContent = "실시간 연결에 다시 접속하는 중입니다.";
  });
}

function connect(token) {
  const params = new URLSearchParams({ token, view: "dashboard" });
  return new EventSource("/api/v1/events?" + params);
}

ui.login.addEventListener("submit", async event => {
  event.preventDefault();
  const button = ui.login.querySelector("button");
  button.disabled = true;
  ui["login-error"].textContent = "";
  try {
    const credentials = Object.fromEntries(new FormData(ui.login));
    const response = await api("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
    });
    if (response.status === 401) {
      ui["login-error"].textContent = "아이디 또는 비밀번호를 확인해 주세요.";
      return;
    }
    if (!response.ok) throw new Error("Login request failed");
    const { access_token: token, role } = await response.json();
    session = { token, role, stream: connect(token), co2View: new Map(), stateHistory: new Set() };
    ui.login.reset();
    ui.login.hidden = true;
    ui.session.hidden = false;
    ui.dashboard.hidden = false;
    ui.prefix.textContent = "";
    ui.role.textContent = role;
    ui.connection.textContent = "실시간 연결 중입니다.";
    startStream(session);
  } catch {
    ui["login-error"].textContent = "서버에 연결할 수 없습니다.";
  } finally {
    button.disabled = false;
  }
});

async function sendCommand(deviceId, action, buttons, feedback) {
  const client = session;
  buttons.forEach(button => { button.disabled = true; });
  feedback.textContent = "응답을 기다리는 중입니다.";
  try {
    const response = await api(`/devices/${encodeURIComponent(deviceId)}/commands`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": [...crypto.getRandomValues(new Uint32Array(4))].join("-"),
      },
      body: JSON.stringify({ action }),
    }, client);
    if (client !== session) return;
    if (response.status === 401) return logout("다시 로그인해 주세요.");
    if (!response.ok) throw new Error("Command request failed");
    const { result, state } = await response.json();
    const labels = { acked: "응답 수신", state_confirmed: "측정값으로 확인", failed: "명령 실패" };
    feedback.textContent = `${labels[result]}${state ? " · " + state : ""}`;
  } catch {
    feedback.textContent = "명령 응답을 확인할 수 없습니다.";
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

setInterval(renderCharts, 1000);
