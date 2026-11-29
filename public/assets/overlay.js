import { connectWS, fmtClock, serverNow, setServerNow } from './common.js';

const overlay = document.querySelector('#overlay');
const sessionNode = document.querySelector('#session');
const sessionStatus = document.querySelector('#sessionStatus');
const sessionClock = document.querySelector('#sessionClock');
const clockValue = document.querySelector('#clockValue');
const playersNode = document.querySelector('#players');
const nextPlayerNode = document.querySelector('#nextPlayer');
const nextName = document.querySelector('#nextName');
let endsAt = null;

function renderPlayers(players) {
  playersNode.replaceChildren();

  for (const player of players) {
    const item = document.createElement('div');
    item.className = 'player';

    const slot = document.createElement('span');
    slot.className = 'slot';
    slot.textContent = `J${player.slot}`;

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = player.name;

    item.append(slot, name);
    playersNode.append(item);
  }
}

function renderClock() {
  if (endsAt === null) return;
  clockValue.textContent = fmtClock(endsAt - serverNow());
}

function renderState(state) {
  if (Number.isFinite(state.serverNow)) setServerNow(state.serverNow);
  const players = Array.isArray(state.players) ? state.players : [];
  const hasSession = players.length > 0;
  const hasNextPlayer = typeof state.nextPlayer === 'string' && state.nextPlayer.length > 0;

  sessionNode.classList.toggle('hidden', !hasSession);
  nextPlayerNode.classList.toggle('hidden', !hasNextPlayer);
  overlay.classList.toggle('hidden', !hasSession && !hasNextPlayer);

  if (hasSession) {
    renderPlayers(players);
    sessionStatus.textContent = state.status === 'playing' ? 'JOGANDO AGORA' : 'PREPARANDO';
    endsAt = Number.isFinite(state.endsAt) ? state.endsAt : null;
    sessionClock.classList.toggle('hidden', endsAt === null);
    renderClock();
  } else {
    endsAt = null;
  }

  if (hasNextPlayer) nextName.textContent = state.nextPlayer;
}

setInterval(renderClock, 1000);

connectWS({
  role: 'overlay',
  onOpen(message) {
    renderState(message);
  },
  onMessage(message) {
    if (message.type === 'overlay:state') renderState(message);
  },
});
