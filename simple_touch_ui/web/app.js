/* YH_RKMPX_V3 Industrial Minimal Touch UI (1024x600) - Direct Moonraker Client */

const MR_HOST = window.location.hostname || 'localhost';
const MR_HTTP = '/mr';
const MR_WS = `ws://${MR_HOST}:7125/websocket`;

const state = {
  view: 'home', // home | files | temp | filament | move | printing | complete
  wsConnected: false,
  httpAlive: false,
  klippyState: 'startup', // ready | shutdown | error | startup
  klippyMessage: '',
  printer: {
    nozzleCur: 0, nozzleTgt: 0, canExtrude: false,
    bedCur: 0, bedTgt: 0,
    cpuTemp: 0, mcuTemp: 0,
    fanSpeed: 0, // 0..1
    fan2Speed: 0, // 0..1
    homedAxes: '',
    posX: 0, posY: 0, posZ: 0,
    gcodeZ: 0,
    zOffset: 0,
    speedFactor: 1.0,
    printState: 'standby', // standby | printing | paused | complete | cancelled | error
    filename: '',
    printDuration: 0,
    totalDuration: 0,
    progress: 0,
    e0Detected: true,
    e1Detected: false,
    e0Enabled: true,
    manualProbeActive: false,
    manualProbeZ: null,
    meshProfile: '',
    meshProfiles: {},
    meshMatrix: [],
  },
  meshWizardRunning: false,
  meshPointDone: 0,
  meshNeedsSave: false,
  currentMeta: null,
  currentMetaFile: '',
  lastJobName: '',
  // UI interaction state
  step: 10,
  filamentLen: 50,
  levelIndex: -1, // 0..4 active leveling point
  fileTab: 'all', // all | usb | local
  currentDir: '',
  dirItems: [],
  filesLoading: false,
  localFileCount: 0,
  usbMounts: [], // [{name:'usb-sda1', mounted:true, has_items:true}]
  sysExtra: { ip: MR_HOST, ssid: '', hostname: 'rkmpxv3' },
  wifiNetworks: [],
  wifiLoading: false,
  wifiBusy: false,
  wifiKbSsid: '',
  wifiKbPwd: '',
  wifiKbShift: false,
  wifiKbSymbols: false,
  wifiKbShow: true,
  modalType: null,
  keypadTarget: null,
  keypadValue: '',
  busyAction: false,
};

let ws = null;
let rpcId = 1;
const pendingRpc = new Map();
let reconnectTimer = null;
let toastTimer = null;
let lastRenderTime = 0;

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return `${m}分${String(s).padStart(2, '0')}秒`;
  return `${s}秒`;
}

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return bytes + ' B';
}

function toast(msg, duration = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

/* ==================== MOONRAKER HTTP & WEBSOCKET ==================== */

async function mrGet(path) {
  const res = await fetch(MR_HTTP + path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function mrPost(path) {
  const res = await fetch(MR_HTTP + path, { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function sendGcode(script) {
  try {
    await mrPost(`/printer/gcode/script?script=${encodeURIComponent(script)}`);
    return true;
  } catch (e) {
    toast('指令发送失败：' + e.message);
    return false;
  }
}

function wsCall(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error('WebSocket 未连接'));
      return;
    }
    const id = rpcId++;
    pendingRpc.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    setTimeout(() => {
      if (pendingRpc.has(id)) {
        pendingRpc.delete(id);
        reject(new Error('请求超时'));
      }
    }, 8000);
  });
}

function connectWS() {
  clearTimeout(reconnectTimer);
  try {
    ws = new WebSocket(MR_WS);
  } catch (e) {
    scheduleReconnect();
    return;
  }

  ws.onopen = async () => {
    state.wsConnected = true;
    updateTopBar();
    await initPrinterState();
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.id && pendingRpc.has(msg.id)) {
      const p = pendingRpc.get(msg.id);
      pendingRpc.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'RPC Error'));
      else p.resolve(msg.result);
      return;
    }

    if (msg.method === 'notify_status_update' && Array.isArray(msg.params)) {
      applyStatus(msg.params[0] || {});
    } else if (msg.method === 'notify_klippy_ready') {
      state.klippyState = 'ready';
      state.klippyMessage = '';
      initPrinterState();
    } else if (msg.method === 'notify_klippy_shutdown') {
      state.klippyState = 'shutdown';
      fetchPrinterInfo();
    } else if (msg.method === 'notify_klippy_disconnected') {
      state.klippyState = 'error';
      state.klippyMessage = 'Klipper 已断开连接';
      updateTopBar();
      render(true);
    } else if (msg.method === 'notify_filelist_changed') {
      refreshUsbStatus();
      if (state.view === 'files') loadDirectory(state.currentDir);
    } else if (msg.method === 'notify_gcode_response' && Array.isArray(msg.params)) {
      const line = String(msg.params[0] || '').trim();
      if (line.startsWith('!!')) {
        const cleanErr = line.replace(/^!!\s*/, '');
        openModal('gcode-error', { message: cleanErr });
      }
    }
  };

  ws.onclose = () => {
    state.wsConnected = false;
    updateTopBar();
    scheduleReconnect();
  };

  ws.onerror = () => {
    try { ws.close(); } catch {}
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectWS, 1800);
}

async function fetchPrinterInfo() {
  try {
    const res = await mrGet('/printer/info');
    if (res && res.result) {
      state.klippyState = res.result.state || 'ready';
      state.klippyMessage = res.result.state_message || '';
      updateTopBar();
      render(true);
    }
  } catch {}
}

async function initPrinterState() {
  await fetchPrinterInfo();
  try {
    const sub = await wsCall('printer.objects.subscribe', {
      objects: {
        webhooks: ['state', 'state_message'],
        extruder: ['temperature', 'target', 'can_extrude'],
        heater_bed: ['temperature', 'target'],
        toolhead: ['homed_axes', 'position'],
        gcode_move: ['gcode_position', 'homing_origin', 'speed_factor'],
        print_stats: ['state', 'filename', 'print_duration', 'total_duration', 'message'],
        virtual_sdcard: ['progress', 'is_active'],
        fan: ['speed'],
        'fan_generic fan2': ['speed'],
        'filament_switch_sensor e0_sensor': ['filament_detected', 'enabled'],
        'filament_switch_sensor e1_sensor': ['filament_detected', 'enabled'],
        'temperature_sensor CPU': ['temperature'],
        'temperature_sensor MCU': ['temperature'],
        manual_probe: ['is_active', 'z_position'],
        bed_mesh: ['profile_name', 'profiles', 'probed_matrix'],
      }
    });
    if (sub && sub.status) {
      applyStatus(sub.status, true);
    }
  } catch (e) {
    // Klipper may still be starting up or shutdown
  }

  refreshUsbStatus();
  refreshLastHistory();
  refreshSysExtra();
  refreshLocalCount();
}

function applyStatus(st, isInitial = false) {
  const p = state.printer;
  const prevPrintState = p.printState;

  if (st.webhooks) {
    if (st.webhooks.state !== undefined) state.klippyState = st.webhooks.state;
    if (st.webhooks.state_message !== undefined) state.klippyMessage = st.webhooks.state_message;
  }
  if (st.extruder) {
    if (st.extruder.temperature !== undefined) p.nozzleCur = st.extruder.temperature;
    if (st.extruder.target !== undefined) p.nozzleTgt = st.extruder.target;
    if (st.extruder.can_extrude !== undefined) p.canExtrude = st.extruder.can_extrude;
  }
  if (st.heater_bed) {
    if (st.heater_bed.temperature !== undefined) p.bedCur = st.heater_bed.temperature;
    if (st.heater_bed.target !== undefined) p.bedTgt = st.heater_bed.target;
  }
  if (st.toolhead) {
    if (st.toolhead.homed_axes !== undefined) p.homedAxes = st.toolhead.homed_axes;
    if (Array.isArray(st.toolhead.position)) {
      p.posX = st.toolhead.position[0] || 0;
      p.posY = st.toolhead.position[1] || 0;
      p.posZ = st.toolhead.position[2] || 0;
    }
  }
  if (st.gcode_move) {
    if (Array.isArray(st.gcode_move.gcode_position)) p.gcodeZ = st.gcode_move.gcode_position[2] || 0;
    if (Array.isArray(st.gcode_move.homing_origin)) p.zOffset = st.gcode_move.homing_origin[2] || 0;
    if (st.gcode_move.speed_factor !== undefined) p.speedFactor = st.gcode_move.speed_factor;
  }
  if (st.print_stats) {
    if (st.print_stats.state !== undefined) p.printState = st.print_stats.state;
    if (st.print_stats.filename !== undefined) p.filename = st.print_stats.filename;
    if (st.print_stats.print_duration !== undefined) p.printDuration = st.print_stats.print_duration;
    if (st.print_stats.total_duration !== undefined) p.totalDuration = st.print_stats.total_duration;
  }
  if (st.virtual_sdcard) {
    if (st.virtual_sdcard.progress !== undefined) p.progress = st.virtual_sdcard.progress;
  }
  if (st.fan && st.fan.speed !== undefined) p.fanSpeed = st.fan.speed;
  if (st['fan_generic fan2'] && st['fan_generic fan2'].speed !== undefined) p.fan2Speed = st['fan_generic fan2'].speed;
  if (st['filament_switch_sensor e0_sensor']) {
    if (st['filament_switch_sensor e0_sensor'].filament_detected !== undefined) p.e0Detected = st['filament_switch_sensor e0_sensor'].filament_detected;
    if (st['filament_switch_sensor e0_sensor'].enabled !== undefined) p.e0Enabled = st['filament_switch_sensor e0_sensor'].enabled;
  }
  if (st['filament_switch_sensor e1_sensor']) {
    if (st['filament_switch_sensor e1_sensor'].filament_detected !== undefined) p.e1Detected = st['filament_switch_sensor e1_sensor'].filament_detected;
  }
  if (st['temperature_sensor CPU'] && st['temperature_sensor CPU'].temperature !== undefined) p.cpuTemp = st['temperature_sensor CPU'].temperature;
  if (st['temperature_sensor MCU'] && st['temperature_sensor MCU'].temperature !== undefined) p.mcuTemp = st['temperature_sensor MCU'].temperature;
  if (st.manual_probe) {
    const wasActive = p.manualProbeActive;
    if (st.manual_probe.is_active !== undefined) p.manualProbeActive = !!st.manual_probe.is_active;
    if (st.manual_probe.z_position !== undefined) p.manualProbeZ = st.manual_probe.z_position;
    if (p.manualProbeActive && state.view !== 'level') {
      state.view = 'level';
    }
    if (wasActive && !p.manualProbeActive && state.meshWizardRunning) {
      state.meshWizardRunning = false;
      if (state.meshPointDone >= 8) {
        state.meshNeedsSave = true;
        openModal('mesh-save');
      }
    }
  }
  if (st.bed_mesh) {
    if (st.bed_mesh.profile_name !== undefined) p.meshProfile = st.bed_mesh.profile_name || '';
    if (st.bed_mesh.profiles !== undefined) p.meshProfiles = st.bed_mesh.profiles || {};
    if (st.bed_mesh.probed_matrix !== undefined) p.meshMatrix = st.bed_mesh.probed_matrix || [];
  }

  // Fetch active print metadata once when filename changes
  if (p.filename && p.filename !== state.currentMetaFile && (p.printState === 'printing' || p.printState === 'paused')) {
    state.currentMetaFile = p.filename;
    mrGet(`/server/files/metadata?filename=${encodeURIComponent(p.filename)}`)
      .then(r => { state.currentMeta = r.result || null; render(true); })
      .catch(() => { state.currentMeta = null; });
  }

  // Auto-switch view on print state transitions
  const isNowPrinting = (p.printState === 'printing' || p.printState === 'paused');
  const wasPrinting = (prevPrintState === 'printing' || prevPrintState === 'paused');

  if (isNowPrinting && (isInitial || !wasPrinting)) {
    state.view = 'printing';
  } else if (!isInitial && wasPrinting && p.printState === 'complete') {
    state.view = 'complete';
  } else if (!isInitial && wasPrinting && (p.printState === 'cancelled' || p.printState === 'standby')) {
    state.view = 'home';
  }

  updateTopBar();

  // Never wipe scroll position on files or wifi views during background ticks!
  if ((state.view === 'files' || state.view === 'wifi') && !isInitial) return;

  const now = Date.now();
  if (isInitial || prevPrintState !== p.printState || now - lastRenderTime > 700) {
    render(false);
  }
}

