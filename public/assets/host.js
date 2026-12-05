import {
  fmtClock,
  remainingFrom,
  setServerNow,
  toast,
  connectWS,
} from './common.js';

const $ = (id) => document.getElementById(id);

let ws = null;
let key = '';
let stream = null;
const peers = new Map();
const inputChannels = new Map();
const voiceSenders = new Map();
const remoteVoiceTracks = new Map();
const remoteVoiceAudio = new Map();
let session = null;
const viewerSlots = new Set();
let readySent = false;
let bitrateKbps = 6000;
let fps = 60;
let captureMode = 'card';
let localCaptureSocket = null;
let localCaptureConnectPromise = null;
let localCaptureConnectResolve = null;
let localCaptureConnectReject = null;
let localCaptureConnectTimer = null;
let localCaptureStartResolve = null;
let localCaptureStartReject = null;
let localCaptureStartTimer = null;
let localCaptureReady = false;
let localCaptureActive = false;
let localCaptureStarting = false;
let localCaptureFallbackInProgress = false;
let localCaptureConfig = null;
const localCapturePeers = new Set();
const localCapturePendingSlots = new Set();
let iceServers = [];
let audioCtx = null;
let analyser = null;
let meterRaf = 0;
let statsTimer = null;
let lastStats = null;
let voiceOutputEnabled = true;

// Comandos por P2P: player ──DataChannel──> este host ──ws://127.0.0.1──> ponte.
const params = new URLSearchParams(location.search);
const LOCAL_PORT = Number(params.get('bridgePort') || localStorage.getItem('pl_bridge_port') || 8765);
const CAPTURE_PORT = Number(params.get('capturePort') || localStorage.getItem('pl_capture_port') || 8766);
let local = null;
let localReady = false;
let localTimer = null;
let localLastError = '';
let localHintShown = false;
const lastInputSeq = new Map();
const inputStats = { p2p: 0, dropped: 0 };

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

boot();

function boot() {
  restorePrefs();
  bindUI();
  applyCaptureMode();

  const saved = localStorage.getItem('xp_host_key') || '';
  if (saved) {
    $('hostKeyInput').value = saved;
    connect(saved);
  }

  setInterval(updateClock, 500);
}

function restorePrefs() {
  const prefs = JSON.parse(localStorage.getItem('xp_host_prefs') || '{}');
  if (prefs.autoStart === false) $('autoStart').checked = false;
  if (prefs.keepCapture === true) $('keepCapture').checked = true;
  if (['card', 'window', 'local', 'zero-copy'].includes(prefs.captureMode)) {
    captureMode = prefs.captureMode;
  }
  if (prefs.resolution) $('resSelect').value = prefs.resolution;
  if (prefs.fps) $('fpsSelect').value = prefs.fps;
  if (prefs.bitrate) $('bitrateSelect').value = prefs.bitrate;
  if (prefs.localResolution) $('localResSelect').value = prefs.localResolution;
  if (prefs.localFps) $('localFpsSelect').value = prefs.localFps;
  if (prefs.localBitrate) $('localBitrateSelect').value = prefs.localBitrate;
  if (Number.isInteger(prefs.localMonitorIndex)) $('localMonitorIndex').value = prefs.localMonitorIndex;
  bitrateKbps = Number($('bitrateSelect').value);
  fps = Number($('fpsSelect').value);
  $('videoSelect').dataset.saved = prefs.videoId || '';
  $('audioSelect').dataset.saved = prefs.audioId || '';
  if (Number.isFinite(prefs.previewWidth)) {
    $('previewWidth').value = String(Math.max(0, Math.min(960, prefs.previewWidth)));
  } else if (Number.isFinite(prefs.previewScale)) {
    const migratedWidth = prefs.previewScale === 0
      ? 0
      : Math.round(320 + (Math.min(100, Math.max(0, prefs.previewScale)) * 2.8));
    $('previewWidth').value = String(migratedWidth);
  }
  applyPreviewWidth();
}

function savePrefs() {
  localStorage.setItem('xp_host_prefs', JSON.stringify({
    autoStart: $('autoStart').checked,
    keepCapture: $('keepCapture').checked,
    captureMode,
    resolution: $('resSelect').value,
    fps: $('fpsSelect').value,
    bitrate: $('bitrateSelect').value,
    localResolution: $('localResSelect').value,
    localFps: $('localFpsSelect').value,
    localBitrate: $('localBitrateSelect').value,
    localMonitorIndex: Number($('localMonitorIndex').value),
    videoId: $('videoSelect').value || '',
    audioId: $('audioSelect').value || '',
    previewWidth: Number($('previewWidth').value),
  }));
}

function applyPreviewWidth() {
  const width = Number($('previewWidth').value);
  const frame = $('previewFrame');
  const preview = $('preview');
  frame.hidden = width === 0;
  if (width > 0) frame.style.width = `${width}px`;
  $('previewWidthValue').textContent = width === 0 ? 'oculta' : `${width} px`;

  if (width === 0) {
    preview.pause();
  } else if (stream && preview.srcObject && preview.paused) {
    preview.play().catch(() => {});
  }
}

function applyCaptureMode() {
  const windowMode = captureMode === 'window';
  const localMode = isLocalCaptureMode();
  const zeroCopyMode = captureMode === 'zero-copy';
  for (const btn of document.querySelectorAll('#sourceMode [data-mode]')) {
    btn.classList.toggle('active', btn.dataset.mode === captureMode);
  }
  $('cardFields').classList.toggle('hidden', windowMode || localMode);
  $('windowFields').classList.toggle('hidden', !windowMode);
  $('localFields').classList.toggle('hidden', !localMode);
  $('btnDetect').classList.toggle('hidden', windowMode || localMode);
  $('btnWindow').classList.toggle('hidden', !windowMode);
  $('btnStart').textContent = windowMode
    ? 'Escolher janela do jogo'
    : zeroCopyMode ? 'Iniciar GPU Zero-Copy'
      : localMode ? 'Iniciar captura DXGI' : 'Iniciar captura da placa';
  $('sourceHint').textContent = windowMode
    ? 'O jogo roda no próprio PC (Steam, emulador ou qualquer app).'
    : zeroCopyMode
      ? 'DXGI mantém os quadros na memória D3D11 até um encoder compatível.'
      : localMode
      ? 'O jogo roda neste PC e é capturado pela ponte local via DXGI.'
      : 'O jogo roda em um console ligado à placa de captura HDMI.';
  $('localCaptureDescription').innerHTML = zeroCopyMode
    ? 'Captura DXGI com conversão e codificação em <strong>D3D11Memory</strong>. Requer encoder H.264 que aceite essa memória na GPU.'
    : 'Captura a tela via DXGI no próprio PC. Prefira <strong>Janela sem bordas (Borderless Windowed)</strong>. Requer a ponte Python/GStreamer ativa neste PC; este modo não usa OBS Virtual Camera nem <code>getDisplayMedia</code>.';
  $('localCaptureDetails').textContent = zeroCopyMode
    ? 'Se a GPU ou os plugins não oferecerem o caminho D3D11, o host volta ao modo DXGI padrão (com cópia para memória do sistema) e avisa. Sem prévia local; voz dos jogadores não está disponível.'
    : 'A mídia vai direto da ponte ao player. O vídeo não aparece nesta prévia; áudio do jogo depende de WASAPI/Opus instalados; voz dos jogadores não está disponível. Os comandos usam o fallback WebSocket.';
}

