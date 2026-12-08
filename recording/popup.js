(() => {
  const button = document.getElementById('recordingToggle');
  const status = document.getElementById('recordingStatus');
  const timer = document.getElementById('recordingTimer');
  let current = { status: 'idle' };
  let busy = false;
  const request = async type => {
    const result = await chrome.runtime.sendMessage({ target: 'recording-worker', type });
    if (!result?.ok) throw new Error(result?.error || '录音服务无响应，请重新加载扩展');
    return result;
  };
  function render(state) {
    current = state;
    document.querySelector('.recording-panel').dataset.status = state.status;
    button.disabled = busy || ['starting', 'saving'].includes(state.status);
    button.textContent = state.status === 'recording' ? '结束并保存录音' : state.status === 'saving' ? '正在保存…' : state.status === 'starting' ? '正在开启麦克风…' : '开始录音';
    const descriptions = {
      idle: '结束后自动下载 WAV · 最长 2.5 小时',
      starting: '正在开启麦克风…',
      recording: '正在录音 · 关闭弹窗后继续，满 2.5 小时自动保存',
      saving: '录音已结束，正在保存到浏览器下载文件夹…',
      saved: `${state.reason === 'limit' ? '已达 2.5 小时，自动结束。' : ''}已下载：${state.filename || ''}${state.warning ? `（${state.warning}）` : ''}`,
      error: state.error || '录音出现异常，请打开录音设置查看。',
    };
    status.textContent = descriptions[state.status] || descriptions.idle;
    updateTimer();
  }
  function updateTimer() {
    const elapsed = current.status === 'recording' ? Date.now() - current.startedAt : current.stoppedAt ? current.stoppedAt - current.startedAt : 0;
    const seconds = Math.max(0, Math.min(9000, Math.floor(elapsed / 1000) || 0));
    timer.textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':') + ' / 02:30:00';
  }
  button.addEventListener('click', async () => {
    const wasRecording = current.status === 'recording';
    busy = true;
    render(current);
    try {
      if (!wasRecording) {
        const permission = await navigator.permissions.query({ name: 'microphone' });
        if (permission.state !== 'granted') {
          await request('recording-settings');
          return;
        }
      }
      const result = await request(wasRecording ? 'recording-stop' : 'recording-start');
      if (result.state) render(result.state);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      button.disabled = ['starting', 'saving'].includes(current.status);
    }
  });
  document.getElementById('recordingSettings').addEventListener('click', () => {
    void request('recording-settings').catch(error => { status.textContent = error.message; });
  });
  document.getElementById('recordingDownloads').addEventListener('click', () => { chrome.tabs.create({ url: 'chrome://downloads/' }); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.recordingState) render(changes.recordingState.newValue);
  });
  void request('recording-status').then(result => render(result.state)).catch(error => {
    status.textContent = error.message;
    button.disabled = false;
  });
  setInterval(updateTimer, 1000);
})();
