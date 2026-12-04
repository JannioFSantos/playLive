# AGENTS.md — Guia do projeto para IAs

> Lido automaticamente por assistentes de código (Copilot, Claude Code, Cursor, etc.).
> **Atualize este arquivo sempre que uma mudança estrutural for feita** para a IA
> continuar a par do projeto.

## O que é o Play Live

Espectadores de uma live do YouTube entram numa fila, o dono escolhe quem joga e a
pessoa joga **no PC/Xbox do dono** pelo navegador. O jogador recebe o vídeo do jogo
em tempo real e envia comandos (controle físico ou de toque) de volta.

Sem dependências npm no servidor (WebSocket próprio em `src/ws.js`), Node 22+.

## Arquitetura (fluxo de dados)

```
YouTube live ──vídeo──> página inicial (/) ──fila + chat──> Servidor
                            └──────────────────────────────────────────┐
Servidor Play Live (sinalização WebRTC, relógio, sessão, fila, chat)   │
        │                                                              │
        ├──> Jogador (/play) <── vídeo WebRTC P2P ── PC do jogo (/host)│
        └── comandos: DataChannel P2P ──> /host ──ws://127.0.0.1──> ponte ──> controle virtual
                        DXGI: DataChannel P2P ──> serviço DXGI ──ws://127.0.0.1──> /host ──> ponte
                        (reserva: WebSocket via servidor ─────────────> ponte)
```

- **Vídeo/áudio**: P2P (host → jogador). O servidor só faz a sinalização (`offer`,
  `answer`, `candidate`).
- **Comandos**: caminho preferido é DataChannel P2P; nos modos de navegador o
  `/host` recebe e encaminha os comandos. No DXGI, o DataChannel termina no
  serviço Python, que os repassa localmente ao `/host`. Se o canal ou a ponte
  local não estiver acessível, o player volta sozinho para o WebSocket.
- **A ponte só aplica comandos com sessão ativa** informada pelo servidor.

## Estrutura

| Pasta/arquivo | Responsabilidade |
|---|---|
| `src/server.js` | HTTP + rotas (páginas, API, admin, download da ponte) |
| `src/realtime.js` | WebSocket de sinalização/presença (host, bridge, viewer, admin, overlay) |
| `src/ws.js` | Servidor WebSocket mínimo (RFC 6455), sem dependências |
| `src/live.js` | **Uma** sala: lobby/fila, escolha manual e automática |
| `src/live-chat.js` | Chat da live |
| `src/sessions.js` | Ciclo de vida da sessão (provisioning → active → ended) |
| `src/availability.js` | Trava "só escolhe com host/ponte online" |
| `src/config.js` | Config, segredos persistidos e `rotateHostKey()` |
| `src/state.js`, `src/store.js`, `src/bus.js` | Persistência JSON, mutações e barramento de eventos |
| `public/` | Frontend: `index.html`, `admin.html`, `host.html`, `play.html`, `overlay.html` + `assets/*.js` |
| `tools/gamepad-bridge/` | Ponte de controle (Node): `bridge.js`, `mapping.js`, `vpad.py` |
| `PlayLivePonte.exe` | Lançador Windows (Rust) com ponte de controle e serviço DXGI embutidos |
| `test/` | Testes com `node --test` (sem dependências) |

## Comandos

```bash
npm start          # sobe o servidor (carrega .env se existir)
npm run dev        # servidor com watch
npm test           # todos os testes
npm run bridge     # ponte de controle real (Windows + ViGEmBus)
npm run bridge:dry # ponte sem criar controle virtual
```

## Regras que quebram o sistema se esquecidas

1. **P2P exige a ponte local**: o `/host` precisa abrir `ws://127.0.0.1:8765/local`
   (porta `BRIDGE_LOCAL_PORT`). Host e ponte têm de rodar **no mesmo PC**. No DXGI,
   o serviço de captura também usa o `/host` para encaminhar o DataChannel à ponte.
   Sem ponte local, o player usa o WebSocket pelo servidor (`/host` mostra
   *ponte local: offline*).
2. **HTTPS + ponte local (Private Network Access)**: o Chrome bloqueia a página
   `https://.../host` abrir `ws://127.0.0.1` se a ponte não responder ao preflight
   **e** ao 101 com `Access-Control-Allow-Private-Network`. Isso está em
   `src/ws.js` (`upgradeHeaders`) e no `bridge.js` (`startLocal`). Não remova.
3. **`PlayLivePonte.exe` embute cópias da ponte e do serviço DXGI**:
   `tools/gamepad-bridge/` e `tools/capture-bridge/`. Se qualquer um mudar, o
   `.exe` precisa ser regenerado (projeto Rust em
   `D:\documentos\programasPython\playliveCentroDeControlePC`): sincronizar
   `runtime/`, rodar `cargo build --release` e copiar
   `target\release\playlive-bridge-launcher.exe` para `PlayLivePonte.exe` (no
   projeto do launcher **e** na raiz deste repositório). O launcher verifica e
   oferece instalar os requisitos DXGI via winget/MSYS2/pip; a captura só inicia
   quando o usuário clica em **Iniciar DXGI**.
4. **`HOST_KEY` do ambiente vence o arquivo**: em `src/config.js`,
   `hostKey: env('HOST_KEY') || persistedSecret('host-key.txt')`. Ao renovar a chave
   com o botão do `/admin`, ela é gravada em `data/host-key.txt`, mas **a do `.env`
   volta a valer no próximo restart**. Confirme que `/host` e ponte usam a mesma chave
   que o servidor está usando de fato.
5. **`BRIDGE_URL`**: `ws://` para servidor HTTP puro, `wss://` para HTTPS/Caddy.
   `wss://localhost:8080` contra um `npm start` (HTTP) quebra a ponte.

## Estado atual (mudanças recentes)

- Correção de **Private Network Access** para o canal local em páginas HTTPS
  (preflight + 101), commits `4736555` e `b3ec450`.
- Botão **⬇ Ponte** no `/admin` servindo `PlayLivePonte.exe` (`/download/ponte`).
- Botão **renovar chave** no `/admin` (`rotate_host_key`): gera nova chave, persiste
  e desconecta host/ponte autenticados com a antiga.
- Aviso de *ponte local indisponível* no painel do `/host`.
- `PlayLivePonte.exe` regenerado com a correção de PNA (commit `3d45b6f`).
- Controles de toque do `/play` (em `public/assets/play.js` + `style.css`): alavancas
  flutuantes (recentram no toque), botões do D-pad e A/B/X/Y em losango, e deslize
  do dedo entre botões vizinhos — o botão sob o dedo acende e o anterior solta.

## Limitações conhecidas (importante para decisões de produto)

- **Single-room**: existe **uma** lobby/fila global (`src/live.js`) e **uma** live
  configurada. Para atender vários YouTubers, cada um com sua fila, é preciso um
  refactor **multi-tenant** (salas por YouTuber, rotas por sala, contas).
- **Single-instance**: presença/fila ficam em memória + `state.json`. Não dá para
  escalar horizontalmente sem mover o estado para Redis/etc.

## Convenções

- Código e UI em português; nomes de variáveis/rotas em inglês.
- Sem dependências npm no runtime do servidor (manter assim).
- Testes novos vão em `test/*.test.js`, rodando com `node --test`.
