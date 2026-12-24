import { execFile } from 'child_process';
import fs from 'fs';
import CaptureSource from './native/capture-source.js';

/** One resolution of a pixel format, with the frame rates the camera offers for it. */
export interface UsbCameraResolution {
    width: number;
    height: number;
    fps: number[];               // highest first; empty when the camera doesn't report frame intervals
}

/** One pixel format of a camera, e.g. MJPG (Motion-JPEG) or YUYV. */
export interface UsbCameraFormat {
    pixelFormat: string;         // MJPG, YUYV, H264 (the fourcc, as v4l2-ctl shows it)
    description: string;         // Motion-JPEG, YUYV 4:2:2
    compressed: boolean;
    resolutions: UsbCameraResolution[];
}

/** A camera on the rig, in the same order (index) as the 'devicepath' number of the camera component uses. */
export interface UsbCamera {
    index: number;               // devicepath "0", "1", ...
    device: string;              // /dev/video0 (can change after replugging)
    byIdPath: string;            // /dev/v4l/by-id/usb-...-video-index0 (stays the same per camera), "" when there is none
    name: string;                // the card name, e.g. "HD Pro Webcam C920"
    driver: string;              // uvcvideo
    formats: UsbCameraFormat[];
}

/** A microphone (capture device) on the rig, in the same order (index) as the 'audiopath' number of the camera component uses. */
export interface Microphone {
    index: number;               // audiopath "0", "1", ...
    device: string;              // plughw:CARD=C920,DEV=0 (can be used as audiopath as well)
    name: string;                // the card name, e.g. "HD Pro Webcam C920"
    description: string;         // the device name, e.g. "USB Audio"
    cameraIndex: number | null;  // the camera this microphone is built into, null for a separate microphone
}

/** The answer to the server's 'get-usb-cameras' request. */
export interface UsbCamerasResult {
    cameras: UsbCamera[];
    error: string;               // "" when the cameras could be listed
    microphones: Microphone[];
    microphoneError: string;     // "" when the microphones could be listed
}

/** The answer to the server's 'get-usb-camera-snapshot' request. */
export interface UsbCameraSnapshotResult {
    image: string;               // JPEG, base64; "" when there is an error
    error: string;               // "" when the snapshot was taken
}

interface SnapshotRun {
    image: Buffer;               // empty when it failed
    stderr: string;
    missing: boolean;            // no ffmpeg on this rig
    timedOut: boolean;
}

const TIMEOUT_MS = 4000;

// per attempt (at most two); the server waits 25 s for the answer
const SNAPSHOT_TIMEOUT_MS = 8000;
const SNAPSHOT_KEYFRAME_TIMEOUT_MS = 4000;
const SNAPSHOT_MAX_WIDTH = 960;
// the first frames of a camera are often dark or green, until its exposure is adjusted
const SNAPSHOT_SKIP_FRAMES = 10;
// the server closes the connection of a rig that sends more than 512 KB in one message (base64 adds a third)
const SNAPSHOT_MAX_BYTES = 360 * 1024;
const MAX_CAMERAS = 8;
const MAX_MICROPHONES = 8;

// the Pi's own codec / ISP devices are no cameras
const IsPiInternal = (text: string) => /^(bcm2835|rpi-|pispbe|rp1-)/.test(text);

/**
 * Lists the USB cameras of the rig with their formats and resolutions, and its microphones, for the rig model editor (DIY).
 * Asynchronous (no spawnSync): a camera stream of this rig keeps running while this runs.
 * Listing formats works while a camera is streaming, so a camera that is in use is listed as well.
 */
export default class UsbCameras {

    public static async List(): Promise<UsbCamerasResult> {
        const cameras = await UsbCameras.ListCameras();
        const microphones = await UsbCameras.ListMicrophones(cameras.cameras);

        return { ...cameras, ...microphones };
    }