async function refreshUsbStatus() {
  try {
    const res = await fetch('/api/usb-status', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      state.usbMounts = data.mounts || [];
      if (state.view === 'home') render(false);
    }
  } catch {}
}

async function refreshSysExtra() {
  try {
    const res = await fetch('/api/sys-extra', { cache: 'no-store' });
    if (res.ok) {
      state.sysExtra = await res.json();
      updateTopBar();
    }
  } catch {}
}

async function refreshLastHistory() {
  try {
    const res = await mrGet('/server/history/list?limit=1');
    const jobs = res.result && res.result.jobs;
    if (jobs && jobs.length > 0 && jobs[0].filename) {
      state.lastJobName = jobs[0].filename.split('/').pop();
      if (state.view === 'home') render(false);
    }
  } catch {}
}

async function refreshLocalCount() {
  try {
    const res = await mrGet('/server/files/directory?path=gcodes');
    const files = (res.result && res.result.files) || [];
    state.localFileCount = files.filter(f => /\.(gcode|gco|g)$/i.test(f.filename)).length;
    if (state.view === 'home') render(false);
  } catch {}
}

// Periodic fallback HTTP polling (ensures remote browsers also stay live even if WS origin is restricted)
setInterval(async () => {
  if (state.wsConnected) return;
  try {
    const q = 'webhooks&extruder&heater_bed&toolhead&gcode_move&print_stats&virtual_sdcard&fan&fan_generic%20fan2&filament_switch_sensor%20e0_sensor&filament_switch_sensor%20e1_sensor&temperature_sensor%20CPU&temperature_sensor%20MCU&manual_probe&bed_mesh';
    const res = await mrGet('/printer/objects/query?' + q);
    if (res && res.result && res.result.status) {
      const first = !state.httpAlive;
      state.httpAlive = true;
      applyStatus(res.result.status, first);
      if (first) {
        refreshUsbStatus();
        refreshLastHistory();
        refreshSysExtra();
        refreshLocalCount();
      }
    }
  } catch {
    state.httpAlive = false;
    updateTopBar();
  }
}, 1500);

// Periodic background USB check (every 4s when idle/files)
setInterval(() => {
  if (state.view === 'home' || state.view === 'files') {
    refreshUsbStatus();
  }
}, 4000);

/* ==================== NAVIGATION ==================== */

function go(view) {
  state.view = view;
  if (view === 'files') {
    state.currentDir = '';
    loadDirectory('');
  } else if (view === 'wifi') {
    loadWifiList(true);
  }
  updateTopBar();
  render(true);
}

function goBackHome() {
  const p = state.printer;
  if (p.printState === 'printing' || p.printState === 'paused') {
    go('printing');
  } else {
    go('home');
  }
}

function updateTopBar() {
  const p = state.printer;
  const btnBack = document.getElementById('btn-home-nav');
  const btnBackLabel = document.getElementById('btn-home-label');
  const brand = document.getElementById('brand-status');
  const dot = document.getElementById('status-dot');
  const st = document.getElementById('status-text');

  const isRootView = (state.view === 'home' || state.view === 'printing' || state.view === 'complete');
  if (isRootView) {
    btnBack.style.display = 'none';
    brand.style.display = 'flex';
  } else {
    btnBack.style.display = 'inline-flex';
    btnBackLabel.textContent = (p.printState === 'printing' || p.printState === 'paused') ? '返回打印' : '返回主页';
    brand.style.display = 'none';
  }

  if (!state.wsConnected && !state.httpAlive) {
    dot.style.background = '#94A3B8';
    st.textContent = '连接中...';
  } else if (state.klippyState === 'shutdown' || state.klippyState === 'error') {
    dot.style.background = '#EF4444';
    st.textContent = '已停机';
  } else if (p.printState === 'printing') {
    dot.style.background = '#FF7A29';
    st.textContent = '打印中';
  } else if (p.printState === 'paused') {
    dot.style.background = '#F59E0B';
    st.textContent = '已暂停';
  } else {
    dot.style.background = '#22C55E';
    st.textContent = '就绪';
  }

  const nzCur = Math.round(p.nozzleCur);
  const nzTgt = Math.round(p.nozzleTgt);
  const bdCur = Math.round(p.bedCur);
  const bdTgt = Math.round(p.bedTgt);

  const mName = (state.sysExtra && state.sysExtra.machine_name) || 'YH_RKMPX_V3';
  const mTag = document.getElementById('machine-tag');
  if (mTag && mTag.textContent !== mName) {
    mTag.textContent = mName;
    document.title = `${mName} · 建工3D打印`;
  }
  const ipTag = document.getElementById('machine-ip-tag');
  if (ipTag) {
    const ipVal = (state.sysExtra && state.sysExtra.ip && state.sysExtra.ip !== '127.0.0.1') ? state.sysExtra.ip : '';
    if (ipTag.textContent !== ipVal) ipTag.textContent = ipVal;
  }

  document.getElementById('top-nozzle').innerHTML =
    `<span style="color:${nzTgt > 0 ? '#FF8A3D' : '#F8FAFC'}">${nzCur}°</span><span class="temp-pill-tgt">/${nzTgt}°</span>`;
  document.getElementById('top-bed').innerHTML =
    `<span style="color:${bdTgt > 0 ? '#FBBF24' : '#F8FAFC'}">${bdCur}°</span><span class="temp-pill-tgt">/${bdTgt}°</span>`;
}

/* ==================== FILE BROWSER ==================== */

async function loadDirectory(subpath) {
  state.currentDir = subpath;
  state.filesLoading = true;
  render(true);

  await refreshUsbStatus();

  try {
    const apiPath = subpath ? `gcodes/${subpath}` : 'gcodes';
    const res = await mrGet(`/server/files/directory?path=${encodeURIComponent(apiPath)}`);
    const result = res.result || {};
    const dirs = (result.dirs || [])
      .filter(d => !d.dirname.startsWith('.'))
      .filter(d => {
        // At root level, hide unmounted/empty usb-sd* placeholders
        if (!subpath && d.dirname.startsWith('usb-')) {
          return state.usbMounts.some(u => u.name === d.dirname);
        }
        return true;
      })
      .map(d => ({
        type: 'dir',
        name: d.dirname,
        path: subpath ? `${subpath}/${d.dirname}` : d.dirname,
        isUsb: (!subpath && d.dirname.startsWith('usb-')) || subpath.startsWith('usb-'),
        modified: d.modified || 0,
      }))
      .sort((a, b) => (b.isUsb - a.isUsb) || a.name.localeCompare(b.name, 'zh-CN'));

    const files = (result.files || [])
      .filter(f => /\.(gcode|gco|g)$/i.test(f.filename))
      .map(f => ({
        type: 'file',
        name: f.filename,
        path: subpath ? `${subpath}/${f.filename}` : f.filename,
        size: f.size || 0,
        modified: f.modified || 0,
        isUsb: subpath.startsWith('usb-'),
      }))
      .sort((a, b) => b.modified - a.modified);

    state.dirItems = [...dirs, ...files];
  } catch (e) {
    state.dirItems = [];
    toast('读取文件列表失败');
  } finally {
    state.filesLoading = false;
    render(true);
  }
}

function setFileTab(tab) {
  state.fileTab = tab;
  if (tab === 'usb' && state.usbMounts.length === 1) {
    loadDirectory(state.usbMounts[0].name);
  } else {
    loadDirectory('');
  }
}

function openDirByIndex(idx) {
  const item = state.dirItems[idx];
  if (item && item.type === 'dir') {
    loadDirectory(item.path);
  }
}

function upDir() {
  if (!state.currentDir) return;
  if (state.fileTab === 'usb' && state.usbMounts.length === 1 && state.currentDir === state.usbMounts[0].name) {
    state.fileTab = 'all';
    loadDirectory('');
    return;
  }
  const parts = state.currentDir.split('/');
  parts.pop();
  loadDirectory(parts.join('/'));
}

async function promptPrintByIndex(idx) {
  const item = state.dirItems[idx];
  if (!item || item.type !== 'file') return;

  openModal('confirm-print', {
    path: item.path,
    name: item.name,
    size: fmtSize(item.size),
    loading: true,
  });

  try {
    const res = await mrGet(`/server/files/metadata?filename=${encodeURIComponent(item.path)}`);
    const m = res.result || {};
    if (state.modalType === 'confirm-print') {
      openModal('confirm-print', {
        path: item.path,
        name: item.name,
        size: fmtSize(item.size),
        time: m.estimated_time ? fmtDuration(m.estimated_time) : '未知',
        temp: (m.first_layer_extr_temp || m.first_layer_bed_temp)
          ? `${Math.round(m.first_layer_extr_temp || 0)}° / ${Math.round(m.first_layer_bed_temp || 0)}°`
          : '按切片默认',
        weight: m.filament_weight_total ? `${Math.round(m.filament_weight_total)} g` : '',
        loading: false,
      });
    }
  } catch {
    if (state.modalType === 'confirm-print') {
      openModal('confirm-print', {
        path: item.path,
        name: item.name,
        size: fmtSize(item.size),
        time: '未知',
        temp: '按切片默认',
        weight: '',
        loading: false,
      });
    }
  }
}

function isPrinterHomed() {
  const h = state.printer.homedAxes || '';
  return h.includes('x') && h.includes('y') && h.includes('z');
}

async function promptPrintPath(path) {
  const name = path.split('/').pop();
  openModal('confirm-print', { path, name, size: '', loading: true });
  try {
    const res = await mrGet(`/server/files/metadata?filename=${encodeURIComponent(path)}`);
    const m = res.result || {};
    if (state.modalType === 'confirm-print') {
      openModal('confirm-print', {
        path,
        name,
        size: m.size ? fmtSize(m.size) : '',
        time: m.estimated_time ? fmtDuration(m.estimated_time) : '未知',
        temp: (m.first_layer_extr_temp || m.first_layer_bed_temp)
          ? `${Math.round(m.first_layer_extr_temp || 0)}° / ${Math.round(m.first_layer_bed_temp || 0)}°`
          : '按切片默认',
        weight: m.filament_weight_total ? `${Math.round(m.filament_weight_total)} g` : '',
        loading: false,
      });
    }
  } catch {
    if (state.modalType === 'confirm-print') {
      openModal('confirm-print', { path, name, size: '', time: '未知', temp: '按切片默认', weight: '', loading: false });
    }
  }
}

