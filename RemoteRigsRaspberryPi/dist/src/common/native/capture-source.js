import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { EventEmitter } from 'events';
import dgram from 'dgram';
import { performance } from 'perf_hooks';
const START_CODE = Buffer.from([0, 0, 0, 1]);
const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;
// wall clock in ms, shared by audio and video so the timestamps of both tracks run on the same clock
function NowMs() {
    return performance.timeOrigin + performance.now();
}
/**
 * Captures the webcam (and optionally the microphone) with ffmpeg and emits encoded frames:
 * - 'video' (VideoFrame): H264, raw Annex-B from ffmpeg stdout, split into access units here
 * - 'audio' (AudioFrame): Opus, RTP from ffmpeg to a local UDP socket, unpacked here
 *
 * One capture per camera, shared by all viewers. The processes only run while there are subscribers.
 */
export default class CaptureSource extends EventEmitter {
    // the captures that run now: a camera can only be opened once, so a snapshot of a camera in use comes from here
    static { this.active = new Set(); }
    constructor(settings, log) {
        super();
        this.settings = settings;
        this.log = log;
        this.videoProcess = null;
        this.audioProcess = null;
        this.audioSocket = null;
        this.running = false;
        this.subscribers = 0;
        this.stopTimer = null;
        this.restartTimers = new Set();
        // mjpeg is the format most USB webcams need for 720p/1080p at 30 fps; not every camera supports it
        this.useDefaultInputFormat = false;
        // H264 parsing
        this.videoBuffer = Buffer.alloc(0);
        this.currentAccessUnit = [];
        this.currentAccessUnitTime = 0;
        this.sps = null;
        this.pps = null;
        this.framesEmitted = 0;
        // audio timestamps: ffmpeg RTP timestamp + offset = wall clock in 48 kHz
        this.audioTimestampOffset = null;
        this.resolvedAudioDevice = null;
        this.resolvedVideoDevice = null;
        // restart delay grows while a process keeps failing (camera unplugged), back to the minimum after a success
        this.videoFailures = 0;
        this.audioFailures = 0;
        // keep the camera open a bit after the last viewer left, a reconnect (page reload) is then instant
        this.STOP_DELAY_MS = 15000;
        this.RESTART_DELAY_MS = 2000;
        this.MAX_RESTART_DELAY_MS = 30000;
        // ffmpeg can keep running without producing frames (a camera that sends garbage, or hangs)
        this.FIRST_FRAME_TIMEOUT_MS = 8000;
        this.STALL_TIMEOUT_MS = 5000;
        // ffmpeg can repeat the same warning for every frame: only the first ones go to the log
        this.MAX_STDERR_LOGS = 10;
        this.lastVideoFrameAt = 0;
        this.setMaxListeners(100);
    }
    get HasAudio() {
        return this.settings.audioPath != "";
    }
    /**
     * The next keyframe (H264, with SPS/PPS) of the capture that has this camera open.
     * null when no capture is delivering frames of this camera.
     */
    static NextKeyframe(device, timeoutMs) {
        const capture = [...CaptureSource.active].find(c => c.IsDelivering(device));
        if (capture == null) {
            return Promise.resolve(null);
        }
        return new Promise((resolve) => {
            const finish = (data) => {
                clearTimeout(timer);
                capture.off("video", onVideo);
                resolve(data);
            };
            const onVideo = (frame) => {
                if (frame.keyframe) {
                    finish(frame.data);
                }
            };
            const timer = setTimeout(() => finish(null), timeoutMs);
            capture.on("video", onVideo);
        });
    }
    IsDelivering(device) {
        if (this.videoProcess == null || this.framesEmitted == 0 || this.resolvedVideoDevice == null) {
            return false;
        }
        try {
            // the stream can use the /dev/v4l/by-id link of the camera
            return fs.realpathSync(this.resolvedVideoDevice) == fs.realpathSync(device);
        }
        catch {
            return false;
        }
    }
    Subscribe() {
        this.subscribers++;
        if (this.stopTimer != null) {
            clearTimeout(this.stopTimer);
            this.stopTimer = null;
        }
        if (!this.running) {
            this.StartCapture();
        }
    }
    Unsubscribe() {
        this.subscribers = Math.max(0, this.subscribers - 1);
        if (this.subscribers == 0 && this.running && this.stopTimer == null) {
            this.stopTimer = setTimeout(() => {
                this.stopTimer = null;
                if (this.subscribers == 0) {
                    this.log("no viewers left, stopping capture");
                    this.StopCapture();
                }
            }, this.STOP_DELAY_MS);
        }
    }
    Dispose() {
        if (this.stopTimer != null) {
            clearTimeout(this.stopTimer);
            this.stopTimer = null;
        }
        this.subscribers = 0;
        this.StopCapture();
        this.removeAllListeners();
    }
    StartCapture() {
        this.running = true;
        CaptureSource.active.add(this);
        this.StartVideo();
        if (this.HasAudio) {
            this.StartAudio().catch(err => this.log("audio start failed: " + err));
        }
    }
    StopCapture() {
        this.running = false;
        CaptureSource.active.delete(this);
        for (const timer of this.restartTimers) {
            clearTimeout(timer);
        }
        this.restartTimers.clear();
        if (this.videoProcess != null) {
            this.videoProcess.kill("SIGKILL");
            this.videoProcess = null;
        }
        if (this.audioProcess != null) {
            this.audioProcess.kill("SIGKILL");
            this.audioProcess = null;
        }
        if (this.audioSocket != null) {
            this.audioSocket.close();
            this.audioSocket = null;
        }
        this.videoBuffer = Buffer.alloc(0);
        this.currentAccessUnit = [];
        this.audioTimestampOffset = null;
    }
    ScheduleRestart(what, failures, start) {
        if (!this.running) {
            return;
        }
        const delay = Math.min(this.MAX_RESTART_DELAY_MS, this.RESTART_DELAY_MS * Math.pow(2, Math.max(0, failures - 1)));
        this.log(`${what} stopped, restarting in ${delay} ms`);
        const timer = setTimeout(() => {
            this.restartTimers.delete(timer);
            if (this.running) {
                start();
            }
        }, delay);
        this.restartTimers.add(timer);
    }
    // ---------------------------------------------------------------- video
    BuildVideoArgs() {
        const s = this.settings;
        const inputFormat = s.inputFormat != "" ? s.inputFormat : (this.useDefaultInputFormat ? "" : "mjpeg");
        const args = ["-hide_banner", "-loglevel", "warning", "-nostdin"];
        // not for a camera that is decoded here (mjpeg): the first frame can still have the previous resolution of the
        // camera. nobuffer throws that frame away after ffmpeg took the size from it, the mjpeg decoder then takes the
        // smaller frames for half pictures (interlaced) and doubles the height: 1280x1440 instead of 1280x720
        if (s.devicePath.startsWith("lavfi:") || inputFormat == "h264") {
            args.push("-fflags", "nobuffer");
        }
        args.push("-flags", "low_delay");
        if (s.devicePath.startsWith("lavfi:")) {
            // test source without a camera, e.g. devicepath = "lavfi:testsrc2"
            const source = s.devicePath.substring(6);
            const size = s.width > 0 && s.height > 0 ? `:size=${s.width}x${s.height}` : "";
            args.push("-re", "-f", "lavfi", "-i", `${source}${source.includes("=") ? ":" : "="}rate=${s.fps}${size}`);
        }
        else {
            args.push("-f", "v4l2", "-thread_queue_size", "64");
            if (inputFormat != "") {
                args.push("-input_format", inputFormat);
            }
            if (s.width > 0 && s.height > 0) {
                args.push("-video_size", `${s.width}x${s.height}`);
            }
            if (s.fps > 0) {
                args.push("-framerate", String(s.fps));
            }
            args.push("-i", this.resolvedVideoDevice ?? s.devicePath);
        }
        args.push("-an");
        if (inputFormat == "h264") {
            // the camera encodes itself: no CPU / encoder load at all
            args.push("-c:v", "copy");
        }
        else {
            if (s.width > 0 && s.height > 0) {
                // always encode in the configured size: ffmpeg otherwise uses the size of the first frame (see above)
                // or whatever the camera made of it; black bars when the aspect ratio differs
                args.push("-vf", `scale=${s.width}:${s.height}:force_original_aspect_ratio=decrease,pad=${s.width}:${s.height}:-1:-1`);
            }
            args.push("-c:v", s.encoder, "-pix_fmt", "yuv420p", "-b:v", `${s.videoBitrateKbps}k`, "-maxrate", `${s.videoBitrateKbps}k`, "-bufsize", `${s.videoBitrateKbps}k`, 
            // a short GOP: a viewer that connects (or loses a packet) waits at most this long for a picture
            "-g", String(s.keyframeIntervalFrames), "-keyint_min", String(s.keyframeIntervalFrames));
            if (s.encoder == "libx264") {
                args.push("-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline");
            }
            else {
                // 66 = H264 baseline (the v4l2m2m wrapper only takes the numeric value)
                args.push("-profile:v", "66");
            }
        }
        args.push(
        // an access unit delimiter in front of every frame: makes splitting the stream into frames trivial
        "-bsf:v", "h264_metadata=aud=insert", "-flush_packets", "1", "-f", "h264", "pipe:1");
        return args;
    }
    StartVideo() {
        if (!this.settings.devicePath.startsWith("lavfi:") && (this.resolvedVideoDevice == null || this.videoFailures > 0)) {
            // (again) after a failure: a USB camera that was unplugged can come back under another /dev/videoN
            this.resolvedVideoDevice = this.ResolveVideoDevice(this.settings.devicePath);
        }
        const args = this.BuildVideoArgs();
        const startedAt = Date.now();
        let stderrCount = 0;
        let deviceBusy = false;
        this.log("starting video: ffmpeg " + args.join(" "));
        const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
        this.videoProcess = proc;
        this.videoBuffer = Buffer.alloc(0);
        this.currentAccessUnit = [];
        this.framesEmitted = 0;
        proc.stdout.on("data", (chunk) => this.OnVideoData(chunk));
        proc.stderr.on("data", (data) => {
            stderrCount++;
            deviceBusy = deviceBusy || data.toString().includes("Device or resource busy");
            if (stderrCount <= this.MAX_STDERR_LOGS) {
                this.log("ffmpeg video: " + data.toString().trim());
            }
            else if (stderrCount == this.MAX_STDERR_LOGS + 1) {
                this.log("ffmpeg video: (more messages, not logged)");
            }
        });
        proc.on("error", (err) => {
            this.log("ffmpeg video error: " + err.message);
        });
        const watchdog = setInterval(() => {
            if (this.videoProcess !== proc) {
                clearInterval(watchdog);
                return;
            }
            const now = Date.now();
            if (this.framesEmitted == 0 && now - startedAt > this.FIRST_FRAME_TIMEOUT_MS) {
                this.log(`no video frame after ${this.FIRST_FRAME_TIMEOUT_MS} ms (${stderrCount} ffmpeg messages), stopping ffmpeg`);
                clearInterval(watchdog);
                proc.kill("SIGKILL");
            }
            else if (this.framesEmitted > 0 && now - this.lastVideoFrameAt > this.STALL_TIMEOUT_MS) {
                this.log(`video stalled for ${this.STALL_TIMEOUT_MS} ms after ${this.framesEmitted} frames, stopping ffmpeg`);
                clearInterval(watchdog);
                proc.kill("SIGKILL");
            }
        }, 1000);
        proc.on("exit", (code, signal) => {
            if (this.videoProcess !== proc) {
                return;
            }
            clearInterval(watchdog);
            this.videoProcess = null;
            this.log(`ffmpeg video exited (code ${code}, signal ${signal}) after ${this.framesEmitted} frames`);
            // the camera does not do mjpeg (or sends something else as mjpeg): try again with its default format
            // (a camera that is busy, e.g. with a snapshot, says nothing about the format)
            if (!deviceBusy && this.settings.inputFormat == "" && !this.useDefaultInputFormat && this.framesEmitted == 0 && Date.now() - startedAt < this.FIRST_FRAME_TIMEOUT_MS + 5000) {
                this.log("no frames with input format mjpeg, falling back to the camera default format");
                this.useDefaultInputFormat = true;
            }
            this.videoFailures = this.framesEmitted > 0 ? 1 : this.videoFailures + 1;
            this.ScheduleRestart("video", this.videoFailures, () => this.StartVideo());
        });
    }
    OnVideoData(chunk) {
        const now = NowMs();
        const buf = this.videoBuffer.length > 0 ? Buffer.concat([this.videoBuffer, chunk]) : chunk;
        // find all start codes (00 00 01 or 00 00 00 01)
        const starts = [];
        for (let i = 0; i + 2 < buf.length; i++) {
            if (buf[i] === 0 && buf[i + 1] === 0) {
                if (buf[i + 2] === 1) {
                    starts.push({ pos: i, len: 3 });
                    i += 2;
                }
                else if (buf[i + 2] === 0 && i + 3 < buf.length && buf[i + 3] === 1) {
                    starts.push({ pos: i, len: 4 });
                    i += 3;
                }
            }
        }
        if (starts.length == 0) {
            this.videoBuffer = Buffer.from(buf);
            return;
        }
        // every NAL unit between two start codes is complete; the last one may still grow
        for (let k = 0; k < starts.length - 1; k++) {
            const nal = buf.subarray(starts[k].pos + starts[k].len, starts[k + 1].pos);
            if (nal.length > 0) {
                this.OnNalUnit(nal, now);
            }
        }
        this.videoBuffer = Buffer.from(buf.subarray(starts[starts.length - 1].pos));
    }
    OnNalUnit(nal, now) {
        const type = nal[0] & 0x1f;
        if (type == NAL_AUD) {
            // start of the next frame: the current one is complete
            if (this.currentAccessUnit.length > 0) {
                this.EmitAccessUnit();
            }
            this.currentAccessUnitTime = now;
            return;
        }
        if (this.currentAccessUnit.length == 0 && this.currentAccessUnitTime == 0) {
            this.currentAccessUnitTime = now;
        }
        if (type == NAL_SPS) {
            this.sps = Buffer.from(nal);
        }
        else if (type == NAL_PPS) {
            this.pps = Buffer.from(nal);
        }
        this.currentAccessUnit.push(nal);
    }
    EmitAccessUnit() {
        const nals = this.currentAccessUnit;
        this.currentAccessUnit = [];
        const types = nals.map(n => n[0] & 0x1f);
        const keyframe = types.includes(NAL_IDR);
        // the browser can only start decoding at a keyframe WITH SPS/PPS: the encoder does not always repeat them
        if (keyframe && !types.includes(NAL_SPS) && this.sps != null && this.pps != null) {
            nals.unshift(this.sps, this.pps);
        }
        const parts = [];
        for (const nal of nals) {
            parts.push(START_CODE, nal);
        }
        const frame = {
            data: Buffer.concat(parts),
            timestamp: Math.round(this.currentAccessUnitTime * 90) >>> 0,
            keyframe: keyframe,
        };
        this.framesEmitted++;
        this.lastVideoFrameAt = Date.now();
        if (this.framesEmitted == 1) {
            this.log(`first frame from ${this.resolvedVideoDevice ?? this.settings.devicePath} (${frame.data.length} bytes, keyframe: ${frame.keyframe})`);
            this.videoFailures = 0;
        }
        this.emit("video", frame);
    }
    // the cameras, in /dev/videoN order: devices with the VIDEO_CAPTURE capability, without the Pi's own
    // codec / ISP devices and without metadata nodes (the 'video-index1' of a USB webcam)
    ListVideoCaptureDevices() {
        const devices = [];
        const isPiInternal = (text) => /^(bcm2835|rpi-|pispbe|rp1-)/.test(text);
        for (let n = 0; n < 64; n++) {
            const device = `/dev/video${n}`;
            if (!fs.existsSync(device)) {
                continue;
            }
            const sysfsName = this.ReadSysfs(`/sys/class/video4linux/video${n}/name`);
            const result = spawnSync("v4l2-ctl", ["-d", device, "--info"], { encoding: "utf8", timeout: 2000 });
            if (result.error != null) {
                // no v4l2-ctl (package v4l-utils): sysfs only, index 0 = the video node of a camera
                if (this.ReadSysfs(`/sys/class/video4linux/video${n}/index`) == "0" && !isPiInternal(sysfsName)) {
                    devices.push({ device, name: sysfsName, driver: "?" });
                }
                continue;
            }
            const output = result.stdout ?? "";
            const deviceCaps = /Device Caps\s*:\s*0x([0-9a-fA-F]+)/.exec(output);
            const capabilities = /Capabilities\s*:\s*0x([0-9a-fA-F]+)/.exec(output);
            const caps = parseInt((deviceCaps ?? capabilities)?.[1] ?? "0", 16);
            const name = /Card type\s*:\s*(.*)/.exec(output)?.[1]?.trim() ?? sysfsName;
            const driver = /Driver name\s*:\s*(.*)/.exec(output)?.[1]?.trim() ?? "";
            // V4L2_CAP_VIDEO_CAPTURE = 0x00000001
            if ((caps & 0x1) != 0 && !isPiInternal(driver) && !isPiInternal(name)) {
                devices.push({ device, name, driver });
            }
        }
        return devices;
    }
    ReadSysfs(path) {
        try {
            return fs.readFileSync(path, "utf8").trim();
        }
        catch {
            return "";
        }
    }
    /**
     * devicepath can be:
     * - a device path: /dev/v4l/by-id/usb-...-video-index0 (stays the same per camera), /dev/video2
     * - a number: the N-th camera, counting from 0 (see 'video capture devices' in the log)
     * - (a part of) the camera name, e.g. "Autodarts"
     */
    ResolveVideoDevice(devicePath) {
        const path = devicePath.trim();
        if (path.startsWith("/dev/")) {
            return path;
        }
        const devices = this.ListVideoCaptureDevices();
        this.log("video capture devices: " + (devices.length == 0 ? "none" : devices.map((d, i) => `[${i}] ${d.device} '${d.name}' (${d.driver})`).join(" | ")));
        const indexMatch = /^(\d+)$/.exec(path);
        if (indexMatch) {
            const index = parseInt(indexMatch[1]);
            if (index < devices.length) {
                this.log(`video device '${devicePath}' -> ${devices[index].device} '${devices[index].name}'`);
                return devices[index].device;
            }
            const fallback = devices.length > 0 ? devices[0].device : "/dev/video0";
            this.log(`video device '${devicePath}': there is no camera ${index}, using ${fallback}`);
            return fallback;
        }
        const match = devices.find(d => d.name.toLowerCase().includes(path.toLowerCase()));
        if (match) {
            this.log(`video device '${devicePath}' -> ${match.device} '${match.name}'`);
            return match.device;
        }
        this.log(`video device '${devicePath}' not found, using it as it is`);
        return path;
    }
    // ---------------------------------------------------------------- audio
    // capture devices from 'arecord -l', in that order:
    // card 1: C920 [HD Pro Webcam C920], device 0: USB Audio [USB Audio]
    ListAudioCaptureDevices() {
        const devices = [];
        try {
            const result = spawnSync("arecord", ["-l"], { encoding: "utf8", timeout: 5000 });
            for (const line of (result.stdout ?? "").split("\n")) {
                const m = /^card (\d+): (\S+) \[([^\]]*)\], device (\d+)/.exec(line);
                if (m) {
                    devices.push({ device: `plughw:CARD=${m[2]},DEV=${m[4]}`, description: line.trim() });
                }
            }
        }
        catch (err) {
            this.log("arecord -l failed: " + err);
        }
        return devices;
    }
    ResolveAudioDevice(audioPath) {
        const path = audioPath.trim();
        // ALSA device names (and the lavfi test source) can be used as they are
        if (/^(lavfi|hw|plughw|default|sysdefault|dsnoop|front):?/.test(path)) {
            return path;
        }
        const devices = this.ListAudioCaptureDevices();
        this.log("audio capture devices: " + (devices.length == 0 ? "none" : devices.map((d, i) => `[${i}] ${d.description}`).join(" | ")));
        // a number = the N-th microphone, counting from 0
        // (not ALSA card N: card 0 of a Pi is HDMI, without input)
        const capMatch = /^(\d+)$/.exec(path);
        if (capMatch) {
            const index = parseInt(capMatch[1]);
            if (index < devices.length) {
                return devices[index].device;
            }
            this.log(`audio device '${audioPath}': there is no capture device ${index}`);
            return devices.length > 0 ? devices[0].device : "default";
        }
        // a (part of a) card name, e.g. "C920" or "USB Camera"
        const match = devices.find(d => d.description.toLowerCase().includes(path.toLowerCase()));
        if (match) {
            return match.device;
        }
        this.log(`audio device '${audioPath}' not found in 'arecord -l', using it as ALSA device name`);
        return path;
    }
    async StartAudio() {
        if (this.resolvedAudioDevice == null) {
            this.resolvedAudioDevice = this.ResolveAudioDevice(this.settings.audioPath);
            this.log(`audio device '${this.settings.audioPath}' -> '${this.resolvedAudioDevice}'`);
        }
        if (this.audioSocket == null) {
            const socket = dgram.createSocket("udp4");
            socket.on("message", (msg) => this.OnAudioRtp(msg));
            socket.on("error", (err) => this.log("audio socket error: " + err.message));
            await new Promise(resolve => socket.bind(0, "127.0.0.1", () => resolve()));
            this.audioSocket = socket;
        }
        if (!this.running) {
            return;
        }
        const port = this.audioSocket.address().port;
        const args = [
            "-hide_banner", "-loglevel", "warning", "-nostdin",
            ...(this.resolvedAudioDevice.startsWith("lavfi:")
                // test source without a microphone, e.g. audiopath = "lavfi:sine=frequency=440"
                ? ["-re", "-f", "lavfi", "-i", this.resolvedAudioDevice.substring(6), "-ac", "1", "-ar", "48000"]
                : ["-f", "alsa", "-thread_queue_size", "1024", "-ac", "1", "-ar", "48000", "-i", this.resolvedAudioDevice]),
            "-vn",
            "-c:a", "libopus",
            "-b:a", `${this.settings.audioBitrateKbps}k`,
            "-application", "lowdelay",
            "-frame_duration", "20",
            "-payload_type", "111",
            "-f", "rtp",
            // RTCP to the same socket (we ignore it), not to port+1 which may belong to someone else
            `rtp://127.0.0.1:${port}?rtcpport=${port}&pkt_size=1200`,
        ];
        this.log("starting audio: ffmpeg " + args.join(" "));
        const audioStartedAt = Date.now();
        const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
        this.audioProcess = proc;
        this.audioTimestampOffset = null;
        proc.stderr.on("data", (data) => {
            this.log("ffmpeg audio: " + data.toString().trim());
        });
        proc.on("error", (err) => {
            this.log("ffmpeg audio error: " + err.message);
        });
        proc.on("exit", (code, signal) => {
            if (this.audioProcess !== proc) {
                return;
            }
            this.audioProcess = null;
            this.log(`ffmpeg audio exited (code ${code}, signal ${signal})`);
            this.audioFailures = Date.now() - audioStartedAt > 10000 ? 1 : this.audioFailures + 1;
            // a device that did not work: look it up again on the next start
            this.resolvedAudioDevice = null;
            this.ScheduleRestart("audio", this.audioFailures, () => { this.StartAudio().catch(err => this.log("audio restart failed: " + err)); });
        });
    }
    OnAudioRtp(packet) {
        if (packet.length < 12 || (packet[0] >> 6) != 2) {
            return;
        }
        // RTCP (sender reports of ffmpeg): payload type 200..206
        const payloadTypeByte = packet[1];
        if (payloadTypeByte >= 200 && payloadTypeByte <= 206) {
            return;
        }
        const padding = (packet[0] >> 5) & 1;
        const extension = (packet[0] >> 4) & 1;
        const csrcCount = packet[0] & 0x0f;
        let offset = 12 + 4 * csrcCount;
        if (extension) {
            if (packet.length < offset + 4) {
                return;
            }
            offset += 4 + 4 * packet.readUInt16BE(offset + 2);
        }
        let end = packet.length;
        if (padding) {
            end -= packet[packet.length - 1];
        }
        if (end <= offset) {
            return;
        }
        const rtpTimestamp = packet.readUInt32BE(4);
        if (this.audioTimestampOffset == null) {
            this.audioTimestampOffset = Math.round(NowMs() * 48) - rtpTimestamp;
        }
        const frame = {
            data: Buffer.from(packet.subarray(offset, end)),
            timestamp: (rtpTimestamp + this.audioTimestampOffset) >>> 0,
        };
        this.emit("audio", frame);
    }
}
//# sourceMappingURL=capture-source.js.map