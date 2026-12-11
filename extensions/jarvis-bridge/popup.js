const $ = (id) => document.getElementById(id);
const status = async () => {
  const s = await chrome.storage.local.get({ token: '', port: 17373 });
  $('token').value = s.token || ''; $('port').value = Number(s.port) || 17373;
  chrome.runtime.sendMessage({ type: 'jarvis-status' }, (r) => {
    if (chrome.runtime.lastError) return;
    const ok = !!r?.connected;
    $('badge').classList.toggle('on', ok);
    const hub = r?.hubId ? ` · hub ${r.hubId}${r?.pid ? ` (PID ${r.pid})` : ''}` : '';
    $('status').textContent = ok ? `Connected${hub}` : s.token ? 'Disconnected' : 'Missing Token';
  });
};
$('save').addEventListener('click', async () => {
  const token = $('token').value.trim(); const port = Math.max(1, Math.min(65535, Number($('port').value) || 17373));
  await chrome.storage.local.set({ token, port }); $('msg').textContent = 'Saved. Jarvis is reconnecting…'; setTimeout(status, 500);
});
status();