async function homeThenStartPrint(encodedPath) {
  const path = decodeURIComponent(encodedPath);
  closeModal();
  toast('正在全部归零 (G28)，完成后自动开始打印...', 5000);
  const ok = await sendGcode('G28');
  if (!ok) return;
  toast('归零完成，正在启动打印...');
  try {
    await mrPost(`/printer/print/start?filename=${encodeURIComponent(path)}`);
    state.view = 'printing';
    updateTopBar();
    render(true);
  } catch (e) {
    toast('启动打印失败：' + e.message);
  }
}

async function confirmStartPrint(encodedPath) {
  const path = decodeURIComponent(encodedPath);
  closeModal();
  toast('正在启动打印...');
  try {
    await mrPost(`/printer/print/start?filename=${encodeURIComponent(path)}`);
    state.view = 'printing';
    updateTopBar();
    render(true);
  } catch (e) {
    toast('启动打印失败：' + e.message);
  }
}

/* ==================== PRINTER ACTIONS ==================== */

async function setNozzle(temp) {
  temp = Math.max(0, Math.min(310, Math.round(temp)));
  state.printer.nozzleTgt = temp;
  updateTopBar();
  render(true);
  await sendGcode(`SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${temp}`);
}

async function setBed(temp) {
  temp = Math.max(0, Math.min(150, Math.round(temp)));
  state.printer.bedTgt = temp;
  updateTopBar();
  render(true);
  await sendGcode(`SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${temp}`);
}

async function setPreset(nz, bd, label) {
  state.printer.nozzleTgt = nz;
  state.printer.bedTgt = bd;
  updateTopBar();
  render(true);
  const ok = await sendGcode(
    `SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${nz}\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${bd}`
  );
  if (ok) {
    toast(nz === 0 && bd === 0 ? '已关闭全部加热（一键降温）' : `正在预热 ${label}：${nz}°C / ${bd}°C`);
  }
}

async function doFilament(dir) {
  const p = state.printer;
  if (!p.canExtrude && p.nozzleCur < 180) {
    openModal('cold-extrude', { dir });
    return;
  }
  const len = state.filamentLen;
  if (dir === 'load') {
    toast(`正在进料 ${len} mm，请稍候...`, 3500);
    await sendGcode(`M83\nG1 E${len} F300\nM82`);
  } else {
    toast(`正在退料 ${len} mm，请稍候...`, 3500);
    await sendGcode(`M83\nG1 E5 F300\nG1 E-${len} F600\nM82`);
  }
}

async function jogAxis(axis, sign) {
  const p = state.printer;
  if (!p.homedAxes.includes(axis)) {
    toast(`请先点击「全部归零」后再移动 ${axis.toUpperCase()} 轴`);
    return;
  }
  const delta = state.step * sign;
  const feed = axis === 'z' ? 240 : 3000;
  const cmd = `G91\nG1 ${axis.toUpperCase()}${delta} F${feed}\nG90`;
  const ok = await sendGcode(cmd);
  if (ok) {
    if (axis === 'z') {
      toast(sign < 0 ? `平台上升 ${state.step} mm` : `平台下降 ${state.step} mm`, 1400);
    } else {
      toast(`移动 ${axis.toUpperCase()} ${delta > 0 ? '+' : ''}${delta} mm`, 1400);
    }
  }
}

async function homeAxes(which) {
  if (which === 'all') {
    toast('正在执行全部归零 (G28)...', 3000);
    await sendGcode('G28');
  } else if (which === 'xy') {
    toast('正在执行 XY 归零...', 2500);
    await sendGcode('G28 X Y');
  } else if (which === 'off') {
    await sendGcode('M84');
    toast('已解锁全部步进电机');
  }
}

async function togglePausePrint() {
  const isPaused = state.printer.printState === 'paused';
  try {
    await mrPost(isPaused ? '/printer/print/resume' : '/printer/print/pause');
    toast(isPaused ? '已恢复继续打印' : '正在暂停打印...');
  } catch (e) {
    toast('操作失败：' + e.message);
  }
}

async function confirmCancelPrint() {
  closeModal();
  toast('正在停止打印...');
  try {
    await mrPost('/printer/print/cancel');
  } catch (e) {
    toast('停止打印失败：' + e.message);
  }
}

async function triggerEmergencyStop() {
  closeModal();
  toast('正在发送紧急停止 (M112)...');
  try {
    await mrPost('/printer/emergency_stop');
  } catch {}
}

async function firmwareRestart() {
  closeModal();
  toast('正在重启 Klipper 固件，请稍候...', 4000);
  try {
    await mrPost('/printer/firmware_restart');
  } catch (e) {
    toast('重启失败：' + e.message);
  }
}

async function machineShutdown() {
  closeModal();
  toast('正在执行安全关机...', 5000);
  try {
    await mrPost('/machine/shutdown');
  } catch (e) {
    toast('关机失败：' + e.message);
  }
}

async function switchToKlipperScreen() {
  closeModal();
  toast('正在切回原版 KlipperScreen...', 5000);
  try {
    await fetch('/api/switch-ui', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'klipperscreen' }),
    });
  } catch (e) {
    toast('切换失败：' + e.message);
  }
}

async function adjustZOffset(delta) {
  await sendGcode(`SET_GCODE_OFFSET Z_ADJUST=${delta > 0 ? '+' : ''}${delta.toFixed(2)} MOVE=1`);
  state.printer.zOffset += delta;
  if (state.modalType === 'tune') openModal('tune');
}

async function adjustSpeedPct(delta) {
  const cur = Math.round(state.printer.speedFactor * 100);
  const next = Math.max(20, Math.min(250, cur + delta));
  state.printer.speedFactor = next / 100;
  await sendGcode(`M220 S${next}`);
  if (state.modalType === 'tune') openModal('tune');
}

async function adjustFanPct(delta) {
  const cur = Math.round(state.printer.fanSpeed * 100);
  const next = Math.max(0, Math.min(100, cur + delta));
  state.printer.fanSpeed = next / 100;
  await sendGcode(`M106 S${Math.round(next * 2.55)}`);
  if (state.modalType === 'tune') openModal('tune');
}

// Klipper 3x3 bed_mesh serpentine probe order (mesh_min 40,40 -> mesh_max 460,460 on 500x500 bed)
const MESH_ORDER = [
  { r: 0, c: 0, x: 40,  y: 40,  label: '左前' },
  { r: 0, c: 1, x: 250, y: 40,  label: '中前' },
  { r: 0, c: 2, x: 460, y: 40,  label: '右前' },
  { r: 1, c: 2, x: 460, y: 250, label: '右中' },
  { r: 1, c: 1, x: 250, y: 250, label: '正中' },
  { r: 1, c: 0, x: 40,  y: 250, label: '左中' },
  { r: 2, c: 0, x: 40,  y: 460, label: '左后' },
  { r: 2, c: 1, x: 250, y: 460, label: '中后' },
  { r: 2, c: 2, x: 460, y: 460, label: '右后' },
];

async function startManualMesh() {
  state.meshWizardRunning = true;
  state.meshPointDone = 0;
  state.meshNeedsSave = false;
  toast('正在归零并移至第 1/9 点，请稍候...', 4000);
  render(true);
  await sendGcode('BED_MESH_CLEAR\nG28\nBED_MESH_CLEAR\nBED_MESH_CALIBRATE METHOD=manual');
}

async function meshTestZ(delta) {
  const s = delta > 0 ? `+${delta}` : `${delta}`;
  await sendGcode(`TESTZ Z=${s}`);
}

async function meshAcceptPoint() {
  state.meshPointDone = Math.min(9, state.meshPointDone + 1);
  toast(state.meshPointDone < 9 ? `已记录，正在前往第 ${state.meshPointDone + 1}/9 点...` : '9 个点已全部记录，正在生成网床...', 2500);
  render(true);
  await sendGcode('ACCEPT');
}

async function meshAbort() {
  state.meshWizardRunning = false;
  state.meshPointDone = 0;
  state.meshNeedsSave = false;
  toast('已取消网床找平', 2000);
  await sendGcode('ABORT\nG90\nG1 Z20 F300');
  render(true);
}

async function meshSaveConfig() {
  closeModal();
  state.meshNeedsSave = false;
  toast('正在保存 9 点网床并重启固件生效（约 5 秒）...', 5000);
  await sendGcode('SAVE_CONFIG');
  // STM32F407 USB MCU may require FIRMWARE_RESTART after SAVE_CONFIG soft restart
  setTimeout(async () => {
    try {
      const info = await mrGet('/printer/info');
      if (info && info.result && info.result.state !== 'ready') {
        await mrPost('/printer/firmware_restart');
      }
    } catch {}
  }, 2200);
}

async function clearBedMesh() {
  await sendGcode('BED_MESH_CLEAR');
  toast('已临时关闭网床补偿');
}

async function toggleMainFan() {
  const on = state.printer.fanSpeed > 0.05;
  await sendGcode(on ? 'M107' : 'M106 S255');
  state.printer.fanSpeed = on ? 0 : 1;
  closeModal();
  toast(on ? '模型风扇已关闭' : '模型风扇已开启 100%');
}

async function toggleAuxFan() {
  const on = state.printer.fan2Speed > 0.05;
  await sendGcode(`SET_FAN_SPEED FAN=fan2 SPEED=${on ? 0 : 1}`);
  state.printer.fan2Speed = on ? 0 : 1;
  closeModal();
  toast(on ? '辅助风扇已关闭' : '辅助风扇已开启 100%');
}

/* ==================== VIEWS ==================== */

function renderAlertView() {
  const msg = state.klippyMessage || 'Klipper 处于停机或异常状态';
  return `
    <div class="ind-card alert-screen" style="border-color:#DC2626;">
      <div style="width:72px;height:72px;border-radius:18px;background:rgba(220,38,38,0.18);color:#F87171;display:flex;align-items:center;justify-content:center;font-size:38px;font-weight:900;">!</div>
      <div style="font-size:30px;font-weight:900;color:#F87171;">打印机已停机保护</div>
      <div style="font-size:16px;color:#CBD5E1;max-width:760px;line-height:1.5;background:#0F1216;padding:14px 18px;border-radius:12px;border:1px solid #2A323E;word-break:break-word;">${esc(msg)}</div>
      <div style="display:flex;gap:14px;margin-top:8px;">
        <button onclick="firmwareRestart()" class="ind-btn-orange" style="height:66px;padding:0 36px;font-size:22px;">↻ 一键重启固件</button>
        <button onclick="openModal('system')" class="ind-btn" style="height:66px;padding:0 28px;font-size:20px;">系统维护</button>
      </div>
    </div>
  `;
}

