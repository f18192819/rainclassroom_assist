/**
 * background.js - Service Worker
 * Downloads question images in the background and calls the LLM API.
 */

importScripts('../recording/background.js');

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ANSWER_WAIT_MS = 60000;
const recentAnswerRequests = new Map();
const BACKGROUND_MONITOR_ALARM = 'rain-classroom-monitor-tick';

let backgroundMonitorTimerId = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'askLLM') {
    answerForQuestion(message, sender).then(sendResponse);
    return true;
  }

  if (message.type === 'ping') {
    sendResponse({ status: 'alive' });
    return false;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.apiKey || changes.model || changes.baseUrl || changes.monitoringActive) recentAnswerRequests.clear();

  if (changes.monitoringActive || changes.pollInterval) {
    void refreshBackgroundMonitor();
  }
});

chrome.runtime.onStartup.addListener(() => {
  void refreshBackgroundMonitor();
});

chrome.runtime.onInstalled.addListener(() => {
  void initializeApiSettings().then(refreshBackgroundMonitor).catch(console.error);
});

async function initializeApiSettings() {
  await chrome.storage.local.remove(['answerProvider', 'deepseekWebTabId']);
  const { apiKey, monitoringActive } = await chrome.storage.local.get(['apiKey', 'monitoringActive']);
  if (monitoringActive && !apiKey) await chrome.storage.local.set({ monitoringActive: false });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BACKGROUND_MONITOR_ALARM) {
    void refreshBackgroundMonitor();
  }
});

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== 'monitor-keepalive') return;
  port.onMessage.addListener((msg) => {
    if (msg?.type === 'keepalive' && !backgroundMonitorTimerId) {
      void refreshBackgroundMonitor();
    }
  });
});

void refreshBackgroundMonitor();

async function refreshBackgroundMonitor() {
  const data = await chrome.storage.local.get(['monitoringActive', 'pollInterval']);

  if (data.monitoringActive) {
    startBackgroundMonitor(data.pollInterval);
  } else {
    stopBackgroundMonitor();
  }
}

function startBackgroundMonitor(pollInterval) {
  if (backgroundMonitorTimerId) {
    clearInterval(backgroundMonitorTimerId);
    backgroundMonitorTimerId = null;
  }

  chrome.power?.requestKeepAwake?.('system');

  const intervalMs = Math.max(parseInt(pollInterval || 1500, 10) || 1500, 1000);
  void sendBackgroundMonitorTick();
  backgroundMonitorTimerId = setInterval(() => {
    void sendBackgroundMonitorTick();
  }, intervalMs);

  chrome.alarms.create(BACKGROUND_MONITOR_ALARM, { periodInMinutes: 0.5 });
}

function stopBackgroundMonitor() {
  if (backgroundMonitorTimerId) {
    clearInterval(backgroundMonitorTimerId);
    backgroundMonitorTimerId = null;
  }

  chrome.power?.releaseKeepAwake?.();
  chrome.alarms.clear(BACKGROUND_MONITOR_ALARM);
}

async function sendBackgroundMonitorTick() {
  if (!chrome.tabs?.query) return;
  const tabs = await chrome.tabs.query({ url: '*://*.yuketang.cn/*' });

  await Promise.allSettled(
    tabs
      .filter((tab) => tab.id)
      .map(async (tab) => {
        if (tab.autoDiscardable !== false && chrome.tabs.update) {
          await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
        }
        return chrome.tabs.sendMessage(tab.id, { type: 'backgroundMonitorTick' });
      })
  );
}

function answerForQuestion(message, sender) {
  if (!message.questionKey || sender.tab?.id == null) return handleAskLLM(message);
  // A classroom navigation can replace the content script while its request is in flight.
  const key = JSON.stringify([sender.tab.id, message.questionKey, message.prompt]);
  const now = Date.now();
  for (const [id, entry] of recentAnswerRequests) {
    if (entry.expires <= now) recentAnswerRequests.delete(id);
  }
  const existing = recentAnswerRequests.get(key);
  if (existing) return existing.request;
  const entry = { expires: Infinity };
  entry.request = handleAskLLM(message).then(result => {
    if (recentAnswerRequests.get(key) === entry) {
      if (result.answer) entry.expires = Date.now() + MAX_ANSWER_WAIT_MS;
      else recentAnswerRequests.delete(key);
    }
    return result;
  });
  recentAnswerRequests.set(key, entry);
  return entry.request;
}

