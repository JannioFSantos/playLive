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

## Instalação manual se o launcher falhar

Use estes passos se o `PlayLivePonte.exe` falhar ao atualizar o MSYS2 ou instalar
algum requisito. O DXGI usa o Python e o GStreamer da mesma instalação **MSYS2
UCRT64**; não misture esses componentes com Python/GStreamer MSVC ou MINGW64.
O `start-capture.bat` prepara os caminhos necessários para executar o serviço.

### 1. Node.js

Instale [Node.js 22 ou mais recente](https://nodejs.org/) e confirme no
PowerShell:

```powershell
node --version
```

O comando deve mostrar `v22` ou superior. O `start-capture.bat` precisa do Node
no `PATH`.

### 2. MSYS2 UCRT64 e atualização

Instale o MSYS2 pelo [site oficial](https://www.msys2.org/) usando o diretório
padrão `C:\msys64`. Abra **MSYS2 UCRT64** no menu Iniciar (não use o terminal
MSYS nem MINGW64) e atualize:

```bash
pacman -Syu
```

Se a atualização pedir para fechar o terminal, feche-o, abra novamente
**MSYS2 UCRT64** e rode `pacman -Syu` outra vez. Se aparecer `failed to
synchronize package databases`, confira a conexão, proxy/firewall e os mirrors
do MSYS2; para forçar a atualização dos bancos e tentar novamente, rode:

```bash
pacman -Syyu
```

Só avance quando o `pacman` terminar sem erro.
Para outros problemas de atualização, consulte o
[guia oficial do MSYS2](https://www.msys2.org/docs/updating/).

### 3. Python UCRT64 e PyGObject

No terminal **MSYS2 UCRT64**, instale o Python, o `pip` e o binding `gi`:

```bash
pacman -S --needed \
  mingw-w64-ucrt-x86_64-python \
  mingw-w64-ucrt-x86_64-python-pip \
  mingw-w64-ucrt-x86_64-python-gobject
```

### 4. GStreamer e plugins

Ainda no terminal **MSYS2 UCRT64**, instale o runtime e os conjuntos de plugins
base, good e bad usados pelo serviço:

```bash
pacman -S --needed \
  mingw-w64-ucrt-x86_64-gstreamer \
  mingw-w64-ucrt-x86_64-gst-plugins-base \
  mingw-w64-ucrt-x86_64-gst-plugins-good \
  mingw-w64-ucrt-x86_64-gst-plugins-bad
```

O modo DXGI precisa dos elementos `d3d11screencapturesrc`, `d3d11download`,
`videoconvert`, `videoscale`, `videorate`, `h264parse`, `rtph264pay` e
`webrtcbin`. Para vídeo, também precisa de pelo menos um encoder H.264 por
hardware: `nvh264enc`, `amfh264enc` ou `qsvh264enc`. O encoder disponível depende
da GPU e de seus drivers; mantenha o driver do fabricante atualizado.

Verifique no terminal **MSYS2 UCRT64**:

```bash
gst-inspect-1.0 d3d11screencapturesrc
gst-inspect-1.0 d3d11download
gst-inspect-1.0 videoconvert
gst-inspect-1.0 videoscale
gst-inspect-1.0 videorate
gst-inspect-1.0 h264parse
gst-inspect-1.0 rtph264pay
gst-inspect-1.0 webrtcbin
gst-inspect-1.0 nvh264enc
gst-inspect-1.0 amfh264enc
gst-inspect-1.0 qsvh264enc
```

É normal que alguns encoders não existam; pelo menos um dos três precisa
funcionar. Se nenhum aparecer, confira o driver e a compatibilidade da GPU.

### 5. Áudio (opcional)

Para transmitir o áudio de saída do PC, o GStreamer também precisa de
`wasapisrc`, `opusenc`, `rtpopuspay`, `audioconvert` e `audioresample`. Verifique:

```bash
gst-inspect-1.0 wasapisrc
gst-inspect-1.0 opusenc
gst-inspect-1.0 rtpopuspay
```

Sem esses elementos, o vídeo ainda pode funcionar sem áudio. Para testar apenas
o vídeo, defina `CAPTURE_AUDIO=0` no `.env`.

### 6. WebSocket do serviço

No PowerShell, a partir da raiz do projeto, instale `websockets` usando o Python
UCRT64 (se o MSYS2 estiver em outro local, ajuste o caminho):

```powershell
& 'C:\msys64\ucrt64\bin\python.exe' -m pip install -r .\tools\capture-bridge\requirements.txt
```

Por fim, confirme que Node 22+, o Python UCRT64 e o serviço estão acessíveis e
inicie `start-capture.bat` a partir da raiz do projeto. Consulte o log em
`%LOCALAPPDATA%\PlayLiveBridge\capture.log` quando usar o launcher.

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