function renderHome() {
  const p = state.printer;
  const hasUsb = state.usbMounts.length > 0;
  const isHomed = p.homedAxes.includes('x') && p.homedAxes.includes('y') && p.homedAxes.includes('z');
  const printSub = state.lastJobName
    ? `U 盘与本机文件 · 上次：${esc(state.lastJobName)}`
    : `选择 U 盘或本机文件（本机共 ${state.localFileCount} 个）`;

  return `
    <div class="home-grid">
      <!-- 1: START PRINT -->
      <button class="ind-card clickable home-card home-card-primary" onclick="go('files')">
        <div class="home-card-top">
          <div class="home-icon" style="background:#EA580C;color:#FFFFFF;">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          </div>
          ${hasUsb
            ? `<span class="badge badge-green">● U 盘已连接 (${esc(state.usbMounts[0].name)})</span>`
            : `<span class="badge badge-gray">本机 ${state.localFileCount} 个文件</span>`}
        </div>
        <div>
          <div class="home-title">开始打印</div>
          <div class="home-sub truncate">${printSub}</div>
        </div>
      </button>

      <!-- 2: TEMPERATURE -->
      <button class="ind-card clickable home-card" onclick="go('temp')">
        <div class="home-card-top">
          <div class="home-icon" style="background:#262F3D;color:#FF8A3D;">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/></svg>
          </div>
          <div style="text-align:right;" class="tabular">
            <div style="font-size:13px;color:#94A3B8;">喷嘴 / 热床</div>
            <div style="font-size:22px;font-weight:800;margin-top:3px;color:#F8FAFC;">
              ${Math.round(p.nozzleCur)}°C <span style="color:#475569;">/</span> ${Math.round(p.bedCur)}°C
            </div>
          </div>
        </div>
        <div>
          <div class="home-title">温度控制</div>
          <div class="home-sub">一键预热 PLA / PETG / ABS · 一键降温</div>
        </div>
      </button>

      <!-- 3: FILAMENT -->
      <button class="ind-card clickable home-card" onclick="go('filament')">
        <div class="home-card-top">
          <div class="home-icon" style="background:#262F3D;color:#38BDF8;">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="m8 7 4-4 4 4"/><path d="m8 17 4 4 4-4"/></svg>
          </div>
          <span class="badge ${p.e0Detected ? 'badge-blue' : 'badge-amber'}">
            耗材：${p.e0Detected ? '已检测有丝' : '未检测到'}
          </span>
        </div>
        <div>
          <div class="home-title">一键换料</div>
          <div class="home-sub">自动进料 / 退料 · 内置防冷挤保护</div>
        </div>
      </button>

      <!-- 4: MOVE / HOME -->
      <button class="ind-card clickable home-card" onclick="go('move')">
        <div class="home-card-top">
          <div class="home-icon" style="background:#262F3D;color:#A78BFA;">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>
          </div>
          <div style="text-align:right;" class="tabular">
            <div style="font-size:13px;color:${isHomed ? '#4ADE80' : '#FBBF24'};font-weight:700;">${isHomed ? '● 已归零' : '○ 未归零'}</div>
            <div class="mono" style="font-size:15px;font-weight:700;margin-top:3px;color:#CBD5E1;">
              X${Math.round(p.posX)} Y${Math.round(p.posY)} Z${Math.round(p.posZ)}
            </div>
          </div>
        </div>
        <div>
          <div class="home-title">移动与归零</div>
          <div class="home-sub">手动移轴 · 一键归零 · 解锁电机</div>
        </div>
      </button>
    </div>
  `;
}

