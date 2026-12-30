import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Debug from './debug.js';
import Server from '../server.js';

/// Updates this package to the latest version on npm and restarts the service (command from the site).
/// The command never contains a package name or version: the rig always installs PackageName@latest.
export default class SoftwareUpdate {
    private static readonly PackageName: string = "remoterigs-raspberrypi";
    private static readonly ServiceName: string = "remoterigs.service";
    private static readonly InstallTimeout: number = 10 * 60 * 1000;    // pigpio is compiled during the install, that is slow on a Pi

    // this file is <package>/src/common/software-update.js
    private static readonly packageFolder: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

    // read once at startup: after an install the file on disk contains the new version, while the old one is still running
    private static readonly runningVersion: string = SoftwareUpdate.ReadVersion();

    private static busy: boolean = false;

    private static GetName(): string {
        return "software update";
    }

    /// The version that is running now
    public static GetVersion(): string {
        return SoftwareUpdate.runningVersion;
    }

    /// reloadRig: starts the rig again when the restart fails (the rig is stopped just before the restart)
    public static async Update(reloadRig: () => void): Promise<void> {
        if (SoftwareUpdate.busy) {
            Debug.LogAlways(SoftwareUpdate.GetName(), "an update is already running", true);
            return;
        }

        SoftwareUpdate.busy = true;

        try {
            await SoftwareUpdate.InstallAndRestart(reloadRig);
        }
        catch (ex) {
            // no Debug.Error: that stops the client, while the current version still works
            Debug.Warning(SoftwareUpdate.GetName(), "update failed, version " + SoftwareUpdate.runningVersion + " keeps running: " + (ex instanceof Error ? ex.message : String(ex)));
        }
        finally {
            SoftwareUpdate.busy = false;
        }
    }

    private static async InstallAndRestart(reloadRig: () => void): Promise<void> {
        const nodeModules = path.dirname(SoftwareUpdate.packageFolder);

        if (path.basename(nodeModules) != "node_modules") {
            throw new Error("the client is not installed with npm (" + SoftwareUpdate.packageFolder + ")");
        }

        const installFolder = path.dirname(nodeModules);

        Debug.LogAlways(SoftwareUpdate.GetName(), "installing " + SoftwareUpdate.PackageName + "@latest (running version: " + SoftwareUpdate.runningVersion + ")...", true);

        try {
            await SoftwareUpdate.Run("npm", ["install", SoftwareUpdate.PackageName + "@latest", "--no-audit", "--no-fund"], installFolder, SoftwareUpdate.InstallTimeout);
        }
        finally {
            await SoftwareUpdate.RestoreOwner(installFolder);
        }

        const installedVersion = SoftwareUpdate.ReadVersion();

        if (installedVersion == SoftwareUpdate.runningVersion) {
            Debug.LogAlways(SoftwareUpdate.GetName(), "version " + installedVersion + " is already the latest version", true);
            return;
        }

        if (!SoftwareUpdate.RunsAsService()) {
            Debug.LogAlways(SoftwareUpdate.GetName(), "version " + installedVersion + " is installed. The client doesn't run as " + SoftwareUpdate.ServiceName + ": restart it manually to use the new version", true);
            return;
        }

        Debug.LogAlways(SoftwareUpdate.GetName(), "version " + installedVersion + " is installed, restarting " + SoftwareUpdate.ServiceName + "...", true);

        // run the shutdown code blocks first, so nothing keeps moving during the restart
        try {
            Server.rig?.Shutdown();
        }
        catch (ex) {
            Debug.Warning(SoftwareUpdate.GetName(), "error during rig shutdown: " + ex);
        }

        Server.rig = null;

        try {
            // --no-block: systemd does the restart, systemctl itself is stopped together with this process
            await SoftwareUpdate.Run("systemctl", ["restart", "--no-block", SoftwareUpdate.ServiceName], installFolder, 30000);
        }
        catch (ex) {
            reloadRig();
            throw ex;
        }
    }

    /// The service runs as root, so npm creates files owned by root. Give them back to the owner of the folder,
    /// otherwise a manual 'npm install' (without sudo) fails afterwards.
    private static async RestoreOwner(installFolder: string): Promise<void> {
        try {
            const owner = fs.statSync(installFolder);

            if (process.getuid?.() !== 0 || owner.uid === 0) {
                return;
            }

            const files = ["node_modules", "package.json", "package-lock.json"].filter(f => fs.existsSync(path.join(installFolder, f)));

            await SoftwareUpdate.Run("chown", ["-R", owner.uid + ":" + owner.gid, ...files], installFolder, 60000);
        }
        catch (ex) {
            Debug.Warning(SoftwareUpdate.GetName(), "could not restore the owner of the files: " + ex);
        }
    }

    /// true when this process was started by systemd as remoterigs.service (false when started by hand)
    private static RunsAsService(): boolean {
        try {
            return fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").some(line => line.split("/").includes(SoftwareUpdate.ServiceName));
        }
        catch {
            return false;
        }
    }

    private static ReadVersion(): string {
        try {
            return JSON.parse(fs.readFileSync(path.join(SoftwareUpdate.packageFolder, "package.json"), "utf8")).version ?? "unknown";
        }
        catch {
            return "unknown";
        }
    }

    private static Run(command: string, args: string[], cwd: string, timeout: number): Promise<void> {
        // the folder of the running node first: npm is next to it, also when that folder isn't in the PATH of the service
        const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env["PATH"] ?? "") };

        return new Promise<void>((resolve, reject) => {
            execFile(command, args, { cwd, env, timeout, maxBuffer: 10 * 1024 * 1024 }, (error, _stdout, stderr) => {
                if (error == null) {
                    resolve();
                }
                else if (error.killed) {
                    reject(new Error(command + " took longer than " + (timeout / 1000) + "s"));
                }
                else {
                    // the end of the output contains the actual error
                    reject(new Error(command + " failed: " + (stderr.trim().slice(-1000) || error.message)));
                }
            });
        });
    }
}