async function handleAskLLM(message) {
  const downloadedImages = [];
  const controller = new AbortController();
  let stage = '读取配置';
  const timeoutMs = Math.min(MAX_ANSWER_WAIT_MS, Math.max(1000, Number(message.timeoutMs) || MAX_ANSWER_WAIT_MS));
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const cfg = await chrome.storage.local.get([
      'apiKey',
      'baseUrl',
      'model',
    ]);

    const apiKey = cfg.apiKey;
    const baseUrl = (cfg.baseUrl || 'https://llmapi.paratera.com/v1/').replace(
      /\/+$/,
      ''
    );
    const model = cfg.model || 'GLM-4.6V';

    if (!apiKey) {
      return { error: 'no_api_key', message: 'Please set API Key first.', retryable: false };
    }

    const question = message.question || {};
    const imageUrl = Array.isArray(question.imageUrls)
      ? question.imageUrls.find(Boolean) || ''
      : '';

    let imageDownloadMs = 0;
    if (imageUrl) {
      stage = '下载题图';
      const imgStart = Date.now();
      try {
        downloadedImages.push(await downloadImageAsDataUrl(imageUrl, controller.signal));
      } catch (e) {
        if (controller.signal.aborted) throw e;
        console.warn('[RainClassroom AI] Image download failed:', imageUrl, e);
      }
      imageDownloadMs = Date.now() - imgStart;
      console.log(
        `[RainClassroom AI] Downloaded ${downloadedImages.length ? 1 : 0}/1 image in ${imageDownloadMs}ms`
      );
    }

    if (!downloadedImages.length && imageUrl) {
      console.warn(
        '[RainClassroom AI] Image download failed, proceeding with text-only for',
        question.type
      );
    }

    stage = '等待 AI 接口';
    const llmStart = Date.now();
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: buildMessageContent(message.prompt, question, downloadedImages),
          },
        ],
      }),
    });

    if (!response.ok) {
      const errBody = await response.text();
      return {
        error: 'api_error',
        retryable: [408, 429].includes(response.status) || response.status >= 500,
        message: `API returned ${response.status}: ${errBody}`,
      };
    }

    const data = await response.json();
    const llmMs = Date.now() - llmStart;
    console.log(
      `[RainClassroom AI] LLM responded in ${llmMs}ms (image download ${imageDownloadMs}ms)`
    );
    const answer = data.choices?.[0]?.message?.content || '';
    return { answer, imageDownloadMs, llmMs };
  } catch (e) {
    if (controller.signal.aborted) {
      return { error: 'timeout', message: `在“${stage}”阶段达到请求时限（${Math.round(timeoutMs / 1000)} 秒）` };
    }
    return { error: 'exception', message: e.message };
  } finally {
    clearTimeout(timeout);
    downloadedImages.length = 0;
  }
}

function buildMessageContent(prompt, question, downloadedImages) {
  const content = [];

  for (const dataUrl of downloadedImages) {
    content.push({ type: 'image_url', image_url: { url: dataUrl } });
  }

  content.push({ type: 'text', text: buildQuestionText(prompt, question) });
  return content;
}

function buildQuestionText(prompt, question) {
  return [
    prompt || '',
    '',
    'Question context extracted from DOM:',
    question.type ? `Type: ${question.type}` : '',
    question.text ? `Visible text: ${question.text}` : '',
    Array.isArray(question.options) && question.options.length
      ? `Options: ${question.options.map((item) => `${item.key}. ${item.text}`).join(' | ')}`
      : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

async function downloadImageAsDataUrl(imageUrl, signal) {
  const response = await fetch(imageUrl, {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
    signal,
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_IMAGE_BYTES) {
    throw new Error(`Image is too large: ${contentLength} bytes`);
  }

  const blob = await response.blob();
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image is too large: ${blob.size} bytes`);
  }

  const mimeType = blob.type || guessMimeType(imageUrl);
  const buffer = await blob.arrayBuffer();
  return `data:${mimeType};base64,${arrayBufferToBase64(buffer)}`;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

function guessMimeType(url) {
  const cleanUrl = String(url).split('?')[0].toLowerCase();
  if (cleanUrl.endsWith('.jpg') || cleanUrl.endsWith('.jpeg')) return 'image/jpeg';
  if (cleanUrl.endsWith('.webp')) return 'image/webp';
  if (cleanUrl.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}
