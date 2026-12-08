/* Shared by the offscreen recorder and the microphone/recovery page. */
globalThis.RecordingStore = (() => {
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('classroom-recordings', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('sessions', { keyPath: 'id' });
        request.result.createObjectStore('chunks', { keyPath: ['sessionId', 'index'] });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return database;
  }
  async function transaction(stores, mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let request;
      try { request = operation(tx); } catch (error) { tx.abort(); reject(error); return; }
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('录音缓存写入失败'));
    });
  }
  const range = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  function wavHeader(dataBytes, sampleRate) {
    const bytes = new Uint8Array(44);
    const view = new DataView(bytes.buffer);
    const text = new TextEncoder();
    bytes.set(text.encode('RIFF'), 0);
    view.setUint32(4, 36 + dataBytes, true);
    bytes.set(text.encode('WAVEfmt '), 8);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // Linear PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    bytes.set(text.encode('data'), 36);
    view.setUint32(40, dataBytes, true);
    return bytes;
  }

  return {
    putSession: session => transaction(['sessions'], 'readwrite', tx => tx.objectStore('sessions').put(session)),
    sessions: () => transaction(['sessions'], 'readonly', tx => tx.objectStore('sessions').getAll()),
    putChunk: (sessionId, index, blob) => transaction(['chunks'], 'readwrite', tx => tx.objectStore('chunks').put({ sessionId, index, blob })),
    async blob(session) {
      const chunks = await transaction(['chunks'], 'readonly', tx => tx.objectStore('chunks').getAll(range(session.id)));
      const parts = chunks.map(chunk => chunk.blob);
      if (session.mimeType === 'audio/wav' && parts.length) {
        const dataBytes = parts.reduce((sum, part) => sum + part.size, 0);
        if (dataBytes) parts.unshift(wavHeader(dataBytes, session.sampleRate));
      }
      return new Blob(parts, { type: session.mimeType });
    },
    remove: id => transaction(['sessions', 'chunks'], 'readwrite', tx => {
      tx.objectStore('sessions').delete(id);
      return tx.objectStore('chunks').delete(range(id));
    }),
  };
})();