    private static async ListCameras(): Promise<{ cameras: UsbCamera[], error: string }> {
        try {
            const byId = UsbCameras.ReadByIdLinks();
            const devices = await UsbCameras.ListVideoCaptureDevices();
            const cameras: UsbCamera[] = [];

            for (let i = 0; i < devices.length && cameras.length < MAX_CAMERAS; i++) {
                const device = devices[i];

                cameras.push({
                    index: i,
                    device: device.device,
                    byIdPath: byId.get(device.device) ?? "",
                    name: device.name,
                    driver: device.driver,
                    formats: await UsbCameras.ListFormats(device.device, device.hasV4l2Ctl),
                });
            }

            return { cameras: cameras, error: "" };
        }
        catch (ex) {
            return { cameras: [], error: "" + ex };
        }
    }

    // ---------------------------------------------------------------- snapshot

    /**
     * One picture of a camera, to check whether it works.
     * A camera that is streaming can't be opened again: the picture then comes from the stream.
     */
    public static async Snapshot(device: string): Promise<UsbCameraSnapshotResult> {
        try {
            if (!/^\/dev\/video\d{1,2}$/.test(device)) {
                return { image: "", error: "Unknown camera '" + device + "'." };
            }

            const keyframe = await CaptureSource.NextKeyframe(device, SNAPSHOT_KEYFRAME_TIMEOUT_MS);

            if (keyframe != null) {
                return UsbCameras.ToSnapshotResult(await UsbCameras.RunSnapshot(["-f", "h264", "-i", "pipe:0"], 0, keyframe));
            }

            // mjpeg first, like the stream does; then the default format of the camera
            const first = await UsbCameras.RunSnapshot(["-f", "v4l2", "-input_format", "mjpeg", "-i", device], SNAPSHOT_SKIP_FRAMES);

            if (first.image.length > 0 || first.missing || /resource busy|No such (file|device)/i.test(first.stderr)) {
                return UsbCameras.ToSnapshotResult(first);
            }

            return UsbCameras.ToSnapshotResult(await UsbCameras.RunSnapshot(["-f", "v4l2", "-i", device], SNAPSHOT_SKIP_FRAMES));
        }
        catch (ex) {
            return { image: "", error: "" + ex };
        }
    }

    private static RunSnapshot(input: string[], skipFrames: number, stdin?: Buffer): Promise<SnapshotRun> {
        const args = [
            "-hide_banner", "-loglevel", "error",
            ...input,
            "-an",
            "-vf", `select=gte(n\\,${skipFrames}),scale=min(${SNAPSHOT_MAX_WIDTH}\\,iw):-2`,
            "-frames:v", "1",
            "-c:v", "mjpeg", "-q:v", "5",
            "-f", "image2pipe", "pipe:1",
        ];

        return new Promise((resolve) => {
            // SIGKILL: ffmpeg can ignore SIGTERM while it waits for a camera that sends nothing
            const proc = execFile("ffmpeg", args, { encoding: "buffer", timeout: SNAPSHOT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
                resolve({
                    image: error == null ? stdout : Buffer.alloc(0),
                    stderr: stderr.toString("utf8").trim(),
                    missing: (error as NodeJS.ErrnoException | null)?.code == "ENOENT",
                    timedOut: error?.killed == true,
                });
            });

            // ffmpeg can stop before it has read everything (EPIPE): its exit is the answer
            proc.stdin?.on("error", () => { });
            proc.stdin?.end(stdin);
        });
    }

    private static ToSnapshotResult(run: SnapshotRun): UsbCameraSnapshotResult {
        if (run.image.length > SNAPSHOT_MAX_BYTES) {
            return { image: "", error: "The picture is too large to send (" + Math.round(run.image.length / 1024) + " KB)." };
        }

        if (run.image.length > 0) {
            return { image: run.image.toString("base64"), error: "" };
        }

        return { image: "", error: UsbCameras.SnapshotError(run) };
    }

