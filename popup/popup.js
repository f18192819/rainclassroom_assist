/**
 * popup.js — 插件弹出窗口逻辑
 * 负责：配置读写、启停控制、日志展示
 */

// ===== DOM 元素 =====
const toggleSwitch = document.getElementById('toggleSwitch');
const soundToggle = document.getElementById('soundEnabled');
const statusText = document.getElementById('statusText');
const apiKeyInput = document.getElementById('apiKey');
const baseUrlInput = document.getElementById('baseUrl');
const modelInput = document.getElementById('model');
const thresholdInput = document.getElementById('submitThreshold');
const thresholdValue = document.getElementById('thresholdValue');
const saveBtn = document.getElementById('saveBtn');
const saveMsg = document.getElementById('saveMsg');
const logBox = document.getElementById('logBox');
const clearLogsBtn = document.getElementById('clearLogsBtn');
const toggleApiKeyBtn = document.getElementById('toggleApiKeyVisibility');

// ===== 初始化：加载设置 =====
async function loadSettings() {
  const data = await chrome.storage.local.get([
    'apiKey',
    'baseUrl',
    'model',
    'submitThreshold',
    'monitoringActive',
    'soundEnabled',
    'logs',
  ]);

  apiKeyInput.value = data.apiKey || '';
  baseUrlInput.value = data.baseUrl || 'https://llmapi.paratera.com/v1/';
  modelInput.value = data.model || 'GLM-4.6V';
  thresholdInput.value = data.submitThreshold || 20;
  thresholdValue.textContent = `${thresholdInput.value}s`;
  const isActive = data.monitoringActive || false;
  toggleSwitch.checked = isActive;
  soundToggle.checked = data.soundEnabled !== false;
  soundToggle.disabled = false;
  updateStatusDisplay(isActive);

  renderLogs(data.logs || []);
}

function updateStatusDisplay(active) {
  if (active) {
    statusText.textContent = '✅ 监控运行中';
    statusText.classList.add('active');
  } else {
    statusText.textContent = '未启动';
    statusText.classList.remove('active');
  }
}

// ===== 滑块实时预览 =====
thresholdInput.addEventListener('input', () => {
  thresholdValue.textContent = `${thresholdInput.value}s`;
});

// ===== 保存设置 =====
saveBtn.addEventListener('click', async () => {
  const settings = {
    apiKey: apiKeyInput.value.trim(),
    baseUrl: baseUrlInput.value.trim(),
    model: modelInput.value.trim(),
    submitThreshold: parseInt(thresholdInput.value),
  };

  // 基本验证
  if (!settings.apiKey) {
    showSaveMsg('⚠️ 请填写 API Key', '#f87171');
    return;
  }
  if (!settings.baseUrl) {
    showSaveMsg('⚠️ 请填写 API Base URL', '#f87171');
    return;
  }

  await chrome.storage.local.set(settings);
  showSaveMsg('✅ 设置已保存', '#4ade80');
});

function showSaveMsg(text, color) {
  saveMsg.textContent = text;
  saveMsg.style.color = color;
  setTimeout(() => {
    saveMsg.textContent = '';
  }, 2500);
}

// ===== 开关控制 =====
soundToggle.addEventListener('change', async () => {
  const enabled = soundToggle.checked;
  try {
    await chrome.storage.local.set({ soundEnabled: enabled });
  } catch {
    soundToggle.checked = !enabled;
    showSaveMsg('响铃设置保存失败，请重试', '#f87171');
  }
});

toggleSwitch.addEventListener('change', async () => {
  const isActive = toggleSwitch.checked;

  // 检查是否已配置 API Key
  if (isActive) {
    const data = await chrome.storage.local.get('apiKey');
    if (!data.apiKey) {
      showSaveMsg('⚠️ 请先保存 API Key 再启动', '#f87171');
      toggleSwitch.checked = false;
      return;
    }
  }

  await chrome.storage.local.set({ monitoringActive: isActive });
  updateStatusDisplay(isActive);
});

// ===== API Key 显示/隐藏 =====
toggleApiKeyBtn.addEventListener('click', () => {
  if (apiKeyInput.type === 'password') {
    apiKeyInput.type = 'text';
    toggleApiKeyBtn.textContent = '🔒';
  } else {
    apiKeyInput.type = 'password';
    toggleApiKeyBtn.textContent = '👁';
  }
});

// ===== 日志渲染 =====
function renderLogs(logs) {
  if (!logs.length) {
    logBox.innerHTML = '<p class="log-empty">暂无日志</p>';
    return;
  }

  const atBottom = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;

  logBox.innerHTML = logs
    .map((entry) => `<div class="log-entry">${escapeHtml(entry)}</div>`)
    .join('');

  if (atBottom) {
    logBox.scrollTop = logBox.scrollHeight;
  }
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ===== 清空日志 =====
clearLogsBtn.addEventListener('click', async () => {
  await chrome.storage.local.set({ logs: [] });
  renderLogs([]);
});

// ===== 实时日志更新 =====
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  if (changes.logs) {
    renderLogs(changes.logs.newValue || []);
  }

  if (changes.soundEnabled) {
    soundToggle.checked = changes.soundEnabled.newValue !== false;
  }

  if (changes.monitoringActive) {
    const isActive = changes.monitoringActive.newValue;
    toggleSwitch.checked = isActive;
    updateStatusDisplay(isActive);
  }
});

// ===== 定时刷新日志（每秒） =====
setInterval(async () => {
  const data = await chrome.storage.local.get('logs');
  renderLogs(data.logs || []);
}, 1000);

// ===== 启动 =====
loadSettings();