function isLocalCaptureMode() {
  return captureMode === 'local' || captureMode === 'zero-copy';
}

/* ------------------------------------------------------------------ */
/* Conexão                                                            */
/* ------------------------------------------------------------------ */

function connect(hostKey) {
  key = hostKey.trim();
  if (!key) return toast('Informe a chave do host.', 'warn');
  localStorage.setItem('xp_host_key', key);

  ws?.close();
  setBadge('connecting', 'conectando');

  ws = connectWS({
    role: 'host',
    key,
    onStatus(status) {
      if (status === 'online') setBadge('live', 'conectado');
      else if (status === 'connecting') setBadge('reserved', 'conectando');
      else if (status === 'replaced') {
        setBadge('off', 'aberto em outro lugar');
        toast('Este host foi conectado em outra aba. Feche uma delas.', 'warn', 8000);
      } else setBadge('off', 'reconectando');
    },
    onOpen(msg) {
      $('authCard').classList.add('hidden');
      $('main').classList.remove('hidden');
      if (msg.iceServers?.length) iceServers = msg.iceServers;
      if (msg.state?.serverNow) setServerNow(msg.state.serverNow);
      applySession(msg.session);
      log('Conectado ao servidor como host.');
      connectLocal();
      loadDevices(false);
      updateUI();
    },
    onClose(event) {
      if (event?.code === 4001) log('Outra aba assumiu o papel de host.', 'warn');
      else log('Conexão com o servidor caiu. Tentando reconectar…', 'warn');
      if (isLocalCaptureMode() && localCaptureActive) closeLocalCapturePeers();
    },
    onMessage: handleMessage,
  });
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'host:state':
      if (msg.state?.serverNow) setServerNow(msg.state.serverNow);
      applySession(msg.session);
      break;

    case 'session:created':
    case 'session:started':
    case 'session:extended': {
      const previousStatus = session?.status;
      applySession(msg.session);
      log(`Sessão ${msg.type.split(':')[1]}${msg.session?.id ? ` (${msg.session.id.slice(-6)})` : ''}.`, 'info');
      if (msg.type === 'session:extended') toast('O dono adicionou tempo.', 'green');
      if (['provisioning', 'active'].includes(session?.status)) {
        if ($('autoStart').checked && !stream && captureMode === 'card') {
          log('Sessão paga: iniciando captura automática…');
          await startCapture();
        } else if (captureMode === 'window' && !stream) {
          log('Modo janela: clique em “Escolher janela do jogo” para publicar.', 'warn');
        } else if (isLocalCaptureMode() && localCaptureActive) {
          for (const slot of viewerSlots) await publishLocalCapture(slot);
        } else if (stream && !readySent) {
          sendReady();
        }
      }
      if (previousStatus === 'provisioning' && session?.status === 'active') {
        log('Relógio do jogador iniciado.');
      }
      break;
    }

    case 'session:warning':
      log(`Aviso enviado ao jogador: faltam ${msg.minutes} min.`);
      break;

    case 'session:ended':
      log('Sessão encerrada.', 'warn');
      applySession({ ...session, status: 'ended', endsAt: session?.endsAt ?? null });
      if ($('keepCapture').checked && stream) {
        closePeers();
        readySent = false;
        viewerSlots.clear();
        updateUI();
        log('Captura mantida ativa, aguardando o próximo jogador.');
      } else if ($('keepCapture').checked && localCaptureActive) {
        closePeers();
        closeLocalCapturePeers();
        readySent = false;
        viewerSlots.clear();
        updateUI();
        log('Captura DXGI mantida ativa, aguardando o próximo jogador.');
      } else {
        log('Parando captura.');
        teardown();
      }
      break;

    case 'viewer:joined':
      {
        const slot = Number(msg.playerSlot ?? 1);
        viewerSlots.add(slot);
        log(`Player ${slot} conectado.`);
        updateUI();
        if (isLocalCaptureMode() && localCaptureActive) await publishLocalCapture(slot);
        else if (stream) await publish(slot);
      }
      break;

    case 'viewer:left':
      {
        const slot = Number(msg.playerSlot ?? 1);
        viewerSlots.delete(slot);
        log(`Player ${slot} desconectou (o tempo continua correndo).`, 'warn');
        if (isLocalCaptureMode()) closeLocalCapturePeer(slot);
        else closePeer(slot);
        updateUI();
      }
      break;

    case 'answer':
      if (isLocalCaptureMode()) {
        const slot = Number(msg.playerSlot ?? 1);
        if (!sendLocalCapture({
          type: 'capture:answer',
          playerSlot: slot,
          payload: msg.payload,
        })) log(`Não foi possível encaminhar o answer do player ${slot}: ponte DXGI desconectada.`, 'error');
        break;
      }
      try {
        await peers.get(Number(msg.playerSlot ?? 1))?.setRemoteDescription(msg.payload);
        log(`Negociação WebRTC concluída para o player ${Number(msg.playerSlot ?? 1)}.`);
      } catch (err) {
        log(`Falha no answer: ${err.message}`, 'error');
      }
      break;

    case 'candidate':
      if (isLocalCaptureMode()) {
        sendLocalCapture({
          type: 'capture:candidate',
          playerSlot: Number(msg.playerSlot ?? 1),
          payload: msg.payload,
        });
        break;
      }
      try {
        await peers.get(Number(msg.playerSlot ?? 1))?.addIceCandidate(msg.payload);
      } catch {
        /* candidato atrasado */
      }
      break;

    case 'request-offer': {
      const slot = Number(msg.playerSlot ?? 1);
      if (isLocalCaptureMode() && localCaptureActive) await publishLocalCapture(slot);
      else if (stream) await publish(slot);
      break;
    }

    case 'input:ack':
      break;

    case 'error':
      if (msg.code === 'invalid_host_key') {
        toast('Chave do host inválida.', 'danger');
        $('main').classList.add('hidden');
        $('authCard').classList.remove('hidden');
        localStorage.removeItem('xp_host_key');
      } else {
        log(`Erro: ${msg.message}`, 'error');
      }
      break;

    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Comandos por P2P (DataChannel) → ponte local                       */
/* ------------------------------------------------------------------ */

function setLocalBadge(ready, reason = '') {
  $('localDot').className = `dot ${ready ? 'live' : 'off'}`;
  $('localText').textContent = ready ? 'ponte local: online' : 'ponte local: offline';
  const badge = $('localBadge');
  const url = `ws://127.0.0.1:${LOCAL_PORT}/local`;
  if (badge) {
    badge.title = ready ? `Canal local ativo em ${url}` : `Sem canal local em ${url}${reason ? ` — ${reason}` : ''}`;
  }
  const warn = $('localWarn');
  const text = $('localWarnText');
  if (!warn || !text) return;
  warn.classList.toggle('hidden', ready);
  if (!ready) text.textContent = reason || `Nada escutando em ${url}.`;
}

/** Explica, em português, por que o canal local não abriu (o erro do browser é mudo). */
function localFailureHint(event) {
  const url = `ws://127.0.0.1:${LOCAL_PORT}/local`;
  if (event?.code === 4401) {
    return 'a ponte recusou a chave do host — o campo do /host tem de ter a mesma HOST_KEY que a ponte usa (veja em /admin → ver chave do host).';
  }
  if (event?.code === 4001) return 'outra aba do /host assumiu o canal local.';
  const secure = location.protocol === 'https:'
    ? ` Esta página é https: o Chrome/Edge pedem permissão de "rede local" para abrir ${url}. ` +
      'Se você já negou antes, clique no cadeado do endereço → Configurações do site → Rede local → Permitir, e recarregue. ' +
      'No console da ponte deve aparecer "Canal local em ws://127.0.0.1:' + LOCAL_PORT + '/local".'
    : '';
  if (!event || event.code === 1006 || event.code === 1000) {
    return `sem resposta da ponte em ${url}. Confirme que a ponte está rodando NESTE PC e escutando nesta porta ` +
      `(BRIDGE_LOCAL_PORT); se BRIDGE_LOCAL_PORT for outro valor, abra /host?bridgePort=PORTA.` + secure;
  }
  return `falhou (código ${event.code}${event.reason ? `: ${event.reason}` : ''}) em ${url}.` + secure;
}

function sendLocal(message) {
  if (local?.readyState === WebSocket.OPEN) local.send(JSON.stringify(message));
}

function sendInputChannel(slot, message) {
  const channel = inputChannels.get(slot);
  if (channel?.readyState === 'open') {
    try {
      channel.send(JSON.stringify(message));
    } catch {
      /* canal fechando */
    }
  }
}

/** Diz ao player se os comandos P2P têm para onde ir (ponte local conectada). */
function announceRoute(slot) {
  sendInputChannel(slot, { k: 'route', ok: localReady });
}

function connectLocal() {
  clearTimeout(localTimer);
  if (!key) return;
  if (local && local.readyState <= WebSocket.OPEN) return;

  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${LOCAL_PORT}/local`);
  } catch (err) {
    const hint = `o navegador recusou abrir o canal local (${err.message}).`;
    setLocalBadge(false, hint);
    if (hint !== localLastError) log(`Ponte local indisponível: ${hint}`, 'warn');
    localLastError = hint;
    localTimer = setTimeout(connectLocal, 5000);
    return;
  }
  local = socket;

  socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', key }));
  socket.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'hello' && msg.ok) {
      localReady = true;
      localLastError = '';
      setLocalBadge(true);
      log('Ponte de controle local conectada: comandos por P2P liberados.');
      for (const slot of inputChannels.keys()) announceRoute(slot);
    } else if (msg.type === 'pong') {
      sendInputChannel(Number(msg.playerSlot ?? 1), { k: 'pong', id: msg.id });
    }
  };
  const down = (event) => {
    if (local !== socket) return;
    const was = localReady;
    localReady = false;
    local = null;
    const hint = localFailureHint(event);
    setLocalBadge(false, hint);
    if (was) {
      log('Ponte de controle local desconectada. Comandos voltam pelo WebSocket.', 'warn');
      for (const slot of inputChannels.keys()) announceRoute(slot);
    } else if (hint !== localLastError) {
      // Só loga quando a causa muda, para não inundar o painel a cada retentativa.
      log(`Ponte local indisponível: ${hint}`, 'warn');
      if (!localHintShown && location.protocol === 'https:') {
        localHintShown = true;
        toast('O navegador bloqueou a ponte local. Autorize o acesso à rede local para este site e confirme que a ponte está neste PC.', 'warn', 12000);
      }
    }
    localLastError = hint;
    localTimer = setTimeout(connectLocal, 3000);
  };
  socket.onclose = down;
  socket.onerror = () => {};
}

function onInputChannelMessage(raw, slot) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (msg.k === 'i') {
    // Canal não ordenado: descarta pacotes mais velhos que o último aplicado.
    if (!Number.isFinite(msg.s) || msg.s <= (lastInputSeq.get(slot) ?? -1)) return;
    lastInputSeq.set(slot, msg.s);
    if (!localReady) {
      inputStats.dropped++;
      return;
    }
    inputStats.p2p++;
    sendLocal({ type: 'input', payload: { ...msg.p, playerSlot: slot } });
  } else if (msg.k === 'ping') {
    if (localReady) sendLocal({ type: 'ping', id: msg.id, playerSlot: slot });
    else announceRoute(slot);
  }
}

function setBadge(kind, text) {
  $('connDot').className = `dot ${kind}`;
  $('connText').textContent = text;
}

/* ------------------------------------------------------------------ */
/* Sessão                                                             */
/* ------------------------------------------------------------------ */

function applySession(next) {
  if (next === null || next === undefined) {
    if (session && ['provisioning', 'active'].includes(session.status)) return;
    session = null;
  } else {
    session = { ...(session ?? {}), ...next };
  }
  updateUI();
}

function updateUI() {
  const status = session?.status;
  const badge = $('sessionBadge');
  const badgeText = $('sessionBadgeText');

  if (!status || status === 'ended' || status === 'forfeited') {
    badgeText.textContent = status ? 'encerrada' : 'sem sessão';
    badge.className = 'badge';
    $('sessionState').textContent = status ? 'encerrada' : '—';
    $('sessionCustomer').textContent = '—';
    $('sessionHours').textContent = '—';
  } else {
    badgeText.textContent = status === 'active' ? 'ativa' : 'provisionando';
    badge.className = `badge ${status === 'active' ? 'green' : 'purple'}`;
    $('sessionState').textContent = status === 'active' ? 'jogando' : 'preparando';
    $('sessionCustomer').textContent = session.customerFirstName ?? '—';
    $('sessionHours').textContent = session.minutes ? `${session.minutes} min` : '—';
  }

  $('viewerState').textContent = viewerSlots.size ? `${viewerSlots.size} conectado(s)` : 'não';
  $('publishState').textContent = (
    [...peers.values()].some((peer) => peer.connectionState === 'connected')
    || localCapturePeers.size > 0
  ) ? 'sim'
    : 'não';

  const captureActive = Boolean(stream || localCaptureActive);
  $('btnStart').disabled = captureActive || localCaptureStarting;
  $('btnStop').disabled = !captureActive;
  $('btnPublish').disabled = !captureActive || !['active', 'provisioning'].includes(status);

  if (stream) {
    const track = stream.getVideoTracks()[0];
    const settings = track?.getSettings?.() ?? {};
    $('previewBadge').textContent = settings.width
      ? `${settings.width}×${settings.height} @ ${Math.round(settings.frameRate ?? 0)}`
      : 'sinal ativo';
  } else if (isLocalCaptureMode() && localCaptureActive) {
    const captureLabel = captureMode === 'zero-copy' ? 'GPU Zero-Copy' : 'DXGI';
    $('previewBadge').textContent = localCapturePeers.size
      ? `${captureLabel} · ${localCapturePeers.size} player(s)`
      : `${captureLabel} · aguardando player`;
  } else {
    $('previewBadge').textContent = 'sem sinal';
  }

  updateClock();
}

function updateClock() {
  const clock = $('sessionClock');
  if (!session?.endsAt) {
    clock.textContent = '—';
    clock.classList.remove('warn', 'danger');
    return;
  }
  if (session.status !== 'active') {
    clock.textContent = '—';
    return;
  }
  const left = remainingFrom(session.endsAt);
  clock.textContent = fmtClock(left);
  clock.classList.toggle('warn', left <= 5 * 60_000 && left > 60_000);
  clock.classList.toggle('danger', left <= 60_000);
}

/* ------------------------------------------------------------------ */
/* Captura                                                            */
/* ------------------------------------------------------------------ */

async function loadDevices(requestPermission) {
  try {
    if (requestPermission) {
      const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      temp.getTracks().forEach((t) => t.stop());
      log('Permissão de câmera/microfone concedida (usada só para listar a placa).');
    }
  } catch (err) {
    log(`Permissão negada ou indisponível: ${err.message}`, 'warn');
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const videos = devices.filter((d) => d.kind === 'videoinput');
  const audios = devices.filter((d) => d.kind === 'audioinput');

  fillSelect($('videoSelect'), videos, 'Nenhuma placa encontrada');
  fillSelect($('audioSelect'), audios, 'Sem áudio (vídeo mudo)');

  $('deviceCount').textContent = `${videos.length} vídeo · ${audios.length} áudio`;
  log(`Dispositivos: ${videos.length} entrada(s) de vídeo, ${audios.length} de áudio.`);

  if (videos.length) {
    const saved = $('videoSelect').dataset.saved;
    const match = videos.find((d) => d.deviceId === saved)
      ?? videos.find((d) => /capture|elgato|avermedia|hdmi|usb video|game/i.test(d.label))
      ?? videos[0];
    if (match) $('videoSelect').value = match.deviceId;
  }
  if (audios.length) {
    const saved = $('audioSelect').dataset.saved;
    const match = audios.find((d) => d.deviceId === saved)
      ?? audios.find((d) => /capture|elgato|avermedia|hdmi|usb|line/i.test(d.label))
      ?? audios[0];
    if (match) $('audioSelect').value = match.deviceId;
  }

  savePrefs();
  return { videos, audios };
}

function fillSelect(select, devices, emptyLabel) {
  const current = select.value;
  select.innerHTML = '';

  if (!devices.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = emptyLabel;
    select.appendChild(option);
    return;
  }

  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label || `Dispositivo ${device.deviceId.slice(0, 6)}`;
    select.appendChild(option);
  }
  if (current && devices.some((d) => d.deviceId === current)) select.value = current;
}

async function startCapture() {
  if (stream) return stream;

  const videoId = $('videoSelect').value;
  const audioId = $('audioSelect').value;
  const [width, height] = $('resSelect').value.split('x').map(Number);
  fps = Number($('fpsSelect').value);
  bitrateKbps = Number($('bitrateSelect').value);

  const constraints = {
    video: {
      ...(videoId ? { deviceId: { exact: videoId } } : {}),
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: fps, max: fps },
    },
    audio: audioId
      ? {
          deviceId: { exact: audioId },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48000,
        }
      : false,
  };

  try {
    log('Abrindo a placa de captura…');
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    log(`Falha ao abrir a captura: ${err.message}`, 'error');
    toast('Não foi possível abrir a placa de captura. Veja o log.', 'danger', 7000);
    stream = null;
    return null;
  }

  const videoTrack = stream.getVideoTracks()[0];
  const audioTrack = stream.getAudioTracks()[0];
  const settings = videoTrack?.getSettings?.() ?? {};

  if (videoTrack) videoTrack.contentHint = 'motion';
  if (audioTrack) audioTrack.contentHint = 'music';

  $('preview').srcObject = stream;
  $('preview').play().catch(() => {});
  applyPreviewWidth();

  log(
    `Captura ativa: ${settings.width ?? '?'}×${settings.height ?? '?'} `
    + `@ ${Math.round(settings.frameRate ?? 0)}fps — ${videoTrack?.label ?? 'vídeo'}`,
  );
  if (audioTrack) {
    const a = audioTrack.getSettings?.() ?? {};
    log(`Áudio: ${audioTrack.label} (${a.sampleRate ?? '?'} Hz, ${a.channelCount ?? '?'} canais).`);
  } else {
    log('Sem áudio capturado: o jogador ouvirá silêncio.', 'warn');
  }

  setupMeter(stream);
  updateUI();

  if (['provisioning', 'active'].includes(session?.status)) sendReady();
  for (const slot of viewerSlots) await publish(slot);

  return stream;
}

async function startWindowCapture() {
  if (stream) return toast('Pare a captura atual primeiro.', 'warn');
  if (!navigator.mediaDevices?.getDisplayMedia) {
    log('Este navegador não suporta captura de janela. Use Chrome ou Edge atualizado.', 'error');
    return toast('Captura de janela indisponível neste navegador.', 'danger', 7000);
  }
  try {
    log('Abrindo seletor de janela (jogo/emulador)…');
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 60 },
      audio: true,
    });
    stream = display;
    $('preview').srcObject = display;
    $('preview').play().catch(() => {});
    applyPreviewWidth();
    setupMeter(display);
    log('Captura de janela ativa. Mantenha a janela do jogo visível.');
    updateUI();
    if (['provisioning', 'active'].includes(session?.status)) sendReady();
    for (const slot of viewerSlots) await publish(slot);
  } catch (err) {
    if (err.name === 'NotAllowedError') {
      log('Captura de janela cancelada pelo operador.', 'warn');
    } else {
      log(`Falha na captura de janela: ${err.message}`, 'error');
    }
  }
}

function sendReady() {
  const sourceReady = isLocalCaptureMode()
    ? localCapturePeers.size > 0
    : Boolean(stream);
  if (!ws?.ready || !sourceReady || !session) return;
  if (readySent) return;
  const sent = ws.send({ type: 'stream:ready' });
  if (sent) {
    readySent = true;
    log('Transmissão publicada: o relógio do jogador começou a contar.');
    toast('Transmissão no ar. Relógio iniciado.', 'green', 5000);
  }
}

function setLocalCaptureStatus(text) {
  const status = $('localCaptureStatus');
  if (status) status.textContent = text;
}

function connectLocalCapture() {
  if (localCaptureReady && localCaptureSocket?.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  if (localCaptureConnectPromise) return localCaptureConnectPromise;
  if (!Number.isInteger(CAPTURE_PORT) || CAPTURE_PORT < 1 || CAPTURE_PORT > 65535) {
    return Promise.reject(new Error('Porta da ponte DXGI inválida. Use /host?capturePort=PORTA.'));
  }

  const url = `ws://127.0.0.1:${CAPTURE_PORT}/capture`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    return Promise.reject(new Error(`Não foi possível abrir ${url}: ${err.message}`));
  }
  localCaptureSocket = socket;
  setLocalCaptureStatus(`Conectando à ponte em ${url}…`);

  const connection = new Promise((resolve, reject) => {
    const settle = (callback, value) => {
      if (!localCaptureConnectResolve && !localCaptureConnectReject) return;
      clearTimeout(localCaptureConnectTimer);
      localCaptureConnectTimer = null;
      localCaptureConnectResolve = null;
      localCaptureConnectReject = null;
      callback(value);
    };
    localCaptureConnectResolve = () => settle(resolve);
    localCaptureConnectReject = (error) => settle(reject, error);
    localCaptureConnectTimer = setTimeout(() => {
      localCaptureConnectReject?.(new Error(`A ponte DXGI não respondeu em ${url}.`));
      socket.close();
    }, 7000);

    socket.onopen = () => {
      try {
        socket.send(JSON.stringify({ type: 'capture:hello', key }));
      } catch (err) {
        localCaptureConnectReject?.(new Error(`Falha ao autenticar na ponte DXGI: ${err.message}`));
        socket.close();
      }
    };
    socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        log('A ponte DXGI enviou uma mensagem inválida.', 'error');
        return;
      }
      handleLocalCaptureMessage(message);
    };
    socket.onerror = () => {};
    socket.onclose = (event) => {
      const error = new Error(
        event.code === 4001
          ? 'Outra aba do /host já está usando a ponte DXGI.'
          : `Ponte DXGI desconectada (código ${event.code || 'sem resposta'}).`,
      );
      localCaptureConnectReject?.(error);
      if (localCaptureSocket === socket) {
        const wasActive = localCaptureActive;
        localCaptureSocket = null;
        localCaptureReady = false;
        localCaptureActive = false;
        localCaptureStarting = false;
        localCapturePeers.clear();
        localCapturePendingSlots.clear();
        if (localCaptureStartReject) {
          clearTimeout(localCaptureStartTimer);
          localCaptureStartReject(error);
          localCaptureStartResolve = null;
          localCaptureStartReject = null;
        }
        setLocalCaptureStatus('Ponte de captura desconectada.');
        updateUI();
        if (wasActive && isLocalCaptureMode()) {
          log(error.message, 'error');
          toast('A ponte DXGI desconectou. O vídeo parou.', 'danger', 7000);
        }
      }
    };
  });
  localCaptureConnectPromise = connection.finally(() => {
    localCaptureConnectPromise = null;
    clearTimeout(localCaptureConnectTimer);
    localCaptureConnectTimer = null;
  });
  return localCaptureConnectPromise;
}

