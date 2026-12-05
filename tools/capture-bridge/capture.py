import asyncio
import hmac
import json
import logging
import os
import threading
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC
import websockets
from websockets.exceptions import ConnectionClosed


LOG = logging.getLogger("playlive.capture")
HOST = "127.0.0.1"
DEFAULT_PORT = 8766
MAX_PLAYERS = 2
ENCODERS = ("nvh264enc", "amfh264enc", "qsvh264enc")
ZERO_COPY_ENCODERS = ("nvh264enc", "amfh264enc", "qsvh264enc")
REQUIRED_ELEMENTS = (
    "d3d11screencapturesrc",
    "d3d11download",
    "videoconvert",
    "videoscale",
    "videorate",
    "h264parse",
    "rtph264pay",
    "webrtcbin",
)
ZERO_COPY_REQUIRED_ELEMENTS = (
    "d3d11screencapturesrc",
    "d3d11convert",
    "h264parse",
    "rtph264pay",
    "webrtcbin",
)

Gst.init(None)


class ZeroCopyUnavailableError(RuntimeError):
    pass


def element_available(name: str) -> bool:
    return Gst.ElementFactory.find(name) is not None


def zero_copy_encoder() -> str | None:
    required_caps = Gst.Caps.from_string(
        "video/x-raw(memory:D3D11Memory),format=NV12"
    )
    for name in ZERO_COPY_ENCODERS:
        factory = Gst.ElementFactory.find(name)
        if factory is None:
            continue
        for pad_template in factory.get_static_pad_templates():
            if (
                pad_template.direction == Gst.PadDirection.SINK
                and pad_template.get_caps().can_intersect(required_caps)
            ):
                return name
    return None


def create_element(pipeline: Gst.Pipeline, factory: str, name: str) -> Gst.Element:
    element = Gst.ElementFactory.make(factory, name)
    if element is None:
        raise RuntimeError(f"Elemento GStreamer ausente: {factory}")
    pipeline.add(element)
    return element


def set_property_if_available(element: Gst.Element, name: str, value: Any) -> bool:
    if element.find_property(name) is None:
        return False
    try:
        element.set_property(name, value)
    except (TypeError, ValueError, GLib.Error) as error:
        LOG.warning("%s não aceitou %s=%s: %s", element.get_name(), name, value, error)
        return False
    return True


def set_enum_preference(element: Gst.Element, name: str, choices: tuple[str, ...]) -> None:
    prop = element.find_property(name)
    if prop is None:
        return
    enum_type = getattr(prop.value_type, "pytype", None)
    enum_values = getattr(enum_type, "__enum_values__", {})
    for choice in choices:
        for enum_value in enum_values.values():
            nick = str(getattr(enum_value, "value_nick", "")).lower()
            label = str(getattr(enum_value, "value_name", "")).lower()
            if choice in nick or choice in label:
                try:
                    element.set_property(name, enum_value)
                except (TypeError, ValueError, GLib.Error) as error:
                    LOG.warning("%s não aceitou preset %s: %s", element.get_name(), name, error)
                return


def normalize_stun_url(url: str) -> str:
    if url.startswith("stun://"):
        return url
    if url.startswith("stun:"):
        return "stun://" + url[len("stun:") :]
    return url


def turn_uri(url: str, username: str, credential: str) -> str:
    if "://" in url:
        scheme, address = url.split("://", 1)
    else:
        scheme, address = url.split(":", 1)
    parsed = urlsplit(f"{scheme}://{address}")
    host = parsed.hostname or ""
    if parsed.port:
        host += f":{parsed.port}"
    auth = ""
    if username or credential:
        auth = f"{quote(username, safe='')}:{quote(credential, safe='')}@"
    return urlunsplit((scheme, auth + host, parsed.path, parsed.query, parsed.fragment))