function renderFiles() {
  let visible = state.dirItems;
  if (!state.currentDir) {
    if (state.fileTab === 'usb') visible = state.dirItems.filter(i => i.isUsb);
    if (state.fileTab === 'local') visible = state.dirItems.filter(i => !i.isUsb);
  }

  let listHtml = '';
  if (state.filesLoading) {
    listHtml = `<div class="ind-card" style="padding:48px;text-align:center;color:#94A3B8;font-size:18px;">正在读取文件列表...</div>`;
  } else if (visible.length === 0) {
    const emptyMsg = (!state.currentDir && state.fileTab === 'usb')
      ? '当前未检测到 U 盘（请插入 U 盘后点击刷新）'
      : '该目录下暂无可打印的 .gcode 文件';
    listHtml = `<div class="ind-card" style="padding:48px;text-align:center;color:#94A3B8;font-size:18px;">${emptyMsg}</div>`;
  } else {
    listHtml = visible.map(item => {
      const idx = state.dirItems.indexOf(item);
      if (item.type === 'dir') {
        const label = (!state.currentDir && item.isUsb) ? `U 盘 (${item.name})` : item.name;
        return `
          <button class="ind-card clickable file-row" onclick="openDirByIndex(${idx})">
            <div class="file-row-left">
              <div class="file-icon-box" style="background:#253041;color:#FBBF24;">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
              </div>
              <div style="min-width:0;">
                <div class="file-name truncate">${esc(label)}</div>
                <div class="file-meta">点击进入文件夹</div>
              </div>
            </div>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#94A3B8" stroke-width="2.5"><path d="m9 18 6-6-6-6"/></svg>
          </button>
        `;
      }
      const dt = item.modified ? new Date(item.modified * 1000).toLocaleDateString('zh-CN') : '';
      return `
        <button class="ind-card clickable file-row" onclick="promptPrintByIndex(${idx})">
          <div class="file-row-left">
            <div class="file-icon-box" style="background:#2A1D16;color:#FF7A29;">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
            </div>
            <div style="min-width:0;flex:1;">
              <div class="file-name truncate">${esc(item.name)}</div>
              <div class="file-meta tabular">
                <span>大小 ${fmtSize(item.size)}</span>
                ${dt ? `<span>日期 ${dt}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="ind-btn-orange file-action-pill">打印</div>
        </button>
      `;
    }).join('');
  }

  return `
    <div class="files-layout">
      <div class="files-toolbar">
        <div class="files-tabs">
          ${state.currentDir === '' ? `
            <button onclick="setFileTab('all')" class="tab-btn ${state.fileTab === 'all' ? 'ind-btn-orange' : 'ind-btn'}">全部文件</button>
            <button onclick="setFileTab('usb')" class="tab-btn ${state.fileTab === 'usb' ? 'ind-btn-orange' : 'ind-btn'}">U 盘${state.usbMounts.length ? ' ●' : ''}</button>
            <button onclick="setFileTab('local')" class="tab-btn ${state.fileTab === 'local' ? 'ind-btn-orange' : 'ind-btn'}">本机存储</button>
          ` : `
            <button onclick="upDir()" class="ind-btn tab-btn">⬆ 返回上一级</button>
            <span class="mono truncate" style="font-size:15px;padding:8px 14px;border-radius:10px;background:#181D24;color:#CBD5E1;border:1px solid #2A323E;">/${esc(state.currentDir)}</span>
          `}
        </div>
        <button onclick="loadDirectory(state.currentDir);toast('已刷新文件列表',1200)" class="ind-btn tab-btn">↻ 刷新</button>
      </div>
      <div class="files-list">${listHtml}</div>
    </div>
  `;
}

function renderTemp() {
  const p = state.printer;
  const nzCur = Math.round(p.nozzleCur);
  const nzTgt = Math.round(p.nozzleTgt);
  const bdCur = Math.round(p.bedCur);
  const bdTgt = Math.round(p.bedTgt);

  return `
    <div class="temp-grid">
      <div class="temp-left">
        <!-- Nozzle -->
        <div class="ind-card heater-card">
          <div class="heater-header">
            <div class="heater-title-wrap">
              <span class="accent-bar" style="background:#FF7A29;"></span>
              <span class="heater-title">喷嘴温度</span>
            </div>
            <div class="tabular" style="display:flex;align-items:center;">
              <span class="heater-cur" style="color:#FF8A3D;">${nzCur}°C</span>
              <button class="heater-tgt-btn" onclick="openKeypad('nozzle')">目标 ${nzTgt}°C ✎</button>
            </div>
          </div>
          <div class="temp-step-row">
            <button onclick="setNozzle(${nzTgt - 10})" class="ind-btn temp-step-btn">-10</button>
            <button onclick="setNozzle(${nzTgt - 5})" class="ind-btn temp-step-btn">-5</button>
            <button onclick="setNozzle(${nzTgt + 5})" class="ind-btn temp-step-btn">+5</button>
            <button onclick="setNozzle(${nzTgt + 10})" class="ind-btn temp-step-btn">+10</button>
          </div>
        </div>

        <!-- Bed -->
        <div class="ind-card heater-card">
          <div class="heater-header">
            <div class="heater-title-wrap">
              <span class="accent-bar" style="background:#F59E0B;"></span>
              <span class="heater-title">热床温度</span>
            </div>
            <div class="tabular" style="display:flex;align-items:center;">
              <span class="heater-cur" style="color:#FBBF24;">${bdCur}°C</span>
              <button class="heater-tgt-btn" onclick="openKeypad('bed')">目标 ${bdTgt}°C ✎</button>
            </div>
          </div>
          <div class="temp-step-row">
            <button onclick="setBed(${bdTgt - 10})" class="ind-btn temp-step-btn">-10</button>
            <button onclick="setBed(${bdTgt - 5})" class="ind-btn temp-step-btn">-5</button>
            <button onclick="setBed(${bdTgt + 5})" class="ind-btn temp-step-btn">+5</button>
            <button onclick="setBed(${bdTgt + 10})" class="ind-btn temp-step-btn">+10</button>
          </div>
        </div>
      </div>

      <div class="temp-right">
        <div style="font-size:14px;font-weight:700;color:#94A3B8;padding-left:4px;">一键快捷预热</div>
        <button onclick="setPreset(210, 60, 'PLA 标准')" class="ind-btn preset-btn">
          <div>
            <div style="font-size:20px;font-weight:800;">PLA 标准</div>
            <div style="font-size:13px;color:#94A3B8;margin-top:2px;">常规低温 PLA</div>
          </div>
          <span class="mono" style="font-size:18px;font-weight:800;color:#FF8A3D;">210° / 60°</span>
        </button>
        <button onclick="setPreset(240, 70, '高速 PLA / PETG')" class="ind-btn preset-btn" style="border-color:#EA580C;">
          <div>
            <div style="font-size:20px;font-weight:800;">高速 PLA / PETG</div>
            <div style="font-size:13px;color:#FB923C;margin-top:2px;">常用切片温度</div>
          </div>
          <span class="mono" style="font-size:18px;font-weight:800;color:#FF8A3D;">240° / 70°</span>
        </button>
        <button onclick="setPreset(250, 100, 'ABS / ASA')" class="ind-btn preset-btn">
          <div>
            <div style="font-size:20px;font-weight:800;">ABS / ASA</div>
            <div style="font-size:13px;color:#94A3B8;margin-top:2px;">高温工程料</div>
          </div>
          <span class="mono" style="font-size:18px;font-weight:800;color:#FF8A3D;">250° / 100°</span>
        </button>
        <button onclick="setPreset(0, 0, '降温')" class="ind-btn-blue" style="height:78px;font-size:22px;">
          ❄ 一键全部降温
        </button>
      </div>
    </div>
  `;
}

function renderFilament() {
  const p = state.printer;
  const ready = p.canExtrude || p.nozzleCur >= 180;
  const lenBtn = (v) => `<button onclick="state.filamentLen=${v};render(true)" class="${state.filamentLen === v ? 'ind-btn-orange' : 'ind-btn'}" style="height:40px;padding:0 16px;font-size:15px;">${v}mm</button>`;

  return `
    <div class="filament-layout">
      <div class="ind-card filament-banner">
        <div style="display:flex;align-items:center;gap:14px;">
          <div style="width:54px;height:54px;border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:900;background:${ready ? 'rgba(34,197,94,0.18)' : 'rgba(245,158,11,0.18)'};color:${ready ? '#4ADE80' : '#FBBF24'};">
            ${ready ? '✓' : '!'}
          </div>
          <div>
            <div style="font-size:22px;font-weight:800;">${ready ? '喷嘴温度就绪，可安全进退料' : '喷嘴温度不足，需先加热至 220°C'}</div>
            <div class="tabular" style="font-size:14px;color:#94A3B8;margin-top:4px;">
              当前喷嘴：<b style="color:#FFFFFF;">${Math.round(p.nozzleCur)}°C</b>（目标 ${Math.round(p.nozzleTgt)}°C）
              · 耗材检测：<b style="color:${p.e0Detected ? '#4ADE80' : '#FBBF24'};">${p.e0Detected ? '有丝' : '无丝'}</b>
            </div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
          ${!ready
            ? `<button onclick="setNozzle(220);toast('正在加热喷嘴至 220°C...')" class="ind-btn-orange" style="height:54px;padding:0 22px;font-size:18px;">一键加热 220°C</button>`
            : `<button onclick="setNozzle(0);toast('已关闭喷嘴加热')" class="ind-btn" style="height:54px;padding:0 20px;font-size:16px;">关闭加热</button>`}
        </div>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;padding:0 4px;">
        <span style="font-size:15px;font-weight:700;color:#94A3B8;">单次进退料长度：</span>
        <div style="display:flex;gap:8px;">
          ${lenBtn(20)}
          ${lenBtn(50)}
          ${lenBtn(100)}
        </div>
      </div>

      <div class="filament-actions">
        <button onclick="doFilament('load')" class="ind-btn-green filament-big-btn" style="opacity:${ready ? '1' : '0.68'};">
          <svg width="54" height="54" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>
          <div style="font-size:36px;font-weight:900;">一键进料</div>
          <div style="font-size:16px;opacity:0.92;">挤出 ${state.filamentLen} mm 新耗材，直到稳定出丝</div>
        </button>
        <button onclick="doFilament('unload')" class="ind-btn-orange filament-big-btn" style="opacity:${ready ? '1' : '0.68'};">
          <svg width="54" height="54" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
          <div style="font-size:36px;font-weight:900;">一键退料</div>
          <div style="font-size:16px;opacity:0.92;">微挤出防堵头，随后回抽 ${state.filamentLen} mm</div>
        </button>
      </div>
    </div>
  `;
}

function renderMove() {
  const p = state.printer;
  const stepBtn = (v) => `<button onclick="state.step=${v};render(true)" class="${state.step === v ? 'ind-btn-orange' : 'ind-btn'}" style="height:52px;font-size:17px;">${v}</button>`;

  return `
    <div class="move-grid">
      <!-- XY PAD -->
      <div class="ind-card xy-pad">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:0 4px;">
          <span style="font-size:18px;font-weight:800;">XY 平面移动</span>
          <span class="mono tabular" style="font-size:15px;color:#94A3B8;">X:${p.posX.toFixed(1)}  Y:${p.posY.toFixed(1)}</span>
        </div>
        <div class="xy-matrix">
          <div></div>
          <button onclick="jogAxis('y', 1)" class="ind-btn jog-btn"><span>▲</span><span style="font-size:13px;color:#94A3B8;">Y+</span></button>
          <div></div>
          <button onclick="jogAxis('x', -1)" class="ind-btn jog-btn"><span>◀</span><span style="font-size:13px;color:#94A3B8;">X-</span></button>
          <button onclick="homeAxes('xy')" class="ind-btn" style="flex-direction:column;gap:2px;font-size:16px;border-color:#3B82F6;color:#93C5FD;"><span>⌂</span><span>XY归零</span></button>
          <button onclick="jogAxis('x', 1)" class="ind-btn jog-btn"><span>▶</span><span style="font-size:13px;color:#94A3B8;">X+</span></button>
          <div></div>
          <button onclick="jogAxis('y', -1)" class="ind-btn jog-btn"><span>▼</span><span style="font-size:13px;color:#94A3B8;">Y-</span></button>
          <div></div>
        </div>
      </div>

      <!-- Z PAD (bed-moving: ▲ lifts bed = Z-, ▼ lowers bed = Z+) -->
      <div class="ind-card z-col">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:0 4px;">
          <span style="font-size:18px;font-weight:800;">Z 轴平台</span>
          <span class="mono tabular" style="font-size:15px;color:#94A3B8;">Z:${p.posZ.toFixed(1)}</span>
        </div>
        <div class="z-btns">
          <button onclick="jogAxis('z', -1)" class="ind-btn" style="flex:1;flex-direction:column;gap:4px;">
            <span style="font-size:34px;">▲</span>
            <span style="font-size:19px;font-weight:800;">平台上升</span>
            <span style="font-size:12px;color:#94A3B8;">靠近喷嘴</span>
          </button>
          <button onclick="jogAxis('z', 1)" class="ind-btn" style="flex:1;flex-direction:column;gap:4px;">
            <span style="font-size:34px;">▼</span>
            <span style="font-size:19px;font-weight:800;">平台下降</span>
            <span style="font-size:12px;color:#94A3B8;">远离喷嘴</span>
          </button>
        </div>
      </div>

      <!-- STEP & ACTIONS -->
      <div class="move-side">
        <div class="ind-card" style="padding:14px;">
          <div style="font-size:14px;font-weight:700;color:#94A3B8;">步进距离 (mm)</div>
          <div class="step-row">
            ${stepBtn(1)}
            ${stepBtn(10)}
            ${stepBtn(50)}
          </div>
        </div>
        <button onclick="homeAxes('all')" class="ind-btn-orange" style="flex:1;flex-direction:column;gap:4px;font-size:21px;">
          <span>⌂ 全部归零</span>
          <span style="font-size:12px;font-weight:500;opacity:0.9;">X / Y / Z 回原点</span>
        </button>
        <button onclick="go('level')" class="ind-btn" style="height:70px;font-size:19px;border-color:#F59E0B;color:#FDE68A;">
          ⚖ 9点网床找平
        </button>
        <button onclick="homeAxes('off')" class="ind-btn" style="height:64px;font-size:18px;">
          🔓 解锁电机
        </button>
      </div>
    </div>
  `;
}

function renderLevel() {
  const p = state.printer;
  const bedHeating = p.bedTgt >= 40;

  // MODE A: Actively probing 9 points!
  if (p.manualProbeActive) {
    const idx = Math.min(8, state.meshPointDone);
    const cur = MESH_ORDER[idx];
    const zVal = p.manualProbeZ !== null ? Number(p.manualProbeZ).toFixed(3) : p.posZ.toFixed(3);

    // Visual 3x3 grid (row 2 = rear on top, row 0 = front on bottom)
    const cells = [];
    for (let r = 2; r >= 0; r--) {
      for (let c = 0; c < 3; c++) {
        const orderIdx = MESH_ORDER.findIndex(m => m.r === r && m.c === c);
        const m = MESH_ORDER[orderIdx];
        const isDone = orderIdx < state.meshPointDone;
        const isCur = orderIdx === idx;
        cells.push(`
          <div class="mesh-cell ${isDone ? 'done' : (isCur ? 'active' : '')}">
            <div style="font-size:15px;font-weight:800;color:${isCur ? '#FF8A3D' : (isDone ? '#4ADE80' : '#94A3B8')};">${m.label}</div>
            <div style="font-size:12px;color:#94A3B8;">${isDone ? '✓ 已测' : (isCur ? '● 测量中' : `#${orderIdx + 1}`)}</div>
          </div>
        `);
      }
    }

    return `
      <div style="display:grid;grid-template-columns:5fr 7fr;gap:16px;height:100%;">
        <!-- Left: 3x3 Progress Map -->
        <div class="ind-card" style="padding:16px;display:flex;flex-direction:column;">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <span style="font-size:20px;font-weight:900;color:#FF8A3D;">第 ${idx + 1} / 9 点 · ${cur.label}</span>
            <span class="mono" style="font-size:13px;color:#94A3B8;">${cur.x}, ${cur.y}</span>
          </div>
          <div class="mesh-grid-3x3">${cells.join('')}</div>
          <div style="margin-top:10px;font-size:13px;color:#94A3B8;text-align:center;">垫 A4 纸，调到抽拉有轻微阻尼后点右下角确认</div>
        </div>

        <!-- Right: Big Z Micro-Adjust + Accept -->
        <div style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;">
          <div class="ind-card" style="padding:14px 18px;display:flex;align-items:center;justify-content:space-between;">
            <span style="font-size:17px;font-weight:700;color:#CBD5E1;">当前测点高度 Z</span>
            <span class="mono tabular" style="font-size:36px;font-weight:900;color:#FFFFFF;">${zVal} <span style="font-size:16px;color:#94A3B8;">mm</span></span>
          </div>

          <div class="ind-card" style="padding:14px 16px;display:flex;flex-direction:column;gap:10px;">
            <div style="font-size:14px;font-weight:800;color:#FF8A3D;">▲ 平台微升（更紧 / 靠近喷嘴）</div>
            <div class="probe-step-row">
              <button onclick="meshTestZ(-1.0)" class="ind-btn probe-step-btn">-1.0</button>
              <button onclick="meshTestZ(-0.2)" class="ind-btn probe-step-btn">-0.2</button>
              <button onclick="meshTestZ(-0.05)" class="ind-btn probe-step-btn">-0.05</button>
              <button onclick="meshTestZ(-0.01)" class="ind-btn probe-step-btn">-0.01</button>
            </div>
            <div style="font-size:14px;font-weight:800;color:#38BDF8;margin-top:4px;">▼ 平台微降（更松 / 远离喷嘴）</div>
            <div class="probe-step-row">
              <button onclick="meshTestZ(1.0)" class="ind-btn probe-step-btn">+1.0</button>
              <button onclick="meshTestZ(0.2)" class="ind-btn probe-step-btn">+0.2</button>
              <button onclick="meshTestZ(0.05)" class="ind-btn probe-step-btn">+0.05</button>
              <button onclick="meshTestZ(0.01)" class="ind-btn probe-step-btn">+0.01</button>
            </div>
          </div>

          <div style="display:grid;grid-template-columns:2fr 1fr;gap:12px;height:80px;">
            <button onclick="meshAcceptPoint()" class="ind-btn-green" style="font-size:22px;">
              ✓ 刚好有阻尼 · ${idx < 8 ? '下一点' : '完成测量'}
            </button>
            <button onclick="meshAbort()" class="ind-btn-red" style="font-size:19px;">
              取消测量
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // MODE B: Standby Overview (shows saved mesh matrix or ready to calibrate)
  const hasSaved = !!(p.meshProfiles && p.meshProfiles.default);
  const mat = (p.meshMatrix && p.meshMatrix.length === 3)
    ? p.meshMatrix
    : (hasSaved && p.meshProfiles.default.points ? p.meshProfiles.default.points : null);

  let rangeText = '尚未校准网床';
  let gridCells = '';
  if (mat && mat.length === 3) {
    const flat = mat.flat().map(Number);
    const diff = (Math.max(...flat) - Math.min(...flat)).toFixed(2);
    rangeText = `已加载补偿 · 全床高低差 ${diff} mm`;
    for (let r = 2; r >= 0; r--) {
      for (let c = 0; c < 3; c++) {
        const v = Number(mat[r][c]);
        const col = Math.abs(v) < 0.1 ? '#4ADE80' : (Math.abs(v) < 0.3 ? '#FBBF24' : '#FF8A3D');
        gridCells += `
          <div class="mesh-cell done">
            <div class="mono" style="font-size:20px;font-weight:900;color:${col};">${v >= 0 ? '+' : ''}${v.toFixed(2)}</div>
            <div style="font-size:12px;color:#94A3B8;">mm</div>
          </div>
        `;
      }
    }
  } else {
    for (let r = 2; r >= 0; r--) {
      for (let c = 0; c < 3; c++) {
        const m = MESH_ORDER.find(it => it.r === r && it.c === c);
        gridCells += `
          <div class="mesh-cell">
            <div style="font-size:16px;font-weight:700;color:#64748B;">${m.label}</div>
            <div class="mono" style="font-size:12px;color:#475569;">${m.x}, ${m.y}</div>
          </div>
        `;
      }
    }
  }

  return `
    <div style="display:grid;grid-template-columns:6fr 6fr;gap:16px;height:100%;">
      <!-- Left: 3x3 Bed Mesh Preview -->
      <div class="ind-card" style="padding:18px;display:flex;flex-direction:column;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span style="font-size:20px;font-weight:800;">9 点软找平网床 (500×500)</span>
          <span class="badge ${mat ? 'badge-green' : 'badge-gray'}">${rangeText}</span>
        </div>
        <div class="mesh-grid-3x3">${gridCells}</div>
      </div>

      <!-- Right: Guide & Start Button -->
      <div style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;">
        <div class="ind-card" style="padding:18px;line-height:1.7;font-size:15px;color:#CBD5E1;">
          <div style="font-size:18px;font-weight:800;color:#FDE68A;margin-bottom:6px;">免拧螺丝 · 软件自动补偿方案</div>
          <div>固定式热床无需手拧螺母！只需拿一张 <b style="color:#FFFFFF;">A4 纸</b> 按提示测完 9 个点并保存：</div>
          <div style="margin-top:6px;">• 每次打印归零后系统<b style="color:#4ADE80;">自动加载网床</b>，Z 轴实时微调补偿高低差</div>
          <div>• 固定平台不易跑偏，<b style="color:#FFFFFF;">测一次（约 3 分钟）长期有效</b></div>
        </div>

        <button onclick="startManualMesh()" class="ind-btn-orange" style="flex:1;font-size:24px;">
          ▶ 开始 9 点网床找平
        </button>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <button onclick="${bedHeating ? "setBed(0);toast('已关闭热床加热')" : "setBed(55);toast('热床正在预热至 55°C...')"}" class="${bedHeating ? 'ind-btn-blue' : 'ind-btn'}" style="height:64px;font-size:17px;">
            ${bedHeating ? '❄ 关闭热床' : '🔥 预热热床 55°C'}
          </button>
          ${state.meshNeedsSave
            ? `<button onclick="meshSaveConfig()" class="ind-btn-green" style="height:64px;font-size:18px;">💾 保存网床生效</button>`
            : `<button onclick="clearBedMesh()" class="ind-btn" style="height:64px;font-size:16px;">清除当前网床</button>`}
        </div>
      </div>
    </div>
  `;
}

/* ==================== WIFI SETUP ==================== */

async function loadWifiList(rescan = false) {
  state.wifiLoading = true;
  render(true);
  try {
    const res = await fetch(`/api/wifi/list?rescan=${rescan ? '1' : '0'}`, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      state.wifiNetworks = data.networks || [];
      if (data.sys) state.sysExtra = data.sys;
    }
  } catch (e) {
    toast('扫描 WiFi 失败');
  } finally {
    state.wifiLoading = false;
    render(true);
  }
}

function selectWifiByIndex(idx) {
  const net = state.wifiNetworks[idx];
  if (!net) return;
  if (net.in_use || net.saved) {
    openModal('wifi-saved', { net });
  } else if (!net.security || net.security === '--') {
    connectWifiNow(net.ssid, '', false);
  } else {
    openWifiKeyboard(net.ssid);
  }
}

function openWifiKeyboard(ssid) {
  state.wifiKbSsid = ssid;
  state.wifiKbPwd = '';
  state.wifiKbShift = false;
  state.wifiKbSymbols = false;
  state.wifiKbShow = true;
  openModal('wifi-kb');
}

function wifiKbKey(ch) {
  if (ch === 'BS') state.wifiKbPwd = state.wifiKbPwd.slice(0, -1);
  else if (ch === 'CLR') state.wifiKbPwd = '';
  else if (ch === 'SHIFT') state.wifiKbShift = !state.wifiKbShift;
  else if (ch === 'SYM') { state.wifiKbSymbols = !state.wifiKbSymbols; state.wifiKbShift = false; }
  else if (ch === 'EYE') state.wifiKbShow = !state.wifiKbShow;
  else state.wifiKbPwd += ch;
  openModal('wifi-kb');
}

async function connectWifiNow(ssid, password, useSaved) {
  if (state.wifiBusy) return;
  state.wifiBusy = true;
  if (state.modalType === 'wifi-kb') openModal('wifi-kb');
  else closeModal();
  toast(`正在连接 WiFi「${ssid}」...`, 6000);
  try {
    const res = await fetch('/api/wifi/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssid, password, use_saved: !!useSaved }),
    });
    const data = await res.json();
    if (data.ok) {
      if (data.sys) state.sysExtra = data.sys;
      closeModal();
      toast(`✓ 已连接「${ssid}」· IP: ${state.sysExtra.ip}`, 4000);
      loadWifiList(false);
    } else {
      toast('连接失败：' + (data.error || '请检查密码或信号'), 4500);
    }
  } catch (e) {
    toast('连接请求失败：' + e.message, 4000);
  } finally {
    state.wifiBusy = false;
    if (state.modalType === 'wifi-kb') openModal('wifi-kb');
  }
}

async function forgetWifiNow(ssid) {
  closeModal();
  toast(`正在忘记网络「${ssid}」...`);
  try {
    const res = await fetch('/api/wifi/forget', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssid }),
    });
    const data = await res.json();
    if (data.ok) {
      toast(`已忘记「${ssid}」`);
      loadWifiList(false);
    } else {
      toast('删除失败：' + (data.error || ''));
    }
  } catch (e) {
    toast('操作失败：' + e.message);
  }
}