function sendLocalCapture(message) {
  if (localCaptureSocket?.readyState !== WebSocket.OPEN) return false;
  try {
    localCaptureSocket.send(JSON.stringify(message));
    return true;
  } catch (err) {
    log(`Falha ao enviar comando à ponte DXGI: ${err.message}`, 'error');
    return false;
  }
}

function handleLocalCaptureMessage(message) {
  const slot = Number(message.playerSlot ?? 1);
  switch (message.type) {
    case 'capture:ready':
      localCaptureReady = true;
      setLocalCaptureStatus('Ponte conectada; autenticação concluída.');
      log(`Ponte DXGI conectada em ws://127.0.0.1:${CAPTURE_PORT}.`);
      localCaptureConnectResolve?.();
      break;

    case 'capture:started':
      localCaptureActive = true;
      localCaptureStarting = false;
      setLocalCaptureStatus(
        captureMode === 'zero-copy'
          ? 'GPU Zero-Copy ativa; aguardando player para iniciar o encoder.'
          : 'Captura DXGI ativa; aguardando player para iniciar o encoder.',
      );
      log(
        captureMode === 'zero-copy'
          ? 'Ponte GPU Zero-Copy armada. A captura WebRTC começa quando um player entrar.'
          : 'Ponte DXGI armada. A captura WebRTC começa quando um player entrar.',
      );
      updateUI();
      if (localCaptureStartResolve) {
        clearTimeout(localCaptureStartTimer);
        localCaptureStartTimer = null;
        localCaptureStartResolve();
        localCaptureStartResolve = null;
        localCaptureStartReject = null;
      }
      for (const playerSlot of viewerSlots) publishLocalCapture(playerSlot);
      break;

    case 'capture:stopped':
      if (message.playerSlot !== undefined) {
        localCapturePeers.delete(slot);
        localCapturePendingSlots.delete(slot);
      } else {
        localCaptureActive = false;
        localCaptureStarting = false;
        localCapturePeers.clear();
        localCapturePendingSlots.clear();
        setLocalCaptureStatus('Captura DXGI parada.');
      }
      updateUI();
      break;

    case 'capture:offer':
      if (!ws?.ready || !ws.send({
        type: 'offer',
        payload: message.payload,
        playerSlot: slot,
        captureMode: 'local',
      })) {
        localCapturePendingSlots.delete(slot);
        log(`Não foi possível encaminhar a oferta DXGI do player ${slot} ao servidor.`, 'error');
      } else {
        log(`Oferta DXGI do player ${slot} encaminhada ao servidor.`);
      }
      break;

    case 'capture:candidate':
      if (!ws?.ready || !ws.send({ type: 'candidate', payload: message.payload, playerSlot: slot })) {
        log(`Não foi possível encaminhar ICE da ponte DXGI para o player ${slot}.`, 'warn');
      }
      break;

    case 'capture:peer-connected':
      localCapturePendingSlots.delete(slot);
      localCapturePeers.add(slot);
      setLocalCaptureStatus(`Vídeo DXGI conectado ao player ${slot}.`);
      log(`Vídeo DXGI conectado ao player ${slot}.`);
      updateUI();
      sendReady();
      break;

    case 'capture:peer-closed':
      localCapturePeers.delete(slot);
      localCapturePendingSlots.delete(slot);
      updateUI();
      break;

    case 'capture:audio-warning': {
      const warning = message.message || `Áudio indisponível para o player ${slot}.`;
      setLocalCaptureStatus(`Vídeo DXGI ativo; ${warning}`);
      log(`Áudio DXGI: ${warning}`, 'warn');
      if (isLocalCaptureMode()) toast(warning, 'warn', 7000);
      break;
    }

    case 'capture:error': {
      const error = new Error(message.message || 'Erro desconhecido na ponte DXGI.');
      error.fallbackAvailable = message.fallbackAvailable === true;
      const startPending = Boolean(localCaptureStartReject);
      const shouldFallback = !startPending
        && captureMode === 'zero-copy'
        && error.fallbackAvailable;
      if (message.playerSlot !== undefined) {
        localCapturePendingSlots.delete(slot);
        localCapturePeers.delete(slot);
      }
      if (startPending) {
        clearTimeout(localCaptureStartTimer);
        localCaptureStartTimer = null;
        localCaptureStartReject(error);
        localCaptureStartResolve = null;
        localCaptureStartReject = null;
      }
      if (!(captureMode === 'zero-copy' && error.fallbackAvailable)) {
        setLocalCaptureStatus(`Erro: ${error.message}`);
        log(`Ponte DXGI: ${error.message}`, 'error');
        if (isLocalCaptureMode()) {
          toast(`Falha na captura DXGI: ${error.message}`, 'danger', 8000);
        }
      }
      if (shouldFallback) fallbackToLegacyCapture(error);
      updateUI();
      break;
    }

    default:
      log(`Mensagem desconhecida da ponte DXGI: ${message.type}`, 'warn');
  }
}