    private static SnapshotError(run: SnapshotRun): string {
        if (run.missing) {
            return "ffmpeg is not installed on the rig.";
        }

        if (/resource busy/i.test(run.stderr)) {
            return "The camera is in use by another program, or by a stream that gives no picture.";
        }

        if (/No space left on device/i.test(run.stderr)) {
            return "Not enough USB bandwidth for this camera while another one is streaming. Use a lower resolution or another USB port.";
        }

        if (/No such (file|device)/i.test(run.stderr)) {
            return "The camera is gone. Check its USB cable and ask the rig again.";
        }

        if (run.timedOut) {
            return "The camera was found, but it gives no picture.";
        }

        // the last line is the reason ffmpeg stopped
        const detail = run.stderr.split("\n").pop()?.trim().substring(0, 200) ?? "";
        return "The camera gives no picture" + (detail != "" ? ": " + detail : ".");
    }

    // ---------------------------------------------------------------- devices

    // same selection as CaptureSource.ListVideoCaptureDevices, so 'index' matches the devicepath number
    private static async ListVideoCaptureDevices(): Promise<{ device: string, name: string, driver: string, hasV4l2Ctl: boolean }[]> {
        const devices: { device: string, name: string, driver: string, hasV4l2Ctl: boolean }[] = [];

        for (let n = 0; n < 64; n++) {
            const device = `/dev/video${n}`;

            if (!fs.existsSync(device)) {
                continue;
            }

            const sysfsName = UsbCameras.ReadSysfs(`/sys/class/video4linux/video${n}/name`);
            const result = await UsbCameras.Run("v4l2-ctl", ["-d", device, "--info"]);

            if (result.missing) {
                // no v4l2-ctl (package v4l-utils): sysfs only, index 0 = the video node of a camera
                if (UsbCameras.ReadSysfs(`/sys/class/video4linux/video${n}/index`) == "0" && !IsPiInternal(sysfsName)) {
                    devices.push({ device, name: sysfsName, driver: "?", hasV4l2Ctl: false });
                }
                continue;
            }

            const output = result.stdout;
            const deviceCaps = /Device Caps\s*:\s*0x([0-9a-fA-F]+)/.exec(output);
            const capabilities = /Capabilities\s*:\s*0x([0-9a-fA-F]+)/.exec(output);
            const caps = parseInt((deviceCaps ?? capabilities)?.[1] ?? "0", 16);
            const name = /Card type\s*:\s*(.*)/.exec(output)?.[1]?.trim() ?? sysfsName;
            const driver = /Driver name\s*:\s*(.*)/.exec(output)?.[1]?.trim() ?? "";

            // V4L2_CAP_VIDEO_CAPTURE = 0x00000001
            if ((caps & 0x1) != 0 && !IsPiInternal(driver) && !IsPiInternal(name)) {
                devices.push({ device, name, driver, hasV4l2Ctl: true });
            }
        }

        return devices;
    }

    // /dev/video2 -> /dev/v4l/by-id/usb-046d_HD_Pro_Webcam_C920_ABC-video-index0
    private static ReadByIdLinks(): Map<string, string> {
        const map = new Map<string, string>();
        const folder = "/dev/v4l/by-id";

        try {
            for (const entry of fs.readdirSync(folder)) {
                try {
                    const target = fs.realpathSync(`${folder}/${entry}`);

                    // a camera has a 'video-index0' (video) and a 'video-index1' (metadata) link: prefer index0
                    if (!map.has(target) || entry.endsWith("video-index0")) {
                        map.set(target, `${folder}/${entry}`);
                    }
                }
                catch {
                    // broken link
                }
            }
        }
        catch {
            // no by-id folder (no USB camera, or a camera without serial)
        }

        return map;
    }

    // ---------------------------------------------------------------- microphones

