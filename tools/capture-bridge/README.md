# Ponte de captura DXGI

Este serviço opcional captura um monitor do PC do jogo com DXGI/D3D11 e envia
vídeo H.264 por WebRTC diretamente ao player. O `/host` continua controlando a
captura e encaminhando a sinalização, mas não captura nem retransmite o vídeo.
Os modos **Placa de captura** e **Janela do PC** continuam disponíveis e não
dependem deste serviço.

O serviço abre um pipeline por player conectado (até dois) e negocia um
DataChannel `input` na mesma conexão WebRTC. Com a ponte de controle local
conectada, os comandos chegam por P2P ao serviço, que os encaminha ao `/host` e
à ponte; se o DataChannel ou a ponte local cair, `/play` usa automaticamente o
WebSocket do servidor como reserva. O áudio do PC é tentado via WASAPI loopback
quando `wasapisrc` e Opus estão instalados; a voz dos jogadores não é suportada
neste modo.

## Requisitos

- Windows 10/11, GPU com encoder H.264 por hardware e Python 3.10+.
- GStreamer x64 com bindings PyGObject (`gi`) correspondentes à instalação e
  arquitetura do Python. O lançador usa MSYS2 UCRT64 por padrão.
- Plugins GStreamer `d3d11`, `webrtc`, `sdp`, `videoconvertscale`, `rtp`,
  `nvcodec`, `amf` ou `qsv`. O áudio requer também `wasapi` e `opus`.
- O driver da GPU e os componentes do fabricante necessários ao encoder.

O serviço procura, nesta ordem, `nvh264enc`, `amfh264enc` e `qsvh264enc`. Ele
usa apenas elementos/propriedades que encontra; se não houver encoder por
hardware compatível, informa o erro e não inicia uma sessão de vídeo.

## Instalação do GStreamer

O `start-capture.bat` usa o Python/GStreamer MSYS2 UCRT64 em `C:\msys64`.
Mantenha os plugins, o typelib GI e o Python na mesma instalação. Se usar a
distribuição **MSVC x86_64** do GStreamer, execute o serviço manualmente com o
Python e os caminhos DLL dessa distribuição; não misture runtimes.

Verifique os plugins no PowerShell:

```powershell
gst-inspect-1.0 d3d11screencapturesrc
gst-inspect-1.0 nvh264enc
gst-inspect-1.0 amfh264enc
gst-inspect-1.0 qsvh264enc
gst-inspect-1.0 webrtcbin
gst-inspect-1.0 wasapisrc
```

`d3d11screencapturesrc` é o nome do elemento de captura DXGI. A ausência de
alguns encoders é normal; basta que um encoder por hardware esteja disponível.
`wasapisrc`/`opusenc` são opcionais.

Instale a dependência WebSocket no mesmo Python que executará o serviço:

```powershell
python -m pip install -r tools\capture-bridge\requirements.txt
```

## Usando o PlayLivePonte.exe

O lançador portátil inclui os scripts do serviço DXGI. Na janela **Configurações**,
confirme a origem permitida (ela é sugerida pela URL WebSocket configurada) e
clique em **Iniciar DXGI**. O launcher verifica Node, MSYS2 UCRT64, PyGObject,
GStreamer/WebRTC, plugins DXGI e encoder H.264. Se faltar algo, oferece instalar
MSYS2 via winget, os pacotes necessários via pacman e `websockets` via pip; cada
instalação exige confirmação. A captura não inicia automaticamente. O log fica em
`%LOCALAPPDATA%\PlayLiveBridge\capture.log`.

## Configuração e execução manual

1. No PC do jogo, configure o `.env` da raiz do projeto com a `HOST_KEY` usada
   pelo `/host` e a origem exata do site. A origem não inclui caminho nem barra
   final:

   ```env
   HOST_KEY=CHAVE_DO_HOST
   CAPTURE_ALLOWED_ORIGINS=https://live.seudominio.com
   CAPTURE_PORT=8766
   ```

   Se o servidor Play Live estiver neste mesmo PC, o lançador também lê
   `data/host-key.txt` quando `HOST_KEY` não está definida no `.env`. Para teste
   local, a origem padrão já permite `http://localhost:8080` e
   `http://127.0.0.1:8080`. Não exponha a porta: o serviço escuta somente em
   `127.0.0.1`.

