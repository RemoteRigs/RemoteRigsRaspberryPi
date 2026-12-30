import * as signalR from '@microsoft/signalr';
import Server from './../server.js';
import Debug from './debug.js';
import Rig from '../rig.js';
import { exec } from "child_process";
import SoftwareUpdate from './software-update.js';
import UsbCameras, { UsbCameraSnapshotResult, UsbCamerasResult } from './usb-cameras.js';
import { KeyEventClientModel, LogSettingType, OperatorChangedModel, RigClientViewModel, WebRTCMessage, HighScoreModel, CommandMessage, CommandType, StatusModel, StatusType, WebRTCConnectionType } from '../models/models.js';

export default class SignalR {
    private static hubConnection: signalR.HubConnection | null = null;
    private static reconnectTimer: NodeJS.Timeout | null = null;
    private static lastUniqueCode: string | null = null;
    private static intentionalStop: boolean = false;
    private static signInRetryTimer: NodeJS.Timeout | null = null;
    private static signInAttempts: number = 0;

    private static GetName(): string {
        return "SignalR";
    }

    public static StartConnection(uniquecode: string): void {

        SignalR.lastUniqueCode = uniquecode;
        SignalR.intentionalStop = false;
        SignalR.CancelSignInRetry();

        Debug.LogAlways(SignalR.GetName(), "initiating hub connection... url: '" + Server.signalr + "'", false);

        SignalR.hubConnection = new signalR.HubConnectionBuilder()
            .withUrl(Server.signalr)
            .withAutomaticReconnect()
            .build();

        SignalR.hubConnection.on('keyevent', (keyEventClientModel: KeyEventClientModel) => {
            if (Server.rig != null) {
                Server.rig.ProcessKeyEvent(keyEventClientModel);
            }
            else {
                Debug.LogAlways(SignalR.GetName(), "no rig to process keyevent", true);
            }
        });

        SignalR.hubConnection.on("operator-changed", (operatorChangedModel: OperatorChangedModel) => {
            // no rig (yet): nothing to do, its components start in their initial state
            if (Server.rig != null) {
                Debug.LogAlways(SignalR.GetName(), "operator changed, " + (operatorChangedModel.hasOperator ? "new operator" : "no operator"), true);

                Server.rig.OperatorChanged(operatorChangedModel);
            }
        });

        SignalR.hubConnection.on("web-rtc-message", async (webRTCMessage: WebRTCMessage) => {
            if (Server.rig != null) {
                if (Server.rig.rig.id !== webRTCMessage.rigId) {
                    Debug.Error(SignalR.GetName(), "incoming web-rtc-message error Server.rig.rig.id (" + Server.rig.rig.id + ") !== message.rigId (" + webRTCMessage.rigId + ")");
                }

                Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "incoming web-rtc-message " + SignalR.DescribeWebRTCMessage(webRTCMessage));
                Server.rig.PutWebRTCMessage(webRTCMessage);
            }
            else {
                Debug.LogAlways(SignalR.GetName(), "no rig to process webrtc message", true);
            }
        });