    /**
     * arecord -l (also lists a microphone that is in use by a stream):
     *   card 1: C920 [HD Pro Webcam C920], device 0: USB Audio [USB Audio]
     * Same selection as CaptureSource.ListAudioCaptureDevices, so 'index' matches the audiopath number.
     */
    private static async ListMicrophones(cameras: UsbCamera[]): Promise<{ microphones: Microphone[], microphoneError: string }> {
        try {
            const result = await UsbCameras.Run("arecord", ["-l"]);

            if (result.missing) {
                return { microphones: [], microphoneError: "arecord (package alsa-utils) is not installed on the rig." };
            }

            const microphones: Microphone[] = [];

            for (const line of result.stdout.split("\n")) {
                const match = /^card (\d+): (\S+) \[([^\]]*)\], device (\d+)(?:: ([^[]*))?/.exec(line);

                if (match && microphones.length < MAX_MICROPHONES) {
                    const usbDevice = UsbCameras.ReadUsbDevice(`/sys/class/sound/card${match[1]}/device`);
                    const camera = usbDevice == "" ? undefined : cameras.find(c =>
                        UsbCameras.ReadUsbDevice(`/sys/class/video4linux/${c.device.substring("/dev/".length)}/device`) == usbDevice);

                    microphones.push({
                        index: microphones.length,
                        device: `plughw:CARD=${match[2]},DEV=${match[4]}`,
                        name: match[3].trim(),
                        description: (match[5] ?? "").trim(),
                        cameraIndex: camera?.index ?? null,
                    });
                }
            }

            return { microphones: microphones, microphoneError: "" };
        }
        catch (ex) {
            return { microphones: [], microphoneError: "" + ex };
        }
    }

    // the video and the audio of a webcam are two interfaces (1-1.2:1.0 and 1-1.2:1.2) of one USB device (1-1.2);
    // returns the path of that device, "" when it is not a USB device
    private static ReadUsbDevice(path: string): string {
        try {
            return /^(.*\/\d+-[\d.]+)\/\d+-[\d.]+:[\d.]+$/.exec(fs.realpathSync(path))?.[1] ?? "";
        }
        catch {
            return "";
        }
    }

    // ---------------------------------------------------------------- formats

    private static async ListFormats(device: string, hasV4l2Ctl: boolean): Promise<UsbCameraFormat[]> {
        if (hasV4l2Ctl) {
            const result = await UsbCameras.Run("v4l2-ctl", ["-d", device, "--list-formats-ext"]);

            if (!result.missing && result.stdout.trim() != "") {
                return UsbCameras.ParseV4l2CtlFormats(result.stdout);
            }
        }

        // ffmpeg prints the list on stderr and then stops with an error: that is expected
        const ffmpeg = await UsbCameras.Run("ffmpeg", ["-hide_banner", "-f", "v4l2", "-list_formats", "all", "-i", device]);
        return UsbCameras.ParseFfmpegFormats(ffmpeg.stderr);
    }

    /**
     * v4l2-ctl --list-formats-ext:
     *   [0]: 'MJPG' (Motion-JPEG, compressed)
     *       Size: Discrete 1920x1080
     *           Interval: Discrete 0.033s (30.000 fps)
     *       Size: Stepwise 16x16 - 1920x1080 with step 1/1
     */
    private static ParseV4l2CtlFormats(output: string): UsbCameraFormat[] {
        const formats: UsbCameraFormat[] = [];
        let format: UsbCameraFormat | null = null;
        let resolution: UsbCameraResolution | null = null;

        for (const line of output.split("\n")) {
            const formatMatch = /^\s*\[\d+\]:\s*'([^']*)'\s*\(([^)]*)\)/.exec(line);
            if (formatMatch) {
                const description = formatMatch[2].trim();

                format = {
                    pixelFormat: formatMatch[1].trim(),
                    description: description.replace(/,\s*compressed$/i, ""),
                    compressed: /compressed/i.test(description),
                    resolutions: []
                };
                formats.push(format);
                resolution = null;
                continue;
            }

            const discreteMatch = /^\s*Size:\s*Discrete\s+(\d+)x(\d+)/.exec(line);
            if (discreteMatch && format != null) {
                resolution = { width: parseInt(discreteMatch[1]), height: parseInt(discreteMatch[2]), fps: [] };
                format.resolutions.push(resolution);
                continue;
            }