class CapturePeer:
    def __init__(
        self,
        service: "CaptureService",
        player_slot: int,
        config: dict[str, Any],
    ) -> None:
        self.service = service
        self.player_slot = player_slot
        self.config = config
        self.pipeline: Gst.Pipeline | None = None
        self.webrtc: Gst.Element | None = None
        self.bus: Gst.Bus | None = None
        self.connected = False
        self.stopped = False
        self.error_reported = False
        self.offer_sent = False
        self.pending_candidates: list[dict[str, Any]] = []
        self.candidate_lock = threading.Lock()
        self.audio_element_names: set[str] = set()

    def start(self) -> None:
        if self.config.get("mode") == "zero-copy":
            self._start_zero_copy()
            return

        missing = [name for name in REQUIRED_ELEMENTS if not element_available(name)]
        if missing:
            raise RuntimeError("Plugins GStreamer ausentes: " + ", ".join(missing))

        encoder_factory = next(
            (name for name in ENCODERS if element_available(name)),
            None,
        )
        if encoder_factory is None:
            raise RuntimeError(
                "Nenhum encoder H.264 por hardware encontrado "
                "(nvh264enc, amfh264enc ou qsvh264enc)."
            )

        pipeline = Gst.Pipeline.new(f"capture-player-{self.player_slot}")
        if pipeline is None:
            raise RuntimeError("Não foi possível criar o pipeline GStreamer.")
        self.pipeline = pipeline

        source = create_element(pipeline, "d3d11screencapturesrc", "dxgi-source")
        source_queue = create_element(pipeline, "queue", "capture-queue")
        download = create_element(pipeline, "d3d11download", "download")
        convert = create_element(pipeline, "videoconvert", "convert")
        scale = create_element(pipeline, "videoscale", "scale")
        rate = create_element(pipeline, "videorate", "rate")
        raw_caps = create_element(pipeline, "capsfilter", "raw-caps")
        encoder = create_element(pipeline, encoder_factory, "hardware-encoder")
        h264_caps = create_element(pipeline, "capsfilter", "h264-caps")
        parser = create_element(pipeline, "h264parse", "h264-parser")
        payloader = create_element(pipeline, "rtph264pay", "h264-payloader")
        rtp_caps = create_element(pipeline, "capsfilter", "rtp-caps")
        webrtc = create_element(pipeline, "webrtcbin", "webrtc")
        self.webrtc = webrtc

        set_property_if_available(source, "monitor-index", self.config["monitorIndex"])
        set_property_if_available(source, "show-cursor", True)
        set_property_if_available(source_queue, "max-size-buffers", 2)
        set_property_if_available(source_queue, "max-size-bytes", 0)
        set_property_if_available(source_queue, "max-size-time", 0)
        set_property_if_available(source_queue, "leaky", 2)
        set_property_if_available(rate, "drop-only", True)
        set_property_if_available(rate, "max-rate", self.config["fps"])
        raw_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "video/x-raw,"
                f"format=NV12,width={self.config['width']},"
                f"height={self.config['height']},"
                f"framerate={self.config['fps']}/1"
            ),
        )
        set_property_if_available(encoder, "bitrate", self.config["bitrate"])
        set_property_if_available(encoder, "max-bitrate", self.config["bitrate"])
        set_property_if_available(encoder, "gop-size", self.config["fps"])
        set_property_if_available(encoder, "key-int-max", self.config["fps"])
        set_property_if_available(encoder, "bframes", 0)
        set_property_if_available(encoder, "b-frames", 0)
        set_property_if_available(encoder, "rc-lookahead", 0)
        set_property_if_available(encoder, "lookahead", 0)
        set_enum_preference(
            encoder,
            "preset",
            ("ultra-low-latency", "low-latency", "lowlatency", "speed", "ultrafast"),
        )
        h264_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au"
            ),
        )
        set_property_if_available(parser, "config-interval", -1)
        set_property_if_available(payloader, "pt", 96)
        set_property_if_available(payloader, "config-interval", 1)
        rtp_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "application/x-rtp,media=video,encoding-name=H264,"
                "payload=96,clock-rate=90000"
            ),
        )
        self._configure_ice(webrtc)

        chain = (
            source,
            source_queue,
            download,
            convert,
            scale,
            rate,
            raw_caps,
            encoder,
            h264_caps,
            parser,
            payloader,
            rtp_caps,
        )
        for previous, following in zip(chain, chain[1:]):
            if not previous.link(following):
                raise RuntimeError(
                    f"Não foi possível conectar {previous.get_name()} a {following.get_name()}."
                )

        sink_pad = webrtc.request_pad_simple("sink_%u")
        source_pad = rtp_caps.get_static_pad("src")
        if sink_pad is None or source_pad is None:
            raise RuntimeError("Não foi possível conectar o RTP ao webrtcbin.")
        if source_pad.link(sink_pad) != Gst.PadLinkReturn.OK:
            raise RuntimeError("Falha ao conectar o vídeo H.264 ao webrtcbin.")

        self._add_audio_branch(pipeline, webrtc)
        webrtc.connect("on-ice-candidate", self._on_ice_candidate)
        webrtc.connect("notify::connection-state", self._on_connection_state)
        self.bus = pipeline.get_bus()
        self.bus.add_signal_watch()
        self.bus.connect("message", self._on_bus_message)

        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("O pipeline DXGI não iniciou. Verifique o monitor e os plugins.")
        self._create_offer()
        LOG.info("Player %s: captura DXGI iniciada com %s.", self.player_slot, encoder_factory)

    def _start_zero_copy(self) -> None:
        missing = [
            name for name in ZERO_COPY_REQUIRED_ELEMENTS if not element_available(name)
        ]
        if missing:
            raise ZeroCopyUnavailableError(
                "Plugins necessários ao modo GPU Zero-Copy ausentes: "
                + ", ".join(missing)
            )

        encoder_factory = zero_copy_encoder()
        if encoder_factory is None:
            raise ZeroCopyUnavailableError(
                "Nenhum encoder H.264 disponível aceita NV12 em D3D11Memory. "
                "Use Baixa Latência (DXGI) para continuar com a captura padrão."
            )

        pipeline = Gst.Pipeline.new(f"capture-zero-copy-player-{self.player_slot}")
        if pipeline is None:
            raise RuntimeError("Não foi possível criar o pipeline GPU Zero-Copy.")
        self.pipeline = pipeline

        source = create_element(pipeline, "d3d11screencapturesrc", "dxgi-source")
        source_caps = create_element(pipeline, "capsfilter", "d3d11-source-caps")
        source_queue = create_element(pipeline, "queue", "capture-queue")
        convert = create_element(pipeline, "d3d11convert", "d3d11-convert")
        raw_caps = create_element(pipeline, "capsfilter", "d3d11-raw-caps")
        encoder = create_element(pipeline, encoder_factory, "hardware-encoder")
        h264_caps = create_element(pipeline, "capsfilter", "h264-caps")
        parser = create_element(pipeline, "h264parse", "h264-parser")
        payloader = create_element(pipeline, "rtph264pay", "h264-payloader")
        rtp_caps = create_element(pipeline, "capsfilter", "rtp-caps")
        webrtc = create_element(pipeline, "webrtcbin", "webrtc")
        self.webrtc = webrtc

        set_property_if_available(source, "monitor-index", self.config["monitorIndex"])
        set_property_if_available(source, "show-cursor", False)
        set_property_if_available(source_queue, "max-size-buffers", 2)
        set_property_if_available(source_queue, "max-size-bytes", 0)
        set_property_if_available(source_queue, "max-size-time", 0)
        set_property_if_available(source_queue, "leaky", 2)
        source_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "video/x-raw(memory:D3D11Memory),format=BGRA,"
                f"framerate={self.config['fps']}/1"
            ),
        )
        raw_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "video/x-raw(memory:D3D11Memory),format=NV12,"
                f"width={self.config['width']},height={self.config['height']},"
                f"framerate={self.config['fps']}/1"
            ),
        )
        set_property_if_available(encoder, "bitrate", self.config["bitrate"])
        set_property_if_available(encoder, "max-bitrate", self.config["bitrate"])
        set_property_if_available(encoder, "gop-size", self.config["fps"])
        set_property_if_available(encoder, "key-int-max", self.config["fps"])
        set_property_if_available(encoder, "bframes", 0)
        set_property_if_available(encoder, "b-frames", 0)
        set_property_if_available(encoder, "rc-lookahead", 0)
        set_property_if_available(encoder, "lookahead", 0)
        set_property_if_available(encoder, "zerolatency", True)
        set_enum_preference(
            encoder,
            "preset",
            ("ultra-low-latency", "low-latency", "lowlatency", "speed", "ultrafast"),
        )
        h264_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au"
            ),
        )
        set_property_if_available(parser, "config-interval", -1)
        set_property_if_available(payloader, "pt", 96)
        set_property_if_available(payloader, "config-interval", 1)
        rtp_caps.set_property(
            "caps",
            Gst.Caps.from_string(
                "application/x-rtp,media=video,encoding-name=H264,"
                "payload=96,clock-rate=90000"
            ),
        )
        self._configure_ice(webrtc)

        chain = (
            source,
            source_caps,
            source_queue,
            convert,
            raw_caps,
            encoder,
            h264_caps,
            parser,
            payloader,
            rtp_caps,
        )
        for previous, following in zip(chain, chain[1:]):
            if not previous.link(following):
                raise RuntimeError(
                    f"Não foi possível conectar {previous.get_name()} a {following.get_name()}."
                )

        sink_pad = webrtc.request_pad_simple("sink_%u")
        source_pad = rtp_caps.get_static_pad("src")
        if sink_pad is None or source_pad is None:
            raise RuntimeError("Não foi possível conectar o RTP ao webrtcbin.")
        if source_pad.link(sink_pad) != Gst.PadLinkReturn.OK:
            raise RuntimeError("Falha ao conectar o vídeo H.264 ao webrtcbin.")

        self._add_audio_branch(pipeline, webrtc)
        webrtc.connect("on-ice-candidate", self._on_ice_candidate)
        webrtc.connect("notify::connection-state", self._on_connection_state)
        self.bus = pipeline.get_bus()
        self.bus.add_signal_watch()
        self.bus.connect("message", self._on_bus_message)

        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("O pipeline GPU Zero-Copy não iniciou.")
        self._create_offer()
        LOG.info(
            "Player %s: captura GPU Zero-Copy iniciada com %s.",
            self.player_slot,
            encoder_factory,
        )

    def _add_audio_branch(self, pipeline: Gst.Pipeline, webrtc: Gst.Element) -> None:
        if os.environ.get("CAPTURE_AUDIO", "1").strip() == "0":
            LOG.info("Player %s: áudio loopback desativado por CAPTURE_AUDIO=0.", self.player_slot)
            return

        audio_elements = (
            "wasapisrc",
            "audioconvert",
            "audioresample",
            "opusenc",
            "rtpopuspay",
        )
        if not all(element_available(name) for name in audio_elements):
            self._warn_audio("WASAPI/Opus indisponível; a sessão será enviada sem áudio.")
            return

        added: list[Gst.Element] = []
        sink_pad: Gst.Pad | None = None
        try:
            source = create_element(pipeline, "wasapisrc", "loopback-audio")
            added.append(source)
            if source.find_property("loopback") is None:
                raise RuntimeError("wasapisrc sem suporte a loopback.")
            set_property_if_available(source, "loopback", True)
            set_property_if_available(source, "low-latency", True)
            queue = create_element(pipeline, "queue", "audio-queue")
            added.append(queue)
            set_property_if_available(queue, "max-size-buffers", 8)
            set_property_if_available(queue, "max-size-bytes", 0)
            set_property_if_available(queue, "max-size-time", 0)
            convert = create_element(pipeline, "audioconvert", "audio-convert")
            added.append(convert)
            resample = create_element(pipeline, "audioresample", "audio-resample")
            added.append(resample)
            raw_caps = create_element(pipeline, "capsfilter", "audio-raw-caps")
            added.append(raw_caps)
            raw_caps.set_property(
                "caps",
                Gst.Caps.from_string(
                    "audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=2"
                ),
            )
            encoder = create_element(pipeline, "opusenc", "opus-encoder")
            added.append(encoder)
            set_property_if_available(encoder, "bitrate", 96000)
            set_property_if_available(encoder, "frame-size", 10)
            payloader = create_element(pipeline, "rtpopuspay", "opus-payloader")
            added.append(payloader)
            set_property_if_available(payloader, "pt", 97)
            capsfilter = create_element(pipeline, "capsfilter", "opus-rtp-caps")
            added.append(capsfilter)
            capsfilter.set_property(
                "caps",
                Gst.Caps.from_string(
                    "application/x-rtp,media=audio,encoding-name=OPUS,"
                    "payload=97,clock-rate=48000,encoding-params=2"
                ),
            )

            chain = (source, queue, convert, resample, raw_caps, encoder, payloader, capsfilter)
            for previous, following in zip(chain, chain[1:]):
                if not previous.link(following):
                    raise RuntimeError(
                        f"Não foi possível conectar {previous.get_name()} a {following.get_name()}."
                    )
            sink_pad = webrtc.request_pad_simple("sink_%u")
            source_pad = capsfilter.get_static_pad("src")
            if sink_pad is None or source_pad is None:
                raise RuntimeError("Não foi possível conectar o áudio loopback ao webrtcbin.")
            if source_pad.link(sink_pad) != Gst.PadLinkReturn.OK:
                raise RuntimeError("Falha ao conectar o áudio Opus ao webrtcbin.")
            self.audio_element_names = {element.get_name() for element in chain}
            LOG.info("Player %s: áudio WASAPI loopback habilitado.", self.player_slot)
        except (GLib.Error, RuntimeError, TypeError, ValueError) as error:
            if sink_pad is not None:
                webrtc.release_request_pad(sink_pad)
            for previous, following in zip(added, added[1:]):
                previous.unlink(following)
            for element in reversed(added):
                pipeline.remove(element)
            self._warn_audio(f"{error} A sessão será enviada sem áudio.")

    def _warn_audio(self, message: str) -> None:
        LOG.warning("Player %s: %s", self.player_slot, message)
        self.service.send_from_gst(
            {
                "type": "capture:audio-warning",
                "playerSlot": self.player_slot,
                "message": message,
            }
        )

    def _configure_ice(self, webrtc: Gst.Element) -> None:
        servers = self.config.get("iceServers", [])
        if not isinstance(servers, list):
            return
        stun_set = False
        for server in servers:
            if not isinstance(server, dict):
                continue
            urls = server.get("urls", [])
            if isinstance(urls, str):
                urls = [urls]
            if not isinstance(urls, list):
                continue
            for url in urls:
                if not isinstance(url, str):
                    continue
                if url.startswith("stun:") and not stun_set:
                    stun_set = set_property_if_available(
                        webrtc, "stun-server", normalize_stun_url(url)
                    )
                elif url.startswith(("turn:", "turns:")):
                    username = str(server.get("username", ""))
                    credential = str(server.get("credential", ""))
                    try:
                        added = webrtc.emit(
                            "add-turn-server",
                            turn_uri(url, username, credential),
                        )
                        if not added:
                            LOG.warning("webrtcbin recusou um servidor TURN configurado.")
                    except (TypeError, ValueError, GLib.Error) as error:
                        LOG.warning("Não foi possível configurar TURN no webrtcbin: %s", error)

    def _create_offer(self) -> None:
        if self.webrtc is None:
            return
        promise = Gst.Promise.new_with_change_func(self._on_offer_created, None)
        self.webrtc.emit("create-offer", None, promise)

    def _on_offer_created(self, promise: Gst.Promise, _: Any) -> None:
        if self.stopped or self.webrtc is None:
            return
        try:
            if promise.wait() != Gst.PromiseResult.REPLIED:
                raise RuntimeError("webrtcbin não concluiu a criação da oferta.")
            reply = promise.get_reply()
            offer = reply.get_value("offer") if reply is not None else None
            if offer is None:
                raise RuntimeError("webrtcbin não produziu uma oferta SDP.")
            LOG.info("Player %s: oferta SDP criada.", self.player_slot)
            LOG.info("Player %s: serializando SDP da oferta.", self.player_slot)
            sdp_text = offer.sdp.as_text()
            LOG.info(
                "Player %s: SDP da oferta serializado (%s bytes).",
                self.player_slot,
                len(sdp_text),
            )
            local_promise = Gst.Promise.new_with_change_func(
                self._on_local_description_set, sdp_text
            )
            self.webrtc.emit("set-local-description", offer, local_promise)
        except (AttributeError, GLib.Error, RuntimeError, TypeError) as error:
            self._report_error(f"Falha ao criar a oferta WebRTC: {error}")

    def _on_local_description_set(
        self,
        promise: Gst.Promise,
        sdp_text: str,
    ) -> None:
        if self.stopped:
            return
        try:
            if promise.wait() != Gst.PromiseResult.REPLIED:
                raise RuntimeError("webrtcbin não concluiu a descrição local.")
        except (AttributeError, GLib.Error, RuntimeError) as error:
            self._report_error(f"Falha ao definir a oferta local: {error}")
            return
        LOG.info("Player %s: oferta local aplicada.", self.player_slot)
        offer_message = {
            "type": "capture:offer",
            "playerSlot": self.player_slot,
            "payload": {"type": "offer", "sdp": sdp_text},
        }
        with self.candidate_lock:
            self.offer_sent = True
            messages = [offer_message, *self.pending_candidates]
            self.pending_candidates.clear()
            self.service.send_many_from_gst(messages)
        LOG.info(
            "Player %s: oferta e %s candidato(s) ICE encaminhados ao host.",
            self.player_slot,
            len(messages) - 1,
        )

    def set_remote_answer(self, payload: dict[str, Any]) -> None:
        if self.webrtc is None or payload.get("type") != "answer":
            raise ValueError("Answer WebRTC inválido.")
        sdp_text = payload.get("sdp")
        if not isinstance(sdp_text, str):
            raise ValueError("O answer não contém SDP.")
        LOG.info(
            "Player %s: answer recebido (%s bytes); analisando SDP.",
            self.player_slot,
            len(sdp_text),
        )
        result, sdp_message = GstSdp.SDPMessage.new()
        if result != GstSdp.SDPResult.OK:
            raise RuntimeError("Não foi possível alocar a mensagem SDP.")
        result = GstSdp.sdp_message_parse_buffer(sdp_text.encode("utf-8"), sdp_message)
        if result != GstSdp.SDPResult.OK:
            raise ValueError("O SDP recebido do player é inválido.")
        LOG.info("Player %s: SDP do answer analisado; aplicando à conexão.", self.player_slot)
        answer = GstWebRTC.WebRTCSessionDescription.new(
            GstWebRTC.WebRTCSDPType.ANSWER,
            sdp_message,
        )
        promise = Gst.Promise.new_with_change_func(self._on_remote_description_set, None)
        self.webrtc.emit("set-remote-description", answer, promise)

    def add_ice_candidate(self, payload: dict[str, Any]) -> None:
        if self.webrtc is None:
            return
        candidate = payload.get("candidate")
        line_index = payload.get("sdpMLineIndex", payload.get("mlineindex", 0))
        if not isinstance(candidate, str) or not isinstance(line_index, int):
            raise ValueError("Candidato ICE inválido.")
        if candidate.startswith("a="):
            candidate = candidate[2:]
        LOG.debug(
            "Player %s: candidato ICE recebido (m-line %s, %s caracteres).",
            self.player_slot,
            line_index,
            len(candidate),
        )
        self.webrtc.emit("add-ice-candidate", line_index, candidate)

    def _on_remote_description_set(self, promise: Gst.Promise, _: Any) -> None:
        if self.stopped:
            return
        try:
            if promise.wait() != Gst.PromiseResult.REPLIED:
                self._report_error("webrtcbin não concluiu a aplicação do answer.")
                return
            reply = promise.get_reply()
            error = reply.get_value("error") if reply is not None and reply.has_field("error") else None
            if error:
                self._report_error(f"Falha ao aplicar o answer WebRTC: {error}")
            else:
                LOG.info("Player %s: answer aplicado pelo webrtcbin.", self.player_slot)
        except (AttributeError, GLib.Error, TypeError) as error:
            self._report_error(f"Falha ao aplicar o answer WebRTC: {error}")

    def _on_ice_candidate(
        self,
        _: Gst.Element,
        mline_index: int,
        candidate: str,
    ) -> None:
        if self.stopped:
            return
        LOG.debug(
            "Player %s: candidato ICE local gerado (m-line %s, %s caracteres).",
            self.player_slot,
            mline_index,
            len(candidate),
        )
        message = {
            "type": "capture:candidate",
            "playerSlot": self.player_slot,
            "payload": {
                "candidate": candidate,
                "sdpMLineIndex": mline_index,
            },
        }
        with self.candidate_lock:
            if self.offer_sent:
                self.service.send_from_gst(message)
            else:
                self.pending_candidates.append(message)

    def _on_connection_state(
        self,
        webrtc: Gst.Element,
        _: Any,
    ) -> None:
        if self.stopped:
            return
        state = webrtc.get_property("connection-state")
        LOG.info("Player %s: estado WebRTC %s.", self.player_slot, state.value_nick)
        if state == GstWebRTC.WebRTCPeerConnectionState.CONNECTED and not self.connected:
            self.connected = True
            self.service.send_from_gst(
                {"type": "capture:peer-connected", "playerSlot": self.player_slot}
            )
        elif state in (
            GstWebRTC.WebRTCPeerConnectionState.FAILED,
            GstWebRTC.WebRTCPeerConnectionState.CLOSED,
        ):
            self._report_error(f"Conexão WebRTC do player {self.player_slot} falhou.")

    def _on_bus_message(self, _: Gst.Bus, message: Gst.Message) -> None:
        if message.type == Gst.MessageType.ERROR:
            error, debug = message.parse_error()
            source_name = message.src.get_name() if message.src is not None else ""
            if source_name in self.audio_element_names:
                self._warn_audio(f"Áudio loopback indisponível: {error.message}. O vídeo continua.")
                return
            detail = f"{error.message}"
            if debug:
                detail += f" ({debug})"
            self._report_error(
                f"Erro no pipeline DXGI: {detail}",
                fallback_available=True,
            )

    def _report_error(
        self,
        message: str,
        fallback_available: bool = False,
    ) -> None:
        if self.stopped or self.error_reported:
            return
        self.error_reported = True
        LOG.error("Player %s: %s", self.player_slot, message)
        self.service.send_from_gst(
            {
                "type": "capture:error",
                "playerSlot": self.player_slot,
                "message": message,
                **(
                    {"fallbackAvailable": True}
                    if fallback_available and self.config.get("mode") == "zero-copy"
                    else {}
                ),
            }
        )
        self.service.stop_peer_from_gst(self.player_slot)

    def stop(self) -> None:
        if self.stopped:
            return
        self.stopped = True
        if self.bus is not None:
            self.bus.remove_signal_watch()
            self.bus = None
        if self.pipeline is not None:
            self.pipeline.set_state(Gst.State.NULL)
            self.pipeline = None
        self.webrtc = None