function renderWifi() {
  const curSsid = state.sysExtra.ssid || '未连接';
  const curIp = state.sysExtra.ip || '--';

  let listHtml = '';
  if (state.wifiLoading && state.wifiNetworks.length === 0) {
    listHtml = `<div class="ind-card" style="padding:48px;text-align:center;color:#94A3B8;font-size:18px;">正在扫描附近 WiFi 网络，请稍候...</div>`;
  } else if (state.wifiNetworks.length === 0) {
    listHtml = `<div class="ind-card" style="padding:48px;text-align:center;color:#94A3B8;font-size:18px;">暂未发现可用 WiFi，请点击右上角「重新扫描」</div>`;
  } else {
    listHtml = state.wifiNetworks.map((n, idx) => {
      const sigColor = n.signal >= 65 ? '#4ADE80' : (n.signal >= 35 ? '#FBBF24' : '#94A3B8');
      const statusBadge = n.in_use
        ? `<span class="badge badge-green">● 已连接</span>`
        : (n.saved ? `<span class="badge badge-blue">已保存</span>` : '');
      const actionTxt = n.in_use ? '管理' : (n.saved ? '直连' : '连接');
      return `
        <button class="ind-card clickable file-row" onclick="selectWifiByIndex(${idx})" style="${n.in_use ? 'border-color:#22C55E;' : ''}">
          <div class="file-row-left">
            <div class="file-icon-box" style="background:#1F2937;color:${sigColor};">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
            </div>
            <div style="min-width:0;flex:1;">
              <div style="display:flex;align-items:center;gap:10px;">
                <span class="file-name truncate">${esc(n.ssid)}</span>
                ${statusBadge}
              </div>
              <div class="file-meta tabular">
                <span>${n.out_of_range ? '当前不在信号范围' : `信号 ${n.signal}%`}</span>
                <span>${esc(n.security || '开放网络')}</span>
              </div>
            </div>
          </div>
          <div class="${n.in_use ? 'ind-btn' : 'ind-btn-orange'} file-action-pill">${actionTxt}</div>
        </button>
      `;
    }).join('');
  }

  return `
    <div class="files-layout">
      <div class="files-toolbar">
        <div class="ind-card" style="padding:10px 16px;display:flex;align-items:center;gap:14px;min-width:0;flex:1;">
          <span style="font-size:16px;font-weight:800;color:#4ADE80;white-space:nowrap;">WiFi：${esc(curSsid)}</span>
          <span class="mono" style="font-size:15px;color:#CBD5E1;white-space:nowrap;">IP：${esc(curIp)}</span>
          <span class="badge badge-green" style="margin-left:auto;white-space:nowrap;">● 自动连附近已知WiFi</span>
        </div>
        <button onclick="loadWifiList(true)" class="ind-btn-orange tab-btn" style="flex-shrink:0;">
          ${state.wifiLoading ? '扫描中...' : '↻ 重新扫描 WiFi'}
        </button>
      </div>
      <div class="files-list">${listHtml}</div>
    </div>
  `;
}

function renderPrinting() {
  const p = state.printer;
  const paused = p.printState === 'paused';
  const pct = Math.max(0, Math.min(100, Math.round((p.progress || 0) * 100)));
  const shortName = (p.filename || '未知文件').split('/').pop();

  let remainStr = '计算中...';
  if (state.currentMeta && state.currentMeta.estimated_time > 0) {
    remainStr = fmtDuration(Math.max(0, state.currentMeta.estimated_time - p.printDuration));
  } else if (p.progress > 0.02 && p.printDuration > 15) {
    remainStr = fmtDuration((p.printDuration / p.progress) - p.printDuration);
  }

  return `
    <div class="printing-layout">
      <div class="ind-card printing-card">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:16px;">
          <div style="min-width:0;flex:1;">
            <div style="font-size:14px;font-weight:800;color:${paused ? '#FBBF24' : '#FF8A3D'};">${paused ? '打印已暂停' : '正在打印'}</div>
            <div class="truncate" style="font-size:30px;font-weight:900;color:#FFFFFF;margin-top:4px;">${esc(shortName)}</div>
            <div class="mono truncate" style="font-size:13px;color:#94A3B8;margin-top:4px;">${esc(p.filename)}</div>
          </div>
          <div class="tabular" style="font-size:62px;font-weight:900;line-height:1;color:${paused ? '#FBBF24' : '#FF7A29'};flex-shrink:0;">
            ${pct}%
          </div>
        </div>

        <div class="progress-track">
          <div class="progress-fill" style="width:${pct}%;background:${paused ? '#F59E0B' : 'linear-gradient(90deg, #EA580C, #FF8A3D)'};"></div>
        </div>

        <div class="stats-grid tabular">
          <div class="stat-box">
            <div style="font-size:13px;color:#94A3B8;">已打印</div>
            <div style="font-size:20px;font-weight:800;margin-top:3px;">${fmtDuration(p.printDuration)}</div>
          </div>
          <div class="stat-box">
            <div style="font-size:13px;color:#94A3B8;">预计剩余</div>
            <div style="font-size:20px;font-weight:800;margin-top:3px;color:#4ADE80;">${remainStr}</div>
          </div>
          <div class="stat-box">
            <div style="font-size:13px;color:#94A3B8;">当前高度 / 速度</div>
            <div style="font-size:20px;font-weight:800;margin-top:3px;">Z ${p.gcodeZ.toFixed(1)}mm · ${Math.round(p.speedFactor * 100)}%</div>
          </div>
          <div class="stat-box">
            <div style="font-size:13px;color:#94A3B8;">风扇 / Z 偏移</div>
            <div style="font-size:20px;font-weight:800;margin-top:3px;">${Math.round(p.fanSpeed * 100)}% · ${p.zOffset >= 0 ? '+' : ''}${p.zOffset.toFixed(2)}</div>
          </div>
        </div>
      </div>

      <div class="printing-actions">
        <button onclick="togglePausePrint()" class="${paused ? 'ind-btn-green' : 'ind-btn-orange'}" style="font-size:24px;">
          ${paused ? '▶ 继续打印' : '⏸ 暂停打印'}
        </button>
        <button onclick="openModal('tune')" class="ind-btn" style="font-size:24px;">
          ⚙ 打印微调
        </button>
        <button onclick="openModal('confirm-stop')" class="ind-btn-red" style="font-size:24px;">
          ■ 停止打印
        </button>
      </div>
    </div>
  `;
}

