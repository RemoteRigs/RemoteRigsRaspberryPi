// require
import fs from 'fs';

import Rig from './rig.js';
import Debug from './common/debug.js';
import SignalR from './common/signalr.js';
import { config } from 'process';

export default class Server {

    // Server
    //public static serveraddress: string = "";
    //public static httpprotocol: string = "http";

    public static serverurl: string;

    public static signalr: string = "";

    public static rig: Rig | null = null;
    public static rig_uniquecode: string = "";

    constructor() {
        //this.OnExit = this.OnExit.bind(this);
        //this.OnSigInt = this.OnSigInt.bind(this);
        //this.OnSigTerm = this.OnSigTerm.bind(this);

        Debug.SetErrorCallback(() => {
            if (Server.rig != null) {
                Debug.LogAlways(this.GetName(), "ERROR SHUTDOWN!", true);

                this.Shutdown();
            }
        });

        // Last line of defence: an exception nobody caught (e.g. in a timer callback).
        // Report it to the site first, then shut down so systemd restarts us with a clean state.
        process.on('uncaughtException', (err: Error) => {
            const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3000));

            Promise.race([Debug.Exception(this.GetName(), "UNCAUGHT EXCEPTION", err), timeout])
                .catch(() => { })
                .finally(() => this.Shutdown(1));
        });

        // A rejected promise without a catch: report it, keep running.
        process.on('unhandledRejection', (reason: unknown) => {
            Debug.Exception(this.GetName(), "UNHANDLED PROMISE REJECTION", reason).catch(() => { });
        });
    }

    public Start(configPath: string): void {
        //this.InitHandlers();

        if (configPath == undefined || configPath == "" || config == null) {
            Debug.Error(this.GetName(), "config file path is missing");
            return;
        }

        fs.readFile(configPath, 'utf8', (error: any, data: any) => {
            if (error != undefined) {
                Debug.Error(this.GetName(), 'error reading config: ' + error);
                return;
            }

            try {
                this.Load(JSON.parse(data));
            }
            catch (parseError: any) {
                Debug.Error(this.GetName(), 'error parsing config: ' + parseError);
            }

            this.SetupVariables();

            SignalR.StartConnection(Server.rig_uniquecode);
        });
    }

    private Load(config: any): void {
        // Server
        if (config.server.url != undefined) {
            Server.serverurl = config.server.url;
        }
        else {
            Debug.Error(this.GetName(), "server ip address is not defined in config.json");
        }

        // rig
        if (config.rig?.uniquecode != undefined) {
            Server.rig_uniquecode = config.rig.uniquecode;
        }
        else {
            Debug.Error(this.GetName(), "rig unique code is not defined in config.json");
        }
    }

    private Shutdown(exitCode: number = 0): void {
        if (Server.rig != null) {
            Debug.LogAlways(this.GetName(), "SHUTDOWN", true);

            try {
                Server.rig.Shutdown();
            }
            catch (ex) {
                console.error("error during rig shutdown: " + ex);
            }

            SignalR.StopConnection();

            Server.rig = null;
        }

        process.exit(exitCode);
    }

    private SetupVariables(): void {
        Server.signalr = Server.serverurl + "/righub";
    }

    private GetName(): string {
        return "server";
    }
}