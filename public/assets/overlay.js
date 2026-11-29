import { connectWS } from './common.js';

const overlay = document.querySelector('#overlay');
const playersNode = document.querySelector('#players');

function renderPlayers(players) {
  playersNode.replaceChildren();

  if (!Array.isArray(players) || players.length === 0) {
    overlay.classList.add('hidden');
    return;
  }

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

  overlay.classList.remove('hidden');
}

connectWS({
  role: 'overlay',
  onOpen(message) {
    renderPlayers(message.players);
  },
  onMessage(message) {
    if (message.type === 'overlay:state') renderPlayers(message.players);
  },
});