async function startLocalCapture() {
  if (localCaptureActive || localCaptureStarting) return;
  localCaptureStarting = true;
  updateUI();

  try {
    await connectLocalCapture();
    const [width, height] = $('localResSelect').value.split('x').map(Number);
    const monitorIndex = Number($('localMonitorIndex').value);
    const localFps = Number($('localFpsSelect').value);
    const localBitrate = Number($('localBitrateSelect').value);
    if (!Number.isInteger(monitorIndex) || monitorIndex < -1) {
      throw new Error('Índice de monitor inválido; use -1 para o monitor principal.');
    }

    localCaptureConfig = {
      width,
      height,
      fps: localFps,
      bitrate: localBitrate,
      monitorIndex,
      iceServers,
    };
    const mode = captureMode === 'zero-copy' ? 'zero-copy' : 'legacy';
    setLocalCaptureStatus(
      mode === 'zero-copy' ? 'Iniciando GPU Zero-Copy…' : 'Iniciando captura DXGI…',
    );
    await armLocalCapture(localCaptureConfig, mode);
    savePrefs();
  } catch (err) {
    if (captureMode === 'zero-copy' && err.fallbackAvailable) {
      await fallbackToLegacyCapture(err);
      return;
    }
    localCaptureStarting = false;
    setLocalCaptureStatus(`Não foi possível iniciar: ${err.message}`);
    log(`Falha ao iniciar a ponte de captura: ${err.message}`, 'error');
    toast(`Não foi possível iniciar a captura: ${err.message}`, 'danger', 8000);
  } finally {
    updateUI();
  }
}

