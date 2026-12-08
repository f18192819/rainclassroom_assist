const MAX_RECORDING_MS = 150 * 60 * 1000;
let state = { status: 'idle' };
let context, source, recorder, stream, deadlineTimer, watchdog, flushTimer, session;
let writes = Promise.resolve();
let chunkIndex = 0;
let stopPromise;
let resolveStop;
let cacheError = '';
let emergencyChunks = [];
const downloadUrls = new Map();

function publish(update) {
  state = { ...state, ...update };
  // Audio capture must not depend on the service worker remaining awake.
  void chrome.runtime.sendMessage({ target: 'recording-worker', type: 'recording-state', state }).catch(console.error);
}

function releaseMicrophone() {
  clearTimeout(deadlineTimer);
  clearInterval(watchdog);
  clearTimeout(flushTimer);
  source?.disconnect();
  source = null;
  recorder?.port.close();
  recorder = null;
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  if (context) void context.close().catch(console.error);
  context = null;
}

async function start() {
  if (['starting', 'recording', 'saving'].includes(state.status)) throw new Error('已有录音正在进行或保存');
  if (emergencyChunks.length) throw new Error('请先在录音设置中重试保存上次录音');
  publish({ status: 'starting', error: '', filename: '', sessionId: null, stoppedAt: null, warning: '', downloadId: null });
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    context = new AudioContext({ sampleRate: 24000 });
    await context.audioWorklet.addModule('pcm-worklet.js');
    await context.resume();
    source = context.createMediaStreamSource(stream);
    recorder = new AudioWorkletNode(context, 'microphone-pcm', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0,
    });
    const startedAt = Date.now();
    const date = new Date(startedAt);
    const stamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}_${String(date.getHours()).padStart(2, '0')}-${String(date.getMinutes()).padStart(2, '0')}-${String(date.getSeconds()).padStart(2, '0')}`;
    session = { id: crypto.randomUUID(), filename: `课堂录音_${stamp}.wav`, mimeType: 'audio/wav', sampleRate: context.sampleRate, startedAt };
    await RecordingStore.putSession(session);
    writes = Promise.resolve();
    chunkIndex = 0;
    cacheError = '';
    emergencyChunks = [];
    stopPromise = new Promise(resolve => { resolveStop = resolve; });
    recorder.port.onmessage = ({ data: { pcm, final } }) => {
      if (pcm.length) cacheChunk(new Blob([pcm]));
      if (final) void finish();
    };
    recorder.onprocessorerror = () => {
      cacheError = '音频采集异常，仅保存已采集的部分';
      void finish();
    };
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => { void stop('device-ended'); }));
    source.connect(recorder);
    publish({ status: 'recording', startedAt, deadline: startedAt + MAX_RECORDING_MS, sessionId: session.id, filename: session.filename, reason: '' });
    deadlineTimer = setTimeout(() => { void stop('limit'); }, Math.max(0, state.deadline - Date.now()));
    watchdog = setInterval(() => {
      if (Date.now() >= state.deadline) void stop('limit');
    }, 1000);
    return state;
  } catch (error) {
    releaseMicrophone();
    publish({ status: 'error', error: `无法开启麦克风：${error.message}。请打开录音设置授权并检查设备。` });
    throw new Error(state.error);
  }
}

function cacheChunk(blob) {
  const index = chunkIndex++;
  writes = writes.then(async () => {
    try {
      await RecordingStore.putChunk(session.id, index, blob);
    } catch (error) {
      emergencyChunks.push({ index, blob });
      cacheError = `缓存写入失败：${error.message}`;
      void stop('storage-error');
    }
  });
}

function stop(reason = 'manual') {
  if (state.status === 'saving') return stopPromise || Promise.resolve(state);
  if (state.status !== 'recording') return Promise.resolve(state);
  publish({ status: 'saving', reason, stoppedAt: Date.now() });
  recorder.port.postMessage('stop');
  // A suspended or lost audio device might never acknowledge the final chunk.
  flushTimer = setTimeout(() => {
    cacheError ||= '设备未返回最后一段音频，已保存收到的部分';
    void finish();
  }, 2000);
  return stopPromise;
}

async function download(recording) {
  const blob = await RecordingStore.blob(recording);
  if (!blob.size) {
    await RecordingStore.remove(recording.id);
    const error = new Error('没有录到音频，请检查麦克风，等待几秒后再结束录音');
    error.noAudio = true;
    throw error;
  }
  const url = URL.createObjectURL(blob);
  downloadUrls.set(recording.id, url);
  try {
    const response = await chrome.runtime.sendMessage({ target: 'recording-worker', type: 'recording-download', url, sessionId: recording.id, filename: recording.filename });
    if (!response?.ok) throw new Error(response?.error || '下载启动失败');
  } catch (error) {
    URL.revokeObjectURL(url);
    downloadUrls.delete(recording.id);
    throw error;
  }
}

async function flushEmergencyChunks() {
  // Retry a transient cache failure before assembling the final file.
  while (emergencyChunks.length) {
    const chunk = emergencyChunks[0];
    await RecordingStore.putChunk(session.id, chunk.index, chunk.blob);
    emergencyChunks.shift();
  }
}

async function finish() {
  if (!recorder) return;
  try {
    if (state.status === 'recording') publish({ status: 'saving', reason: 'device-ended', stoppedAt: Date.now() });
    releaseMicrophone();
    await writes;
    await flushEmergencyChunks();
    await download(session);
  } catch (error) {
    publish({ status: 'error', error: error.noAudio ? error.message : `${error.message}；已暂存的音频可在录音设置中重试下载。` });
  } finally {
    resolveStop?.(state);
  }
}

async function retry(id) {
  if (['starting', 'recording', 'saving'].includes(state.status)) throw new Error('请等待当前录音或保存结束');
  if (emergencyChunks.length && session?.id !== id) throw new Error('请先保存当前缓存异常的录音');
  publish({ status: 'saving', sessionId: id, error: '', reason: 'recovery', stoppedAt: null, warning: '' });
  try {
    if (session?.id === id) await flushEmergencyChunks();
    const recording = (await RecordingStore.sessions()).find(item => item.id === id);
    if (!recording) throw new Error('未找到录音缓存');
    publish({ filename: recording.filename, startedAt: recording.startedAt });
    await download(recording);
  } catch (error) {
    publish({ status: 'error', error: error.message });
    throw error;
  }
  return state;
}

async function downloadResult(message) {
  if (message.success) await RecordingStore.remove(message.sessionId);
  const url = downloadUrls.get(message.sessionId);
  if (url) URL.revokeObjectURL(url);
  downloadUrls.delete(message.sessionId);
  if (state.sessionId === message.sessionId) {
    publish({ status: message.success ? 'saved' : 'error', error: message.success ? '' : '下载中断，音频缓存已保留，请到录音设置重试。', warning: cacheError, downloadId: message.downloadId });
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== 'recording-offscreen') return;
  const actions = {
    start,
    stop: () => stop(message.reason),
    status: () => state,
    retry: () => retry(message.sessionId),
    'download-result': () => downloadResult(message),
  };
  const action = actions[message.type];
  if (!action) return;
  Promise.resolve().then(action).then(result => respond({ ok: true, state: result }), error => respond({ ok: false, error: error.message }));
  return true;
});