function renderComplete() {
  const p = state.printer;
  const shortName = (p.filename || '打印任务').split('/').pop();
  return `
    <div class="ind-card alert-screen" style="border-color:#22C55E;">
      <div style="width:76px;height:76px;border-radius:20px;background:rgba(34,197,94,0.18);color:#4ADE80;display:flex;align-items:center;justify-content:center;font-size:40px;font-weight:900;">✓</div>
      <div style="font-size:34px;font-weight:900;color:#4ADE80;">打印已完成</div>
      <div style="font-size:22px;font-weight:700;color:#FFFFFF;">${esc(shortName)}</div>
      <div style="font-size:16px;color:#94A3B8;">总耗时：${fmtDuration(p.printDuration || p.totalDuration)}</div>
      <div style="display:flex;gap:16px;margin-top:14px;">
        <button onclick="go('home')" class="ind-btn-orange" style="height:68px;padding:0 42px;font-size:22px;">返回主页</button>
        ${p.filename ? `<button onclick="promptPrintPath('${esc(p.filename)}')" class="ind-btn" style="height:68px;padding:0 32px;font-size:20px;">再打一次</button>` : ''}
      </div>
    </div>
  `;
}

/* ==================== MODALS ==================== */

function openKeypad(target) {
  state.keypadTarget = target;
  state.keypadValue = '';
  openModal('keypad');
}

function keypadPress(k) {
  if (k === 'C') state.keypadValue = '';
  else if (k === 'BS') state.keypadValue = state.keypadValue.slice(0, -1);
  else if (state.keypadValue.length < 3) state.keypadValue += k;
  openModal('keypad');
}

function keypadSubmit() {
  const val = parseInt(state.keypadValue || '0', 10);
  const t = state.keypadTarget;
  closeModal();
  if (t === 'nozzle') setNozzle(val);
  else if (t === 'bed') setBed(val);
}