function armLocalCapture(config, mode) {
  let rejectStart;
  const started = new Promise((resolve, reject) => {
    localCaptureStartResolve = resolve;
    localCaptureStartReject = reject;
    rejectStart = reject;
    localCaptureStartTimer = setTimeout(() => {
      localCaptureStartResolve = null;
      localCaptureStartReject = null;
      localCaptureStartTimer = null;
      reject(new Error('A ponte de captura não confirmou o início.'));
    }, 10000);
  });
  if (!sendLocalCapture({
    type: 'capture:start',
    config: { ...config, mode },
  })) {
    clearTimeout(localCaptureStartTimer);
    localCaptureStartTimer = null;
    localCaptureStartResolve = null;
    localCaptureStartReject = null;
    rejectStart(new Error('A conexão com a ponte de captura foi perdida.'));
  }
  return started;
}

async function fallbackToLegacyCapture(reason) {
  if (
    localCaptureFallbackInProgress
    || captureMode !== 'zero-copy'
    || (!localCaptureActive && !localCaptureStarting)
    || !localCaptureConfig
  ) return;
  localCaptureFallbackInProgress = true;
  captureMode = 'local';
  localCapturePeers.clear();
  localCapturePendingSlots.clear();
  localCaptureActive = false;
  localCaptureStarting = true;
  savePrefs();
  applyCaptureMode();
  updateUI();
  setLocalCaptureStatus('GPU Zero-Copy indisponível; iniciando DXGI padrão…');
  log(`GPU Zero-Copy indisponível (${reason.message}). Alternando para DXGI padrão.`, 'warn');
  toast('GPU Zero-Copy indisponível; usando DXGI padrão (com cópia para RAM).', 'warn', 9000);

  try {
    await armLocalCapture(localCaptureConfig, 'legacy');
    log('Fallback para DXGI padrão iniciado.');
  } catch (error) {
    localCaptureActive = false;
    localCaptureStarting = false;
    setLocalCaptureStatus(`Fallback DXGI também falhou: ${error.message}`);
    log(`Falha no fallback para DXGI padrão: ${error.message}`, 'error');
    toast(`Não foi possível iniciar o fallback DXGI: ${error.message}`, 'danger', 9000);
  } finally {
    localCaptureFallbackInProgress = false;
    updateUI();
  }
}