            // stepwise / continuous: only the largest size is listed
            const stepwiseMatch = /^\s*Size:\s*(Stepwise|Continuous)\s+\d+x\d+\s*-\s*(\d+)x(\d+)/.exec(line);
            if (stepwiseMatch && format != null) {
                resolution = { width: parseInt(stepwiseMatch[2]), height: parseInt(stepwiseMatch[3]), fps: [] };
                format.resolutions.push(resolution);
                continue;
            }

            const intervalMatch = /^\s*Interval:.*\(([\d.]+)\s*fps\)/.exec(line);
            if (intervalMatch && resolution != null) {
                const fps = Math.round(parseFloat(intervalMatch[1]) * 100) / 100;

                if (!isNaN(fps) && !resolution.fps.includes(fps)) {
                    resolution.fps.push(fps);
                }
            }
        }

        return UsbCameras.Sort(formats);
    }

    /**
     * ffmpeg -f v4l2 -list_formats all -i /dev/video0 (stderr):
     *   [video4linux2,v4l2 @ 0x55d1] Compressed:       mjpeg :          Motion-JPEG : 1920x1080 1280x720 640x480
     *   [video4linux2,v4l2 @ 0x55d1] Raw       :     yuyv422 :           YUYV 4:2:2 : 640x480 160x120
     */
    private static ParseFfmpegFormats(output: string): UsbCameraFormat[] {
        const formats: UsbCameraFormat[] = [];

        for (const line of output.split("\n")) {
            // the description can contain a colon itself (YUYV 4:2:2): the sizes are after the last " : "
            const match = /\]\s*(Compressed|Raw)\s*:\s*(\S+)\s*:\s*(.*)\s:\s(.*)$/.exec(line);

            if (match) {
                const resolutions: UsbCameraResolution[] = [];

                for (const size of match[4].trim().split(/\s+/)) {
                    // discrete sizes ("1280x720") or a range ("{16-1920, 1}x{16-1080, 1}"): only discrete sizes are used
                    const sizeMatch = /^(\d+)x(\d+)$/.exec(size);

                    if (sizeMatch) {
                        resolutions.push({ width: parseInt(sizeMatch[1]), height: parseInt(sizeMatch[2]), fps: [] });
                    }
                }

                const ffmpegName = match[2].trim();

                formats.push({
                    pixelFormat: UsbCameras.FfmpegToFourcc[ffmpegName] ?? ffmpegName,
                    description: match[3].trim(),
                    compressed: match[1] == "Compressed",
                    resolutions: resolutions
                });
            }
        }

        return UsbCameras.Sort(formats);
    }

    // the same names as v4l2-ctl uses, so the list looks the same with or without v4l2-ctl
    private static readonly FfmpegToFourcc: { [ffmpegName: string]: string } = {
        "mjpeg": "MJPG",
        "yuyv422": "YUYV",
        "h264": "H264",
        "nv12": "NV12",
        "yuv420p": "YU12",
    };

    // largest resolution first, highest frame rate first
    private static Sort(formats: UsbCameraFormat[]): UsbCameraFormat[] {
        for (const format of formats) {
            format.resolutions.sort((a, b) => (b.width * b.height) - (a.width * a.height) || b.width - a.width);

            for (const resolution of format.resolutions) {
                resolution.fps.sort((a, b) => b - a);
            }
        }

        return formats;
    }

    // ---------------------------------------------------------------- helpers

    private static Run(command: string, args: string[]): Promise<{ stdout: string, stderr: string, missing: boolean }> {
        return new Promise((resolve) => {
            execFile(command, args, { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
                const missing = (error as NodeJS.ErrnoException | null)?.code == "ENOENT";

                resolve({ stdout: stdout ?? "", stderr: stderr ?? "", missing: missing });
            });
        });
    }

    private static ReadSysfs(path: string): string {
        try {
            return fs.readFileSync(path, "utf8").trim();
        }
        catch {
            return "";
        }
    }
}
