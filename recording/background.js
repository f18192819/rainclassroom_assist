/* Imported by the existing service worker; independent of question monitoring. */
importScripts('../recording/storage.js');

const RECORDING_ALARM = 'classroom-recording-deadline';
const RECORDING_OFFSCREEN = 'recording/offscreen.html';
let creatingRecordingDocument;
let recordingStateQueue = Promise.resolve();
const recordingDownloadTasks = new Map();

async function hasRecordingDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(RECORDING_OFFSCREEN)],
  });
  return contexts.length > 0;
}

async function ensureRecordingDocument() {
  if (creatingRecordingDocument) return creatingRecordingDocument;
  creatingRecordingDocument = (async () => {
    if (await hasRecordingDocument()) return;
    await chrome.offscreen.createDocument({
      url: RECORDING_OFFSCREEN,
      reasons: ['USER_MEDIA', 'BLOBS'],
      justification: 'Record microphone audio independently of the popup and save the finished recording.',
    });
  })();
  try { await creatingRecordingDocument; } finally { creatingRecordingDocument = null; }
}

async function sendToRecorder(type, extra = {}) {
  const result = await chrome.runtime.sendMessage({ target: 'recording-offscreen', type, ...extra });
  if (!result?.ok) throw new Error(result?.error || '录音后台没有响应');
  return result.state;
}

function saveRecordingState(state) {
  const task = recordingStateQueue.then(async () => {
    await chrome.storage.local.set({ recordingState: state });
    const recording = state.status === 'recording';
    await chrome.action.setBadgeText({ text: recording ? 'REC' : state.status === 'saving' ? '…' : state.status === 'error' ? '!' : '' });
    await chrome.action.setBadgeBackgroundColor({ color: recording ? '#dc2626' : '#6366f1' });
    if (recording) await chrome.alarms.create(RECORDING_ALARM, { when: state.deadline });
    else await chrome.alarms.clear(RECORDING_ALARM);
  });
  recordingStateQueue = task.catch(console.error);
  return task;
}

async function getRecordingState() {
  await recordingStateQueue;
  if (await hasRecordingDocument()) {
    const live = await sendToRecorder('status');
    // A restarted offscreen document has no active session; retain the last result.
    if (live.status !== 'idle') return live;
  }
  const { recordingState = { status: 'idle' } } = await chrome.storage.local.get('recordingState');
  if (['starting', 'recording', 'saving'].includes(recordingState.status)) {
    const interrupted = { ...recordingState, status: 'error', error: '上次录音或保存被中断，请在录音设置中恢复已暂存的音频。' };
    await saveRecordingState(interrupted);
    return interrupted;
  }
  return recordingState;
}

async function settleRecordingDownload(downloadId) {
  if (recordingDownloadTasks.has(downloadId)) {
    await recordingDownloadTasks.get(downloadId);
    // Recheck after the preceding event: its lookup may have preceded the
    // download-id association, or the download may have completed meanwhile.
    return settleRecordingDownload(downloadId);
  }
  const task = (async () => {
    const key = `recordingDownload:${downloadId}`;
    const data = await chrome.storage.local.get(key);
    const entry = data[key];
    if (!entry) return;
    const [download] = await chrome.downloads.search({ id: downloadId });
    if (download?.state === 'in_progress') return;
    const success = download?.state === 'complete';
    let handledLiveSession = false;
    if (await hasRecordingDocument()) {
      const live = await sendToRecorder('status');
      await sendToRecorder('download-result', { sessionId: entry.sessionId, downloadId, success });
      handledLiveSession = live.sessionId === entry.sessionId;
    }
    if (!handledLiveSession) {
      if (success) await RecordingStore.remove(entry.sessionId);
      const { recordingState } = await chrome.storage.local.get('recordingState');
      if (recordingState?.sessionId === entry.sessionId) {
        await saveRecordingState({ ...recordingState, status: success ? 'saved' : 'error', downloadId, error: success ? '' : '下载中断，请到录音设置恢复。' });
      }
    }
    await chrome.storage.local.remove(key);
  })();
  recordingDownloadTasks.set(downloadId, task);
  try { await task; } finally { recordingDownloadTasks.delete(downloadId); }
}

async function handleRecordingMessage(message) {
  switch (message.type) {
    case 'recording-state':
      await saveRecordingState(message.state);
      return {};
    case 'recording-download': {
      if (!message.url.startsWith(`blob:${chrome.runtime.getURL('')}`)) throw new Error('无效的录音下载地址');
      const downloadId = await chrome.downloads.download({
        url: message.url, filename: message.filename, saveAs: false, conflictAction: 'uniquify',
      });
      await chrome.storage.local.set({ [`recordingDownload:${downloadId}`]: { sessionId: message.sessionId } });
      // A small file may complete before onChanged can find the saved association.
      void settleRecordingDownload(downloadId).catch(console.error);
      return { downloadId };
    }
    case 'recording-status':
      await reconcileRecordingDownloads();
      return { state: await getRecordingState() };
    case 'recording-start':
      await ensureRecordingDocument();
      return { state: await sendToRecorder('start') };
    case 'recording-stop':
      if (!(await hasRecordingDocument())) return { state: await getRecordingState() };
      return { state: await sendToRecorder('stop', { reason: 'manual' }) };
    case 'recording-retry': {
      await reconcileRecordingDownloads();
      await ensureRecordingDocument();
      return { state: await sendToRecorder('retry', { sessionId: message.sessionId }) };
    }
    case 'recording-settings': {
      const url = chrome.runtime.getURL('recording/settings.html');
      const tabs = await chrome.tabs.query({});
      const existing = tabs.find(tab => tab.url === url);
      if (existing) {
        await chrome.tabs.update(existing.id, { active: true });
        await chrome.windows.update(existing.windowId, { focused: true });
      } else await chrome.tabs.create({ url });
      return {};
    }
    default: throw new Error('未知录音操作');
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== 'recording-worker') return;
  const allowedPages = ['popup/popup.html', 'recording/settings.html', RECORDING_OFFSCREEN].map(path => chrome.runtime.getURL(path));
  if (sender.id !== chrome.runtime.id || !allowedPages.includes(sender.url)) return;
  if (['recording-state', 'recording-download'].includes(message.type) && sender.url !== chrome.runtime.getURL(RECORDING_OFFSCREEN)) return;
  handleRecordingMessage(message).then(result => respond({ ok: true, ...result }), error => respond({ ok: false, error: error.message }));
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== RECORDING_ALARM) return;
  void (async () => {
    if (await hasRecordingDocument()) {
      const live = await sendToRecorder('status');
      if (live.status === 'recording' && Date.now() >= live.deadline) await sendToRecorder('stop', { reason: 'limit' });
    } else await getRecordingState();
  })().catch(console.error);
});

chrome.downloads.onChanged.addListener(delta => {
  if (delta.state) void settleRecordingDownload(delta.id).catch(console.error);
});

async function reconcileRecordingDownloads() {
  const all = await chrome.storage.local.get(null);
  await Promise.all(Object.keys(all).filter(key => key.startsWith('recordingDownload:')).map(key => settleRecordingDownload(Number(key.split(':')[1]))));
}

chrome.runtime.onStartup.addListener(() => {
  void reconcileRecordingDownloads().then(getRecordingState).catch(console.error);
});