async function publishLocalCapture(slot = 1) {
  if (!localCaptureActive || !localCaptureReady || !ws?.ready) return;
  if (localCapturePendingSlots.has(slot)) return;
  localCapturePendingSlots.add(slot);
  if (!sendLocalCapture({ type: 'capture:publish', playerSlot: slot, iceServers })) {
    localCapturePendingSlots.delete(slot);
    log(`Não foi possível iniciar a transmissão DXGI para o player ${slot}.`, 'error');
    return;
  }
  log(`Solicitando transmissão DXGI para o player ${slot}…`);
}

function closeLocalCapturePeer(slot) {
  localCapturePeers.delete(slot);
  localCapturePendingSlots.delete(slot);
  sendLocalCapture({ type: 'capture:stop', playerSlot: slot });
}

function closeLocalCapturePeers() {
  for (const slot of new Set([...localCapturePeers, ...localCapturePendingSlots])) {
    closeLocalCapturePeer(slot);
  }
}

function stopLocalCapture() {
  sendLocalCapture({ type: 'capture:stop' });
  localCaptureActive = false;
  localCaptureStarting = false;
  localCapturePeers.clear();
  localCapturePendingSlots.clear();
  if (localCaptureStartReject) {
    clearTimeout(localCaptureStartTimer);
    localCaptureStartReject(new Error('Captura DXGI interrompida.'));
    localCaptureStartResolve = null;
    localCaptureStartReject = null;
  }
  setLocalCaptureStatus('Captura DXGI parada.');
}