2. Inicie `start-capture.bat` na raiz do projeto (duplo clique ou pelo
   PowerShell). Ele carrega as configurações do `.env`, prepara o ambiente
   MSYS2 UCRT64 em `C:\msys64` e inicia `capture.py` com faulthandler ativado.
   Se o MSYS2 estiver instalado em outro diretório, defina `MSYS2_ROOT` no
   `.env`. Mantenha a janela aberta enquanto usar DXGI.

   O terminal informa a porta, as origens permitidas e os erros de plugin.
   `CAPTURE_PORT` pode ser alterada. Se usar outra porta, abra
   `/host?capturePort=PORTA`. A execução manual continua disponível com o Python
   UCRT64, após definir as mesmas variáveis de ambiente.

3. Abra `/host`, conecte com a mesma chave e selecione **Baixa Latência (DXGI)**.
   Escolha monitor, resolução, FPS e bitrate; clique em **Iniciar captura DXGI**.
   Quando um player entrar, a ponte cria a oferta WebRTC e envia o vídeo direto
   para ele. A prévia do `/host` fica vazia de propósito neste modo.

Em HTTPS, o Chrome/Edge podem pedir permissão de acesso à rede local para a
conexão `ws://127.0.0.1:8766`. Permita o acesso para o site. O WebRTC usa os
servidores STUN/TURN que o servidor Play Live entrega ao host.

## Latência, áudio e compatibilidade

O modo usa captura DXGI e encoder H.264 por hardware com configurações de baixa
latência, mas **não garante** um atraso fixo. A cadeia atual baixa o quadro
D3D11 para memória do sistema antes de codificá-lo, pois os encoders H.264
detectados não aceitam diretamente `D3D11Memory`; portanto, esta implementação
não é zero-copy. GPU, resolução, jogo, rede, TURN e navegador afetam o resultado.

O áudio do dispositivo padrão é capturado por WASAPI loopback quando os plugins
necessários existem. Sem eles, o serviço continua com vídeo e avisa no log. Voz
dos jogadores não é encaminhada no modo DXGI.

Para testar somente o vídeo, defina `CAPTURE_AUDIO=0` no `.env` e reinicie
`start-capture.bat`. Remova essa opção para voltar a tentar o áudio loopback.
Os comandos usam DataChannel P2P quando a ponte de controle está online e
voltam ao WebSocket do servidor se a rota P2P não estiver disponível.

## Diagnóstico

| Sintoma | Verificação |
|---|---|
| `/host` informa que a ponte não respondeu | Serviço em execução, porta `CAPTURE_PORT`, parâmetro `capturePort`, permissão de rede local do navegador e firewall local. |
| Erro de origem não permitida | Defina `CAPTURE_ALLOWED_ORIGINS` com a origem exata usada no navegador, incluindo `https://` quando aplicável. |
| `HOST_KEY inválida` | Use a mesma chave do servidor Play Live e do `/host`. |
| Tela preta ou monitor errado | Use `-1` para o principal ou selecione o índice correto; teste o jogo em **Janela sem bordas / Borderless Windowed** e mantenha o monitor ativo. |
| Encoder ausente | Rode `gst-inspect-1.0 nvh264enc`, `amfh264enc` e `qsvh264enc`; instale os plugins e drivers correspondentes à GPU. |
| Sem áudio | Verifique `gst-inspect-1.0 wasapisrc` e `gst-inspect-1.0 opusenc`; o vídeo permanece funcional sem esses plugins. |
| ICE/WebRTC não conecta | Confirme STUN/TURN, firewall e conectividade de saída. O host local não substitui a configuração TURN do servidor. |

Se a ponte DXGI não estiver disponível ou não funcionar com determinado jogo,
use **Placa de captura**, **Janela do PC** ou a **câmera virtual do OBS** como
alternativas existentes.