class CaptureService:
    def __init__(self, host_key: str) -> None:
        if not host_key:
            raise ValueError("Defina HOST_KEY com a mesma chave usada pelo servidor Play Live.")
        self.host_key = host_key
        self.loop: asyncio.AbstractEventLoop | None = None
        self.client: Any = None
        self.active = False
        self.config: dict[str, Any] = {}
        self.peers: dict[int, CapturePeer] = {}
        self.glib_loop = GLib.MainLoop()

    async def handle_connection(self, websocket: Any) -> None:
        request = getattr(websocket, "request", None)
        path = getattr(request, "path", getattr(websocket, "path", "/"))
        if path.split("?", 1)[0] != "/capture":
            await websocket.close(code=1008, reason="endpoint inválido")
            return
        if self.client is not None:
            await self.client.close(code=4001, reason="outra aba do host")
            self.stop_all()
        self.client = websocket
        authenticated = False
        LOG.info("Painel /host conectado ao serviço de captura.")
        try:
            async for raw_message in websocket:
                try:
                    message = json.loads(raw_message)
                except (json.JSONDecodeError, TypeError):
                    await self.send({"type": "capture:error", "message": "Mensagem JSON inválida."})
                    continue
                if not isinstance(message, dict):
                    await self.send({"type": "capture:error", "message": "Formato de mensagem inválido."})
                    continue
                if not authenticated:
                    authenticated = await self.authenticate(websocket, message)
                    if not authenticated:
                        break
                    continue
                await self.handle_message(message)
        except ConnectionClosed:
            LOG.info("Conexão WebSocket do /host encerrada.")
        finally:
            if self.client is websocket:
                self.stop_all()
                self.client = None
                LOG.info("Pipelines de captura encerrados após desconexão do /host.")

    async def authenticate(self, websocket: Any, message: dict[str, Any]) -> bool:
        supplied = message.get("key")
        if message.get("type") != "capture:hello" or not isinstance(supplied, str):
            await self.send({"type": "capture:error", "message": "Handshake inválido."})
            await websocket.close(code=4003, reason="handshake inválido")
            return False
        if not hmac.compare_digest(supplied, self.host_key):
            await self.send({"type": "capture:error", "message": "HOST_KEY inválida."})
            await websocket.close(code=4003, reason="chave inválida")
            return False
        await self.send(
            {
                "type": "capture:ready",
                "encoders": [name for name in ENCODERS if element_available(name)],
            }
        )
        LOG.info("Autenticação do /host concluída.")
        return True

    async def handle_message(self, message: dict[str, Any]) -> None:
        message_type = message.get("type")
        if message_type == "capture:start":
            config = message.get("config")
            if not isinstance(config, dict):
                await self.send({"type": "capture:error", "message": "Configuração de captura inválida."})
                return
            try:
                validated = self.validate_config(config)
                self.stop_all()
                self.config = validated
                self.active = True
            except (RuntimeError, TypeError, ValueError) as error:
                await self.send(
                    {
                        "type": "capture:error",
                        "message": str(error),
                        **(
                            {"fallbackAvailable": True}
                            if isinstance(error, ZeroCopyUnavailableError)
                            else {}
                        ),
                    }
                )
                return
            await self.send(
                {
                    "type": "capture:started",
                    "captureMode": self.config["mode"],
                }
            )
            LOG.info(
                "Captura armada: %sx%s @ %s fps, monitor %s.",
                self.config["width"],
                self.config["height"],
                self.config["fps"],
                self.config["monitorIndex"],
            )
            return

        if message_type == "capture:publish":
            if not self.active:
                await self.send({"type": "capture:error", "message": "Inicie a captura antes de publicar."})
                return
            player_slot = None
            try:
                player_slot = self.validate_slot(message.get("playerSlot", 1))
                self.stop_peer(player_slot)
                peer = CapturePeer(self, player_slot, self.config)
                self.peers[player_slot] = peer
                peer.start()
            except (AttributeError, RuntimeError, TypeError, ValueError, GLib.Error) as error:
                if player_slot is not None:
                    self.stop_peer(player_slot)
                await self.send(
                    {
                        "type": "capture:error",
                        **(
                            {"playerSlot": player_slot}
                            if player_slot is not None
                            else {}
                        ),
                        "message": str(error),
                        **(
                            {"fallbackAvailable": True}
                            if self.config.get("mode") == "zero-copy"
                            else {}
                        ),
                    }
                )
            return

        if message_type == "capture:answer":
            await self._for_peer(message, "answer")
            return

        if message_type == "capture:candidate":
            await self._for_peer(message, "candidate")
            return

        if message_type == "capture:stop":
            if "playerSlot" in message:
                try:
                    slot = self.validate_slot(message["playerSlot"])
                except (TypeError, ValueError) as error:
                    await self.send({"type": "capture:error", "message": str(error)})
                    return
                self.stop_peer(slot)
                await self.send({"type": "capture:stopped", "playerSlot": slot})
            else:
                self.stop_all()
                await self.send({"type": "capture:stopped"})
            return

        await self.send(
            {"type": "capture:error", "message": f"Comando desconhecido: {message_type}"}
        )

    async def _for_peer(self, message: dict[str, Any], action: str) -> None:
        try:
            slot = self.validate_slot(message.get("playerSlot", 1))
            peer = self.peers.get(slot)
            if peer is None:
                return
            payload = message.get("payload")
            if not isinstance(payload, dict):
                raise ValueError(f"Payload {action} inválido.")
            if action == "answer":
                peer.set_remote_answer(payload)
            else:
                peer.add_ice_candidate(payload)
        except (AttributeError, TypeError, ValueError, RuntimeError, GLib.Error) as error:
            await self.send(
                {
                    "type": "capture:error",
                    "playerSlot": message.get("playerSlot", 1),
                    "message": str(error),
                }
            )

    def validate_config(self, config: dict[str, Any]) -> dict[str, Any]:
        mode = config.get("mode", "legacy")
        if mode not in ("legacy", "zero-copy"):
            raise ValueError("Modo de captura inválido.")

        values = {
            "width": config.get("width"),
            "height": config.get("height"),
            "fps": config.get("fps"),
            "bitrate": config.get("bitrate"),
            "monitorIndex": config.get("monitorIndex"),
        }
        limits = {
            "width": (320, 3840),
            "height": (240, 2160),
            "fps": (1, 120),
            "bitrate": (500, 50000),
            "monitorIndex": (-1, 32),
        }
        for name, value in values.items():
            low, high = limits[name]
            if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
                raise ValueError(f"Valor {name} inválido ({low}–{high}).")
        if mode == "zero-copy":
            missing = [
                name
                for name in ZERO_COPY_REQUIRED_ELEMENTS
                if not element_available(name)
            ]
            if missing:
                raise ZeroCopyUnavailableError(
                    "Plugins necessários ao modo GPU Zero-Copy ausentes: "
                    + ", ".join(missing)
                )
            if zero_copy_encoder() is None:
                raise ZeroCopyUnavailableError(
                    "Nenhum encoder H.264 disponível aceita NV12 em D3D11Memory. "
                    "Use Baixa Latência (DXGI) para continuar com a captura padrão."
                )
        else:
            missing = [name for name in REQUIRED_ELEMENTS if not element_available(name)]
            if missing:
                raise RuntimeError("Plugins GStreamer ausentes: " + ", ".join(missing))
            if not any(element_available(name) for name in ENCODERS):
                raise RuntimeError(
                    "Nenhum encoder H.264 por hardware encontrado "
                    "(nvh264enc, amfh264enc ou qsvh264enc)."
                )
        return {**values, "mode": mode, "iceServers": config.get("iceServers", [])}

    @staticmethod
    def validate_slot(value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_PLAYERS:
            raise ValueError(f"playerSlot deve estar entre 1 e {MAX_PLAYERS}.")
        return value

    def stop_peer(self, slot: int) -> None:
        peer = self.peers.pop(slot, None)
        if peer is not None:
            peer.stop()
            self.send_from_gst({"type": "capture:peer-closed", "playerSlot": slot})

    def stop_peer_from_gst(self, slot: int) -> None:
        loop = self.loop
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(self.stop_peer, slot)

    def stop_all(self) -> None:
        self.active = False
        for slot in list(self.peers):
            self.stop_peer(slot)
        self.config = {}

    async def send(self, payload: dict[str, Any]) -> None:
        client = self.client
        if client is None:
            return
        try:
            await client.send(json.dumps(payload))
        except ConnectionClosed:
            LOG.info("Não foi possível enviar evento: /host desconectado.")

    def send_from_gst(self, payload: dict[str, Any]) -> None:
        loop = self.loop
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(self._schedule_send, payload)

    def send_many_from_gst(self, payloads: list[dict[str, Any]]) -> None:
        loop = self.loop
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(self._schedule_send_many, payloads)

    def _schedule_send(self, payload: dict[str, Any]) -> None:
        task = asyncio.create_task(self.send(payload))
        task.add_done_callback(self._log_send_error)

    def _schedule_send_many(self, payloads: list[dict[str, Any]]) -> None:
        task = asyncio.create_task(self._send_many(payloads))
        task.add_done_callback(self._log_send_error)

    async def _send_many(self, payloads: list[dict[str, Any]]) -> None:
        for payload in payloads:
            await self.send(payload)

    @staticmethod
    def _log_send_error(task: asyncio.Task[None]) -> None:
        error = task.exception()
        if error is not None:
            LOG.error("Falha ao enviar evento da captura: %s", error)


async def run_service() -> None:
    try:
        port = int(os.environ.get("CAPTURE_PORT", str(DEFAULT_PORT)))
    except ValueError as error:
        raise ValueError("CAPTURE_PORT deve ser uma porta numérica.") from error
    if not 1 <= port <= 65535:
        raise ValueError("CAPTURE_PORT deve estar entre 1 e 65535.")
    origins = [
        origin.strip()
        for origin in os.environ.get(
            "CAPTURE_ALLOWED_ORIGINS",
            "http://localhost:8080,http://127.0.0.1:8080",
        ).split(",")
        if origin.strip()
    ]
    if not origins:
        raise ValueError("Defina CAPTURE_ALLOWED_ORIGINS com pelo menos uma origem.")
    service = CaptureService(os.environ.get("HOST_KEY", "").strip())
    service.loop = asyncio.get_running_loop()
    glib_thread = threading.Thread(
        target=service.glib_loop.run,
        name="gstreamer-main-loop",
        daemon=True,
    )
    glib_thread.start()
    LOG.info("Ponte DXGI escutando em ws://%s:%s/capture.", HOST, port)
    LOG.info("Origens permitidas: %s", ", ".join(origins))
    try:
        async with websockets.serve(
            service.handle_connection,
            HOST,
            port,
            origins=origins,
            max_size=256 * 1024,
            ping_interval=20,
        ):
            await asyncio.Future()
    finally:
        service.stop_all()
        service.glib_loop.quit()
        glib_thread.join(timeout=3)


if __name__ == "__main__":
    logging.basicConfig(
        level=os.environ.get("CAPTURE_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        asyncio.run(run_service())
    except KeyboardInterrupt:
        LOG.info("Serviço de captura finalizado.")