async function publish(slot = 1) {
  if (!stream || !ws?.ready) return;

  closePeer(slot);
  log(`Negociando vídeo com o player ${slot}…`);
  const pc = new RTCPeerConnection({ iceServers });
  peers.set(slot, pc);
  const gameAudioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
  const voiceTransceiver = pc.addTransceiver('audio', { direction: 'sendonly' });
  voiceSenders.set(slot, voiceTransceiver.sender);
  syncForwardedVoice(slot);

  // Canal de comandos: não ordenado e sem reenvio (comportamento de UDP).
  // Um estado antigo de botão não vale a pena ser reenviado.
  const inputDC = pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 });
  inputChannels.set(slot, inputDC);
  inputDC.onopen = () => {
    lastInputSeq.set(slot, -1);
    log(`Canal de comandos P2P do player ${slot} aberto.`);
    announceRoute(slot);
  };
  inputDC.onclose = () => {
    log(`Canal de comandos P2P do player ${slot} fechado.`, 'warn');
    sendLocal({ type: 'release', playerSlot: slot });
  };
  inputDC.onmessage = (event) => onInputChannelMessage(event.data, slot);

  pc.onicecandidate = (event) => {
    if (event.candidate) ws?.send({ type: 'candidate', payload: event.candidate, playerSlot: slot });
  };

  pc.onconnectionstatechange = () => {
    if (peers.get(slot) !== pc) return;
    const state = pc.connectionState;
    if (state === 'connected') {
      log(`Player ${slot} recebendo vídeo (P2P conectado).`);
      startStats(pc);
    } else if (state === 'failed') {
      log(`Conexão P2P do player ${slot} falhou. O player vai pedir nova negociação.`, 'error');
    } else if (state === 'disconnected') {
      log(`Conexão P2P do player ${slot} instável.`, 'warn');
    }
    updateUI();
  };

  pc.ontrack = (event) => {
    if (peers.get(slot) !== pc || event.track.kind !== 'audio') return;
    receiveVoiceTrack(slot, event.track);
  };

  const audioTrack = stream.getAudioTracks()[0];
  if (audioTrack) {
    try {
      await gameAudioTransceiver.sender.replaceTrack(audioTrack);
    } catch (err) {
      log(`Falha ao adicionar áudio do jogo: ${err.message}`, 'error');
    }
  }
  for (const track of stream.getVideoTracks()) {
    const sender = pc.addTrack(track, stream);
    await tuneSender(sender, true);
  }

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send({ type: 'offer', payload: offer, playerSlot: slot });
  } catch (err) {
    log(`Falha ao criar oferta para o player ${slot}: ${err.message}`, 'error');
    closePeer(slot);
  }
  updateUI();
}

async function tuneSender(sender, isVideo) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    if (isVideo) {
      params.encodings[0].maxBitrate = bitrateKbps * 1000;
      params.encodings[0].maxFramerate = fps;
      params.degradationPreference = 'maintain-framerate';
    }
    await sender.setParameters(params);
  } catch (err) {
    log(`Ajuste de bitrate ignorado: ${err.message}`, 'warn');
  }
}

function closePeer(slot) {
  const channel = inputChannels.get(slot);
  const peer = peers.get(slot);
  clearReceivedVoice(slot);
  inputChannels.delete(slot);
  peers.delete(slot);
  voiceSenders.delete(slot);
  lastInputSeq.delete(slot);
  if (channel) {
    channel.onclose = null;
    sendLocal({ type: 'release', playerSlot: slot });
    try {
      channel.close();
    } catch {
      /* ignore */
    }
  }
  try {
    peer?.close();
  } catch {
    /* ignore */
  }
  if (peers.size === 0) stopStats();
  updateUI();
}

function receiveVoiceTrack(slot, track) {
  clearReceivedVoice(slot);
  remoteVoiceTracks.set(slot, track);

  const audio = new Audio();
  audio.autoplay = true;
  audio.playsInline = true;
  audio.srcObject = new MediaStream([track]);
  remoteVoiceAudio.set(slot, audio);
  track.onended = () => clearReceivedVoice(slot);
  syncForwardedVoice();
  updateVoiceStatus();
  playRemoteVoice(slot, audio);
}

function clearReceivedVoice(slot) {
  const track = remoteVoiceTracks.get(slot);
  if (track) track.onended = null;
  remoteVoiceTracks.delete(slot);

  const audio = remoteVoiceAudio.get(slot);
  if (audio) {
    audio.pause();
    audio.srcObject = null;
  }
  remoteVoiceAudio.delete(slot);

  for (const [targetSlot, sender] of voiceSenders) {
    if (targetSlot !== slot && sender.track === track) {
      sender.replaceTrack(null).catch((err) => {
        log(`Falha ao parar o retorno de voz para o player ${targetSlot}: ${err.message}`, 'warn');
      });
    }
  }
  syncForwardedVoice();
  updateVoiceStatus();
}

function syncForwardedVoice(targetSlot = null) {
  for (const [slot, sender] of voiceSenders) {
    if (targetSlot !== null && targetSlot !== slot) continue;
    const sourceTrack = [...remoteVoiceTracks]
      .find(([sourceSlot, track]) => sourceSlot !== slot && track.readyState === 'live')?.[1] ?? null;
    if (sender.track === sourceTrack) continue;
    sender.replaceTrack(sourceTrack).catch((err) => {
      log(`Falha ao encaminhar voz para o player ${slot}: ${err.message}`, 'warn');
    });
  }
}

function updateVoiceStatus() {
  const status = $('voiceStatus');
  if (!status) return;
  status.textContent = remoteVoiceTracks.size
    ? `recebendo voz de ${remoteVoiceTracks.size} player${remoteVoiceTracks.size === 1 ? '' : 's'}`
    : 'aguardando voz';
}

function playRemoteVoice(slot, audio) {
  if (!voiceOutputEnabled) return;
  audio.play().then(() => {
    $('btnVoiceOutput').classList.add('hidden');
  }).catch((err) => {
    voiceOutputEnabled = false;
    $('btnVoiceOutput').classList.remove('hidden');
    log(`Reprodução de voz bloqueada; ative o áudio para o OBS capturar: ${err.message}`, 'warn');
  });
}

function closePeers() {
  for (const slot of [...peers.keys()]) closePeer(slot);
}

function teardown() {
  closePeers();
  stopMeter();
  if (localCaptureActive || localCaptureStarting) stopLocalCapture();
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  $('preview').srcObject = null;
  readySent = false;
  viewerSlots.clear();
  updateUI();
  log('Captura parada.');
}

/* ------------------------------------------------------------------ */
/* Medidor de áudio                                                   */
/* ------------------------------------------------------------------ */

