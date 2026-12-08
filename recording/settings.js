const authorizeButton = document.getElementById('authorize');
const permissionStatus = document.getElementById('permissionStatus');
const recoveryStatus = document.getElementById('recoveryStatus');
let permission;

async function refreshPermission() {
  permission = await navigator.permissions.query({ name: 'microphone' });
  permissionStatus.textContent = permission.state === 'granted'
    ? '麦克风已授权，可以回到插件弹窗开始录音。'
    : permission.state === 'denied' ? '麦克风访问被阻止。请在地址栏的网站设置中允许麦克风，再重试。' : '尚未授权麦克风。';
  permission.onchange = () => { void refreshPermission(); };
}

authorizeButton.addEventListener('click', async () => {
  authorizeButton.disabled = true;
  let testStream;
  try {
    testStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    permissionStatus.textContent = '麦克风检测成功。现在请打开插件，点击“开始录音”。';
  } catch (error) {
    permissionStatus.textContent = `麦克风不可用：${error.message}。请检查浏览器授权、Windows 麦克风隐私设置和设备连接。`;
  } finally {
    testStream?.getTracks().forEach(track => track.stop());
    authorizeButton.disabled = false;
  }
});

async function refreshRecordings() {
  try {
    const result = await chrome.runtime.sendMessage({ target: 'recording-worker', type: 'recording-status' });
    if (!result?.ok) throw new Error(result?.error || '无法读取录音状态');
    const active = ['starting', 'recording', 'saving'].includes(result.state.status);
    const sessions = (await RecordingStore.sessions()).sort((a, b) => b.startedAt - a.startedAt);
    const list = document.getElementById('recordings');
    list.replaceChildren();
    recoveryStatus.textContent = sessions.length ? '缓存仅在文件下载成功后清除。' : '没有需要恢复的录音。';
    for (const session of sessions) {
      const row = document.createElement('div');
      row.className = 'recording-item';
      const label = document.createElement('p');
      label.textContent = session.filename;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = active ? '录音或保存进行中' : '重新下载';
      retry.disabled = active;
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        try {
          const response = await chrome.runtime.sendMessage({ target: 'recording-worker', type: 'recording-retry', sessionId: session.id });
          if (!response?.ok) throw new Error(response?.error || '恢复失败');
          await refreshRecordings();
        } catch (error) {
          recoveryStatus.textContent = error.message;
          retry.disabled = false;
        }
      });
      row.append(label, retry);
      list.append(row);
    }
  } catch (error) { recoveryStatus.textContent = error.message; }
}
document.getElementById('refresh').addEventListener('click', () => { void refreshRecordings(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.recordingState) void refreshRecordings();
});
void refreshPermission().catch(error => { permissionStatus.textContent = error.message; });
void refreshRecordings();