function openModal(type, data = {}) {
  state.modalType = type;
  const ov = document.getElementById('modal-overlay');
  const box = document.getElementById('modal-box');
  const p = state.printer;
  if (type === 'wifi-kb') box.classList.add('modal-wide');
  else box.classList.remove('modal-wide');

  if (type === 'confirm-print') {
    const homed = isPrinterHomed();
    const encPath = encodeURIComponent(data.path);
    box.innerHTML = `
      <div class="modal-title">${homed ? '确认开始打印？' : '⚠ 打印前请先归零'}</div>
      <div style="margin-top:12px;padding:14px 16px;border-radius:12px;background:#0F1216;border:1px solid #2A323E;">
        <div class="truncate" style="font-size:22px;font-weight:800;color:#FF8A3D;">${esc(data.name)}</div>
        <div class="tabular" style="font-size:14px;color:#CBD5E1;margin-top:6px;">
          ${data.loading
            ? `${data.size ? '大小：' + esc(data.size) + ' · ' : ''}正在读取切片信息...`
            : `预计耗时：${esc(data.time)} · 温度：${esc(data.temp)}${data.weight ? ' · 用料：' + esc(data.weight) : ''}`}
        </div>
      </div>
      ${homed ? `
        <div style="margin-top:12px;font-size:14px;font-weight:700;color:#4ADE80;">● 三轴已归零，可直接开始打印</div>
        <div class="modal-footer-2">
          <button onclick="closeModal()" class="ind-btn modal-btn">取消</button>
          <button onclick="confirmStartPrint('${encPath}')" class="ind-btn-orange modal-btn">确认开始</button>
        </div>
      ` : `
        <div style="margin-top:12px;padding:12px 14px;border-radius:12px;background:rgba(245,158,11,0.14);border:1.5px solid rgba(251,191,36,0.5);color:#FDE68A;font-size:15px;line-height:1.5;">
          检测到机器 <b>X / Y / Z 尚未归零</b>，建议先归零确认原点安全后再开打。
        </div>
        <button onclick="homeThenStartPrint('${encPath}')" class="ind-btn-orange" style="width:100%;height:62px;font-size:21px;margin-top:16px;">
          ⌂ 一键归零并开始打印
        </button>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-top:10px;">
          <button onclick="closeModal()" class="ind-btn" style="height:52px;font-size:16px;">取消</button>
          <button onclick="closeModal();homeAxes('all')" class="ind-btn-blue" style="height:52px;font-size:16px;">⌂ 仅归零</button>
          <button onclick="confirmStartPrint('${encPath}')" class="ind-btn" style="height:52px;font-size:15px;color:#94A3B8;">直接开打</button>
        </div>
      `}
    `;
  } else if (type === 'confirm-stop') {
    box.innerHTML = `
      <div class="modal-title" style="color:#F87171;">确认停止当前打印？</div>
      <div class="modal-desc">停止后将立即取消打印并关闭加热，当前进度无法继续恢复。</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">返回继续</button>
        <button onclick="confirmCancelPrint()" class="ind-btn-red modal-btn">确认停止</button>
      </div>
    `;
  } else if (type === 'estop') {
    box.innerHTML = `
      <div class="modal-title" style="color:#F87171;">⚠ 紧急停止（M112）</div>
      <div class="modal-desc">将立刻切断全部电机与加热器！仅在撞机或危险情况时使用。</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">误触取消</button>
        <button onclick="triggerEmergencyStop()" class="ind-btn-red modal-btn">立即急停</button>
      </div>
    `;
  } else if (type === 'cold-extrude') {
    box.innerHTML = `
      <div class="modal-title" style="color:#FBBF24;">喷嘴温度过低</div>
      <div class="modal-desc">当前喷嘴仅 ${Math.round(p.nozzleCur)}°C，冷挤出会损坏挤出机。是否先一键加热到 220°C？</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">取消</button>
        <button onclick="closeModal();setNozzle(220);toast('正在加热喷嘴至 220°C...')" class="ind-btn-orange modal-btn">加热到 220°C</button>
      </div>
    `;
  } else if (type === 'tune') {
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <div class="modal-title">打印微调</div>
        <button onclick="closeModal()" class="ind-btn" style="height:44px;padding:0 18px;font-size:16px;">完成</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;" class="tabular">
        <div class="tune-row">
          <div>
            <div style="font-size:18px;font-weight:800;">Z 偏移 (BabyStep)</div>
            <div style="font-size:13px;color:#94A3B8;">当前：${p.zOffset >= 0 ? '+' : ''}${p.zOffset.toFixed(2)} mm</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button onclick="adjustZOffset(-0.05)" class="ind-btn" style="height:48px;padding:0 14px;font-size:15px;">-0.05 更紧</button>
            <button onclick="adjustZOffset(0.05)" class="ind-btn" style="height:48px;padding:0 14px;font-size:15px;">+0.05 更松</button>
          </div>
        </div>
        <div class="tune-row">
          <div>
            <div style="font-size:18px;font-weight:800;">打印速度</div>
            <div style="font-size:13px;color:#94A3B8;">当前：${Math.round(p.speedFactor * 100)}%</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button onclick="adjustSpeedPct(-10)" class="ind-btn" style="height:48px;padding:0 16px;font-size:17px;">-10%</button>
            <button onclick="adjustSpeedPct(10)" class="ind-btn" style="height:48px;padding:0 16px;font-size:17px;">+10%</button>
          </div>
        </div>
        <div class="tune-row">
          <div>
            <div style="font-size:18px;font-weight:800;">模型冷却风扇</div>
            <div style="font-size:13px;color:#94A3B8;">当前：${Math.round(p.fanSpeed * 100)}%</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button onclick="adjustFanPct(-20)" class="ind-btn" style="height:48px;padding:0 16px;font-size:17px;">-20%</button>
            <button onclick="adjustFanPct(20)" class="ind-btn" style="height:48px;padding:0 16px;font-size:17px;">+20%</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:4px;">
          <button onclick="closeModal();go('temp')" class="ind-btn" style="height:50px;font-size:16px;">🌡 调整喷嘴/热床温度</button>
          <button onclick="closeModal();go('filament')" class="ind-btn" style="height:50px;font-size:16px;">↕ 暂停换料</button>
        </div>
      </div>
    `;
  } else if (type === 'keypad') {
    const label = state.keypadTarget === 'nozzle' ? '设定喷嘴目标温度 (°C)' : '设定热床目标温度 (°C)';
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <div class="modal-title" style="font-size:20px;">${label}</div>
        <button onclick="closeModal()" class="ind-btn" style="height:40px;padding:0 16px;font-size:15px;">取消</button>
      </div>
      <div class="mono tabular" style="margin-top:12px;padding:12px 18px;border-radius:12px;background:#0F1216;border:1.5px solid #FF7A29;font-size:34px;font-weight:900;text-align:right;color:#FFFFFF;">
        ${state.keypadValue || '0'} °C
      </div>
      <div class="keypad-grid">
        ${['1','2','3','4','5','6','7','8','9','C','0','BS'].map(k => {
          const txt = k === 'C' ? '清空' : (k === 'BS' ? '⌫' : k);
          return `<button onclick="keypadPress('${k}')" class="ind-btn keypad-btn">${txt}</button>`;
        }).join('')}
      </div>
      <button onclick="keypadSubmit()" class="ind-btn-orange" style="width:100%;height:58px;font-size:21px;margin-top:12px;">确认设定</button>
    `;
  } else if (type === 'system') {
    refreshSysExtra();
    const fanOn = p.fanSpeed > 0.05;
    const auxOn = p.fan2Speed > 0.05;
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <div class="modal-title">系统与维护</div>
        <button onclick="closeModal()" class="ind-btn" style="height:44px;padding:0 18px;font-size:16px;">关闭</button>
      </div>
      <div class="mono tabular" style="padding:12px 14px;border-radius:12px;background:#0F1216;border:1px solid #242B35;margin-bottom:14px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:14px;color:#94A3B8;">
        <span>IP: ${esc(state.sysExtra.ip)}${state.sysExtra.ssid ? ' (' + esc(state.sysExtra.ssid) + ')' : ''}</span>
        <span>CPU ${Math.round(p.cpuTemp)}°C · MCU ${Math.round(p.mcuTemp)}°C</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <button onclick="closeModal();go('wifi')" class="ind-btn" style="height:54px;font-size:17px;border-color:#38BDF8;color:#7DD3FC;">📶 连接 / 切换 WiFi</button>
        <button onclick="closeModal();go('level')" class="ind-btn" style="height:54px;font-size:17px;border-color:#F59E0B;color:#FDE68A;">⚖ 9点网床找平</button>
        <button onclick="toggleMainFan()" class="ind-btn" style="height:54px;font-size:16px;">模型风扇：${fanOn ? '开 (点关)' : '关 (点开)'}</button>
        <button onclick="toggleAuxFan()" class="ind-btn" style="height:54px;font-size:16px;">辅助风扇：${auxOn ? '开 (点关)' : '关 (点开)'}</button>
        <button onclick="firmwareRestart()" class="ind-btn" style="height:54px;font-size:16px;">↻ 重启 Klipper 固件</button>
        <button onclick="openModal('confirm-switch')" class="ind-btn" style="height:54px;font-size:15px;border-color:#60A5FA;color:#93C5FD;">切回原 KlipperScreen</button>
      </div>
      <button onclick="openModal('confirm-shutdown')" class="ind-btn-red" style="width:100%;height:52px;font-size:17px;margin-top:10px;">⏻ 安全关机</button>
    `;
  } else if (type === 'confirm-switch') {
    box.innerHTML = `
      <div class="modal-title">切回原版 KlipperScreen？</div>
      <div class="modal-desc">屏幕将在 3 秒内切换回原版 KlipperScreen 界面（不中断打印任务）。</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">取消</button>
        <button onclick="switchToKlipperScreen()" class="ind-btn-blue modal-btn">确认切回</button>
      </div>
    `;
  } else if (type === 'gcode-error') {
    const raw = data.message || '未知异常';
    let hint = '';
    if (/still triggered after retract/i.test(raw)) {
      hint = '限位开关回退后仍处于触发状态，请检查对应轴限位开关是否卡住或接触不良。';
    } else if (/Must home axis first/i.test(raw)) {
      hint = '请先执行「全部归零」后再移动轴。';
    } else if (/Extrude below minimum temp/i.test(raw)) {
      hint = '喷嘴温度过低，请先加热后再进退料。';
    } else if (/Move out of range/i.test(raw)) {
      hint = '目标坐标超出机器 500×500×500 mm 行程范围。';
    }
    box.innerHTML = `
      <div class="modal-title" style="color:#F87171;">⚠ 打印机提示异常</div>
      ${hint ? `<div class="modal-desc" style="color:#F8FAFC;font-weight:700;">${esc(hint)}</div>` : ''}
      <div class="mono" style="margin-top:12px;padding:12px 14px;border-radius:10px;background:#0F1216;border:1px solid #7F1D1D;color:#FCA5A5;font-size:14px;word-break:break-word;">${esc(raw)}</div>
      <button onclick="closeModal()" class="ind-btn-orange" style="width:100%;height:58px;font-size:20px;margin-top:18px;">我知道了</button>
    `;
  } else if (type === 'wifi-saved') {
    const n = data.net;
    const encSsid = encodeURIComponent(n.ssid);
    box.innerHTML = `
      <div class="modal-title">${esc(n.ssid)}</div>
      <div class="modal-desc">${n.in_use ? `当前已连接此 WiFi · IP：${esc(state.sysExtra.ip)}` : '此 WiFi 已保存密码，可直接一键连接。'}</div>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:18px;">
        ${!n.in_use && !n.out_of_range ? `<button onclick="connectWifiNow(decodeURIComponent('${encSsid}'), '', true)" class="ind-btn-orange" style="height:60px;font-size:20px;">✓ 一键直接连接</button>` : ''}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          ${!n.out_of_range ? `<button onclick="openWifiKeyboard(decodeURIComponent('${encSsid}'))" class="ind-btn" style="height:56px;font-size:17px;">重新输入密码</button>` : `<button onclick="closeModal()" class="ind-btn" style="height:56px;font-size:17px;">返回</button>`}
          <button onclick="forgetWifiNow(decodeURIComponent('${encSsid}'))" class="ind-btn-red" style="height:56px;font-size:17px;">忘记此网络</button>
        </div>
        <button onclick="closeModal()" class="ind-btn" style="height:50px;font-size:16px;">取消</button>
      </div>
    `;
  } else if (type === 'wifi-kb') {
    const dispPwd = state.wifiKbShow ? state.wifiKbPwd : '•'.repeat(state.wifiKbPwd.length);
    const encSsid = encodeURIComponent(state.wifiKbSsid);
    const r1 = ['1','2','3','4','5','6','7','8','9','0'];
    const r2 = state.wifiKbSymbols
      ? ['!','@','#','$','%','^','&','*','(',')']
      : (state.wifiKbShift ? ['Q','W','E','R','T','Y','U','I','O','P'] : ['q','w','e','r','t','y','u','i','o','p']);
    const r3 = state.wifiKbSymbols
      ? ['-','_','=','+','[',']','{','}',';',':']
      : (state.wifiKbShift ? ['A','S','D','F','G','H','J','K','L'] : ['a','s','d','f','g','h','j','k','l']);
    const r4 = state.wifiKbSymbols
      ? ['/', '\\', '|', '~', '`', '<', '>', ',', '.', '?']
      : (state.wifiKbShift ? ['Z','X','C','V','B','N','M','-','_','.'] : ['z','x','c','v','b','n','m','-','_','.']);

    const mkBtn = (k) => {
      const safeArg = JSON.stringify(k).replace(/"/g, '&quot;');
      return `<button onclick="wifiKbKey(${safeArg})" class="ind-btn kb-key">${esc(k)}</button>`;
    };

    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
        <div class="truncate" style="font-size:20px;font-weight:800;color:#FFFFFF;">连接 WiFi：<span style="color:#FF8A3D;">${esc(state.wifiKbSsid)}</span></div>
        <div style="display:flex;gap:8px;flex-shrink:0;">
          <button onclick="wifiKbKey('EYE')" class="ind-btn" style="height:40px;padding:0 14px;font-size:14px;">${state.wifiKbShow ? '隐藏密码' : '显示密码'}</button>
          <button onclick="wifiKbKey('CLR')" class="ind-btn" style="height:40px;padding:0 14px;font-size:14px;">清空</button>
        </div>
      </div>

      <div class="mono" style="margin-top:10px;padding:10px 14px;border-radius:12px;background:#0F1216;border:1.5px solid #FF7A29;font-size:24px;font-weight:700;min-height:50px;display:flex;align-items:center;justify-content:space-between;">
        <span class="truncate" style="color:${state.wifiKbPwd ? '#FFFFFF' : '#475569'};">${dispPwd ? esc(dispPwd) : '请点击下方键盘输入 WiFi 密码...'}</span>
        <span style="font-size:13px;color:#64748B;margin-left:10px;flex-shrink:0;">${state.wifiKbPwd.length} 位</span>
      </div>

      <div class="kb-row">${r1.map(mkBtn).join('')}</div>
      <div class="kb-row">${r2.map(mkBtn).join('')}</div>
      <div class="kb-row">
        ${r3.map(mkBtn).join('')}
        ${!state.wifiKbSymbols ? `<button onclick="wifiKbKey('BS')" class="ind-btn kb-key kb-wide">⌫ 退格</button>` : ''}
      </div>
      <div class="kb-row">
        ${!state.wifiKbSymbols ? `<button onclick="wifiKbKey('SHIFT')" class="ind-btn kb-key kb-wide ${state.wifiKbShift ? 'kb-active' : ''}">⇧ 大写</button>` : `<button onclick="wifiKbKey('BS')" class="ind-btn kb-key kb-wide">⌫ 退格</button>`}
        ${r4.map(mkBtn).join('')}
      </div>

      <div style="display:grid;grid-template-columns:1.2fr 1fr 2fr;gap:10px;margin-top:10px;">
        <button onclick="wifiKbKey('SYM')" class="ind-btn ${state.wifiKbSymbols ? 'kb-active' : ''}" style="height:54px;font-size:17px;">${state.wifiKbSymbols ? 'ABC 字母' : '#+= 符号'}</button>
        <button onclick="closeModal()" class="ind-btn" style="height:54px;font-size:17px;">取消</button>
        <button onclick="connectWifiNow(decodeURIComponent('${encSsid}'), state.wifiKbPwd, false)" class="ind-btn-orange" style="height:54px;font-size:20px;" ${state.wifiBusy ? 'disabled' : ''}>
          ${state.wifiBusy ? '正在连接中...' : '✓ 确认连接 WiFi'}
        </button>
      </div>
    `;
  } else if (type === 'mesh-save') {
    box.innerHTML = `
      <div class="modal-title" style="color:#4ADE80;">✓ 9 个点全部测量完成！</div>
      <div class="modal-desc">点击下方按钮立即将这份 9 点网床永久保存到系统，以后每次打印自动补偿全床高低不平（保存后重启固件约 3 秒）。</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">稍后再保存</button>
        <button onclick="meshSaveConfig()" class="ind-btn-green modal-btn">💾 立即保存生效</button>
      </div>
    `;
  } else if (type === 'confirm-shutdown') {
    box.innerHTML = `
      <div class="modal-title" style="color:#F87171;">确认关闭打印机主机？</div>
      <div class="modal-desc">将安全关闭 Linux 上位机系统，关机完成后再断总电源。</div>
      <div class="modal-footer-2">
        <button onclick="closeModal()" class="ind-btn modal-btn">取消</button>
        <button onclick="machineShutdown()" class="ind-btn-red modal-btn">确认关机</button>
      </div>
    `;
  }

  ov.classList.remove('hidden');
}

function closeModal() {
  state.modalType = null;
  document.getElementById('modal-overlay').classList.add('hidden');
}

function onOverlayClick(ev) {
  if (ev.target && ev.target.id === 'modal-overlay') {
    closeModal();
  }
}

/* ==================== MAIN RENDER ==================== */

function render(force = false) {
  lastRenderTime = Date.now();
  const c = document.getElementById('view-container');

  if ((state.wsConnected || state.httpAlive) && (state.klippyState === 'shutdown' || state.klippyState === 'error')) {
    c.innerHTML = renderAlertView();
    return;
  }

  if (state.view === 'home') c.innerHTML = renderHome();
  else if (state.view === 'files') c.innerHTML = renderFiles();
  else if (state.view === 'temp') c.innerHTML = renderTemp();
  else if (state.view === 'filament') c.innerHTML = renderFilament();
  else if (state.view === 'move') c.innerHTML = renderMove();
  else if (state.view === 'level') c.innerHTML = renderLevel();
  else if (state.view === 'wifi') c.innerHTML = renderWifi();
  else if (state.view === 'printing') c.innerHTML = renderPrinting();
  else if (state.view === 'complete') c.innerHTML = renderComplete();
}

/* ==================== BOOT ==================== */

if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
  document.body.classList.add('kiosk-touch');
}
updateTopBar();
render(true);
refreshSysExtra();
setInterval(refreshSysExtra, 15000);
connectWS();