function setupMeter(mediaStream) {
  stopMeter();
  const audioTrack = mediaStream.getAudioTracks()[0];
  const bar = $('meterBar');
  const text = $('meterText');

  if (!audioTrack) {
    text.textContent = 'sem áudio';
    bar.style.width = '0%';
    return;
  }

  try {
    audioCtx = new AudioContext();
    const source = audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    const sink = audioCtx.createGain();
    sink.gain.value = 0;
    source.connect(analyser);
    analyser.connect(sink);
    sink.connect(audioCtx.destination);

    const buffer = new Uint8Array(analyser.fftSize);

    const loop = () => {
      analyser.getByteTimeDomainData(buffer);
      let peak = 0;
      for (let i = 0; i < buffer.length; i++) {
        peak = Math.max(peak, Math.abs(buffer[i] - 128));
      }
      const pct = Math.min(100, (peak / 128) * 140);
      bar.style.width = `${pct}%`;
      text.textContent = pct < 1 ? 'silêncio' : pct < 12 ? 'baixo' : pct < 60 ? 'ok' : 'alto';
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
  } catch (err) {
    text.textContent = 'erro';
    log(`Medidor de áudio: ${err.message}`, 'warn');
  }
}

function stopMeter() {
  cancelAnimationFrame(meterRaf);
  meterRaf = 0;
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  analyser = null;
  const bar = $('meterBar');
  if (bar) bar.style.width = '0%';
  const text = $('meterText');
  if (text) text.textContent = '—';
}

/* ------------------------------------------------------------------ */
/* Estatísticas                                                       */
/* ------------------------------------------------------------------ */

function startStats() {
  if (statsTimer) return;
  statsTimer = setInterval(sendStats, 3000);
}

function stopStats() {
  clearInterval(statsTimer);
  statsTimer = null;
  lastStats = null;
}

async function sendStats() {
  const pc = [...peers.values()].find((peer) => peer.connectionState === 'connected');
  if (!pc) return;
  try {
    const report = await pc.getStats();
    let out = null;
    let pair = null;

    report.forEach((entry) => {
      if (entry.type === 'outbound-rtp' && entry.kind === 'video') out = entry;
      if (entry.type === 'candidate-pair' && entry.state === 'succeeded'
        && (entry.nominated || entry.selected)) pair = entry;
    });
    if (!out) return;

    const nowTs = performance.now();
    let bitrate = null;
    if (lastStats && nowTs > lastStats.ts) {
      bitrate = ((out.bytesSent - lastStats.bytes) * 8) / ((nowTs - lastStats.ts) / 1000);
    }
    lastStats = { ts: nowTs, bytes: out.bytesSent };

    ws?.send({
      type: 'stream:stats',
      payload: {
        bitrateKbps: bitrate ? Math.round(bitrate / 1000) : null,
        fps: out.framesPerSecond ?? null,
        quality: out.qualityLimitationReason ?? null,
        rttMs: pair?.currentRoundTripTime != null
          ? Math.round(pair.currentRoundTripTime * 1000)
          : null,
        width: out.frameWidth ?? null,
        height: out.frameHeight ?? null,
      },
    });

    if (out.qualityLimitationReason && out.qualityLimitationReason !== 'none') {
      log(`Qualidade limitada por: ${out.qualityLimitationReason}`, 'warn');
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* Log + UI                                                           */
/* ------------------------------------------------------------------ */

function log(message, level = 'info') {
  const host = $('log');
  if (!host) return;
  const entry = document.createElement('div');
  entry.className = `entry ${level}`;
  const time = new Date().toLocaleTimeString('pt-BR');
  entry.innerHTML = `<time>${time}</time><span class="type">${level}</span><span class="detail"></span>`;
  entry.querySelector('.detail').textContent = message;
  host.prepend(entry);
  while (host.children.length > 120) host.lastChild.remove();
  console.log(`[host] ${message}`);
}

function bindUI() {
  $('btnConnect').addEventListener('click', () => connect($('hostKeyInput').value));
  $('btnRetryLocal')?.addEventListener('click', () => {
    // Fecha a tentativa atual para forçar uma nova conexão imediata.
    try {
      local?.close();
    } catch {
      /* ignore */
    }
    local = null;
    localLastError = '';
    localHintShown = false;
    connectLocal();
  });
  $('btnVoiceOutput').addEventListener('click', async () => {
    voiceOutputEnabled = true;
    try {
      await Promise.all([...remoteVoiceAudio].map(([, audio]) => audio.play()));
      $('btnVoiceOutput').classList.add('hidden');
      log('Reprodução da voz dos jogadores ativada para a saída de áudio do PC.');
    } catch (err) {
      voiceOutputEnabled = false;
      log(`Não foi possível reproduzir a voz: ${err.message}`, 'error');
      toast('Não foi possível ativar o áudio de voz. Verifique a saída de som do PC.', 'danger');
    }
  });

  $('hostKeyInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') connect($('hostKeyInput').value);
  });

  $('btnDetect').addEventListener('click', async () => {
    $('btnDetect').disabled = true;
    $('btnDetect').textContent = 'Detectando…';
    try {
      await loadDevices(true);
      toast('Dispositivos atualizados.', 'green');
    } catch (err) {
      log(`Não foi possível listar dispositivos: ${err.message}`, 'error');
    } finally {
      $('btnDetect').disabled = false;
      $('btnDetect').textContent = 'Detectar dispositivos';
    }
  });

  $('btnStart').addEventListener('click', () => {
    if (captureMode === 'window') return startWindowCapture();
    if (isLocalCaptureMode()) return startLocalCapture();
    return startCapture();
  });
  $('btnWindow').addEventListener('click', startWindowCapture);
  $('sourceMode').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-mode]');
    if (!btn || btn.dataset.mode === captureMode) return;
    if (stream || localCaptureActive || localCaptureStarting) {
      return toast('Pare a captura antes de trocar a fonte.', 'warn');
    }
    captureMode = btn.dataset.mode;
    savePrefs();
    applyCaptureMode();
  });
  $('btnStop').addEventListener('click', () => {
    if ((stream || localCaptureActive)
      && !confirm('Parar a captura? O jogador vai ficar sem imagem, mas o relógio continua.')) return;
    teardown();
  });
  $('btnPublish').addEventListener('click', async () => {
    if (isLocalCaptureMode()) {
      if (!localCaptureActive) return toast('Inicie a captura primeiro.', 'warn');
      if (!['provisioning', 'active'].includes(session?.status)) {
        return toast('Não há sessão ativa para publicar.', 'warn');
      }
      await publishLocalCapture();
      return;
    }
    if (!stream) return toast('Inicie a captura primeiro.', 'warn');
    if (!['provisioning', 'active'].includes(session?.status)) {
      return toast('Não há sessão ativa para publicar.', 'warn');
    }
    await publish();
  });

  $('btnClearLog').addEventListener('click', () => {
    $('log').innerHTML = '';
  });

  for (const id of [
    'videoSelect', 'audioSelect', 'resSelect', 'fpsSelect', 'bitrateSelect',
    'localMonitorIndex', 'localResSelect', 'localFpsSelect', 'localBitrateSelect',
    'autoStart', 'keepCapture',
  ]) {
    $(id).addEventListener('change', savePrefs);
  }
  $('previewWidth').addEventListener('input', applyPreviewWidth);
  $('previewWidth').addEventListener('change', savePrefs);

  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    loadDevices(false).catch(() => {});
  });

  window.addEventListener('beforeunload', () => {
    sendLocalCapture({ type: 'capture:stop' });
    stream?.getTracks().forEach((t) => t.stop());
    for (const peer of peers.values()) peer.close();
    localCaptureSocket?.close();
  });
}