        SignalR.hubConnection.on("send-command", async (commandMessage: CommandMessage) => {
            Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "incoming send-command " + (CommandType[commandMessage.type] ?? "unknown command") + ": " + JSON.stringify(commandMessage));

            switch (commandMessage.type) {
                case CommandType.RigReloadRigModel:
                    SignalR.SignIn(uniquecode);
                    break;
                case CommandType.RigShutdown:
                    Debug.LogAlways("Raspberry Pi", "SHUTTING DOWN! (received command)", true);
                    exec("shutdown now");
                    break;
                case CommandType.RigUpdateSoftware:
                    // reports the progress and the result in the rig log
                    await SoftwareUpdate.Update(() => SignalR.SignIn(uniquecode));
                    break;
            }
        });

        // request from the server (rig model editor, DIY): which USB cameras (and microphones) are connected and what they support.
        // The returned value is the answer (SignalR client result); the server waits for it.
        SignalR.hubConnection.on("get-usb-cameras", async (): Promise<UsbCamerasResult> => {
            Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "incoming get-usb-cameras");

            const result = await UsbCameras.List();

            Debug.LogAlways(SignalR.GetName(), "get-usb-cameras: " + (result.error != "" ? "error: " + result.error : result.cameras.length + " camera(s): " + result.cameras.map(c => `[${c.index}] ${c.device} '${c.name}'`).join(" | "))
                + "; " + (result.microphoneError != "" ? "microphone error: " + result.microphoneError : result.microphones.length + " microphone(s): " + result.microphones.map(m => `[${m.index}] ${m.device} '${m.name}'`).join(" | ")), true);

            return result;
        });

        // request from the server (same dialog): one picture of a camera, to check whether it works
        SignalR.hubConnection.on("get-usb-camera-snapshot", async (device: string): Promise<UsbCameraSnapshotResult> => {
            Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "incoming get-usb-camera-snapshot " + device);

            const result = await UsbCameras.Snapshot(device);

            Debug.LogAlways(SignalR.GetName(), "get-usb-camera-snapshot " + device + ": " + (result.error != "" ? "error: " + result.error : "ok"), true);

            return result;
        });

        SignalR.hubConnection.onreconnecting((error) => {
            Debug.LogAlways(SignalR.GetName(), "hub connection lost, attempting to reconnect..." + (error ? (" reason: " + error) : ""), true);
            SignalR.OperatorLost();
        });

        SignalR.hubConnection.onreconnected(() => {
            Debug.LogAlways(SignalR.GetName(), "hub connection reconnected, re-signing in...", true);
            SignalR.SignIn(uniquecode);
        });

        SignalR.hubConnection.onclose((error) => {
            Debug.LogAlways(SignalR.GetName(), "hub connection closed" + (error ? (": " + error) : ""), true);
            SignalR.OperatorLost();
            // a new connection signs in itself (StartConnection)
            SignalR.CancelSignInRetry();
            SignalR.ScheduleReconnect();
        });

        SignalR.hubConnection
            .start()
            .then(() => {
                Debug.LogAlways(SignalR.GetName(), 'hub connection established', false);
                SignalR.SignIn(uniquecode);
            })
            .catch((err) => {
                Debug.LogAlways(SignalR.GetName(), "failed to establish hub connection: " + err, false);
                SignalR.ScheduleReconnect();
            });
    }

    /// Without a connection nobody can operate the rig: the components get the same event as when the operator stops.
    /// Can be sent twice for one lost connection (reconnecting, then closed).
    private static OperatorLost(): void {
        if (Server.rig != null) {
            Server.rig.OperatorChanged({ hasOperator: false });
        }
    }

    private static ScheduleReconnect(): void {
        if (SignalR.intentionalStop) {
            return;
        }

        if (SignalR.reconnectTimer != null) {
            return;
        }

        Debug.LogAlways(SignalR.GetName(), "scheduling reconnect attempt in 30s...", true);

        SignalR.reconnectTimer = setTimeout(() => {
            SignalR.reconnectTimer = null;

            if (SignalR.lastUniqueCode != null && !SignalR.intentionalStop) {
                Debug.LogAlways(SignalR.GetName(), "attempting reconnect now...", true);
                SignalR.StartConnection(SignalR.lastUniqueCode);
            }
        }, 30000);
    }

    /// The server refuses a sign in while another connection is still signed in as this rig. After a network drop
    /// that is our own old connection: the server only drops it after the SignalR timeout (30s). The server also
    /// refuses (with the same empty answer) when there are too many sign in attempts from this IP address.
    /// So keep trying: after 5s, 10s, 20s and then every 30s.
    private static ScheduleSignInRetry(uniquecode: string): void {
        if (SignalR.intentionalStop || SignalR.signInRetryTimer != null) {
            return;
        }

        SignalR.signInAttempts++;

        const delay = Math.min(5000 * Math.pow(2, SignalR.signInAttempts - 1), 30000);

        Debug.LogAlways(SignalR.GetName(), "retrying sign in in " + (delay / 1000) + "s (attempt " + SignalR.signInAttempts + ")...", true);

        SignalR.signInRetryTimer = setTimeout(() => {
            SignalR.signInRetryTimer = null;

            if (!SignalR.intentionalStop) {
                SignalR.SignIn(uniquecode);
            }
        }, delay);
    }

    private static CancelSignInRetry(): void {
        if (SignalR.signInRetryTimer != null) {
            clearTimeout(SignalR.signInRetryTimer);
            SignalR.signInRetryTimer = null;
        }

        SignalR.signInAttempts = 0;
    }

    public static StopConnection(): void {
        Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "stopping hub connection...");

        SignalR.intentionalStop = true;
        SignalR.CancelSignInRetry();

        if (SignalR.reconnectTimer != null) {
            clearTimeout(SignalR.reconnectTimer);
            SignalR.reconnectTimer = null;
        }

        if (SignalR.hubConnection) {
            SignalR.hubConnection.stop()
                .then(() => {
                    Debug.LogAlways(SignalR.GetName(), 'hub connection stopped', false);
                })
                .catch((err) => {
                    Debug.LogAlways(SignalR.GetName(), "StopConnection err: '" + err + "'", false);
                });
        }
    }

    public static IsConnected(): boolean {
        return SignalR.hubConnection != null && SignalR.hubConnection.state === signalR.HubConnectionState.Connected;
    }

    public static SignIn(uniquecode: string): void {
        if (SignalR.hubConnection != null && SignalR.IsConnected()) {
            SignalR.hubConnection.invoke('SignIn', uniquecode)
                .then((rigClientViewModel: RigClientViewModel) => {
                    if (rigClientViewModel.rigModelViewModel == undefined) {
                        // unknown code, the rig is still signed in on another (old) connection, or too many attempts
                        Debug.LogAlways(SignalR.GetName(), "sign in to server failed! GUID: " + uniquecode, true);

                        SignalR.ScheduleSignInRetry(uniquecode);
                    }
                    else {
                        SignalR.CancelSignInRetry();

                        Debug.LogAlways(SignalR.GetName(), "sign in to server successful (client version " + SoftwareUpdate.GetVersion() + ")", true);
                        Debug.LogAlways(SignalR.GetName(), "rig #" + rigClientViewModel.id + " '" + rigClientViewModel.name + "'", true);
                        Debug.LogAlways(SignalR.GetName(), "rig model #" + rigClientViewModel.rigModelViewModel.id + " '" + rigClientViewModel.rigModelViewModel.name + "'", true);

                        // stop the old rig first, otherwise its timers keep running and can keep controlling the pins
                        if (Server.rig != null) {
                            Server.rig.Shutdown();
                        }

                        Server.rig = new Rig(rigClientViewModel);

                        Server.rig.CreateComponents();
                        Server.rig.Init();
                        Server.rig.SendCurrent();
                    }
                })
                .catch((err) => {
                    Debug.Error(SignalR.GetName(), "sign in error: " + err);
                });
        }
        else {
            Debug.LogAlways(SignalR.GetName(), "sign in canceled: no hub connection", false);
        }
    }

    /// Text for the log: which status and what is in it. The content of a log message itself is left out.
    private static DescribeStatus(pStatusModel: StatusModel, description?: string): string {
        var text = (StatusType[pStatusModel.type] ?? "unknown status type") + " (type " + pStatusModel.type + ")";

        if (pStatusModel.type != StatusType.RigLog) {
            text += ": " + (description ?? JSON.stringify(pStatusModel.value));
        }

        return text;
    }

    /// Text for the log. Only the size of the content: it can contain TURN credentials.
    private static DescribeWebRTCMessage(message: WebRTCMessage): string {
        return "'" + message.messageType + "' (" + (WebRTCConnectionType[message.webRTCConnectionType] ?? message.webRTCConnectionType) + ", " + (message.message?.length ?? 0) + " chars)" +
            " session: " + message.sessionId + " rigId: " + message.rigId + " componentId: " + message.componentId + " userId: " + message.userId + " rigOwnerUserId: " + message.rigOwnerUserId;
    }

    /// description: readable text of the value for the log (default: the value as JSON)
    public static UpdateStatus(pStatusModel: StatusModel, description?: string): Promise<void> {
        const text = "outgoing UpdateStatus " + SignalR.DescribeStatus(pStatusModel, description);

        if (SignalR.hubConnection != null && SignalR.IsConnected()) {
            if (pStatusModel.type != StatusType.RigLog) {
                Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), text);
            }

            return SignalR.hubConnection.invoke('UpdateStatus', pStatusModel)
                .then(() => {
                    if (pStatusModel.type != StatusType.RigLog) {
                        Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), text + " - success");
                    }
                })
                .catch((err) => {
                    Debug.Error(SignalR.GetName(), text + " - error: " + err);
                });
        }
        else {
            Debug.LogAlways(SignalR.GetName(), text + " - no hub connection", false);

            return Promise.resolve();
        }
    }

    public static SendWebRTCMessage(message: WebRTCMessage): void {
        const text = "outgoing SendWebRTCMessage " + SignalR.DescribeWebRTCMessage(message);

        if (SignalR.hubConnection != null && SignalR.IsConnected()) {
            Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), text);

            SignalR.hubConnection.invoke("SendWebRTCMessage", message)
                .then(() => {
                    Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), text + " - success");
                })
                .catch((err) => {
                    Debug.Error(SignalR.GetName(), text + " - error: " + err);
                });
        }
        else {
            Debug.LogAlways(SignalR.GetName(), text + " - no hub connection", false);
        }
    }

    public static AddHighScorePoints(message: HighScoreModel): void {
        if (SignalR.hubConnection != null && SignalR.IsConnected()) {
            Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "outgoing AddHighScorePoints: " + JSON.stringify(message));

            SignalR.hubConnection.invoke("AddHighScorePoints", message)
                .then(() => {
                    Debug.Log(LogSettingType.SignalR, undefined, SignalR.GetName(), "outgoing AddHighScorePoints: " + JSON.stringify(message) + " - success");
                })
                .catch((err) => {
                    Debug.Error(SignalR.GetName(), "outgoing AddHighScorePoints: " + JSON.stringify(message) + " - error: " + err);
                });
        }
        else {
            Debug.LogAlways(SignalR.GetName(), "outgoing AddHighScorePoints: " + JSON.stringify(message) + " - no hub connection", false);
        }
    }
}