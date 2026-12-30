import Component from './component/component.js';
import Debug from './common/debug.js';
import SignalR from './common/signalr.js';
import PinCheck from './common/pin-check.js';
import SoftwareUpdate from './common/software-update.js';

import { RigClientViewModel, KeyEventClientModel, OperatorChangedModel, WebRTCMessage, StatusModel, StatusType, RigModelLoadedModel, ComponentViewModel, LogSettingType } from './models/models.js';

export default class Rig {

    public rig: RigClientViewModel;

    private components: Array<Component>;

    constructor(rigModel: RigClientViewModel) {
        this.rig = rigModel;
        this.components = new Array<Component>();

        for (var i = 0; i < this.rig.logSettings.length; i++) {
            var text = "logSettingType: " + Debug.GetStringValue(this.rig.logSettings[i].logSettingType);

            if (this.rig.logSettings[i].parameter1 != undefined) {
                text += " / parameter1: " + this.rig.logSettings[i].parameter1;

                if (this.rig.logSettings[i].logSettingType == LogSettingType.Component) {
                    text += " (component '" + (this.FindComponentName(this.rig.rigModelViewModel.components, this.rig.logSettings[i].parameter1) ?? "not in this rig model") + "')";
                }
            }

            Debug.LogAlways("#" + this.rig.logSettings[i].id + " log setting", text, true);
        }

        Debug.LogAlways(this.GetName(), "rig instance created & log settings loaded", true);
    }

    public CreateComponents(): void {
        Debug.LogAlways(this.GetName(), "creating components for rig (" + this.rig.rigModelViewModel.components.length + " component(s))", true);

        // before the components: creating a pin changes its function
        PinCheck.Check(this.rig.rigModelViewModel.components);

        for (var i = 0; i < this.rig.rigModelViewModel.components.length; i++) {
            try {
                this.components.push(new Component(this, this.rig.rigModelViewModel.components[i], this.rig.clientRTCConfigurationViewModel, null));
            }
            catch (ex) {
                Debug.Error(this.GetName(), "FAILED TO CREATE COMPONENT #" + this.rig.rigModelViewModel.components[i].id + " '" + this.rig.rigModelViewModel.components[i].name + "': " + ex);
            }
        }

        Debug.LogAlways(this.GetName(), "rig components created", true);
    }

    public Init(): void {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].Init();
        }

        Debug.LogAlways(this.GetName(), "rig 'init' functions executed", true);
    }

    public Shutdown(): void {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].Shutdown();
        }
    }

    public SendCurrent(): void {
        var tStatusModel = new StatusModel();

        tStatusModel.type = StatusType.RigModelLoaded;

        var tRigLoadedModel = new RigModelLoadedModel();
        tRigLoadedModel.rigId = this.rig.id;
        tRigLoadedModel.rigModelVersion = this.rig.rigModelViewModel.version;
        tRigLoadedModel.clientVersion = SoftwareUpdate.GetVersion();

        tStatusModel.value = tRigLoadedModel;

        SignalR.UpdateStatus(tStatusModel);

        for (var i = 0; i < this.components.length; i++) {
            this.components[i].SendCurrent();
        }

        Debug.LogAlways(this.GetName(), "rig current status send to server", true);
    }

    public ProcessKeyEvent(event: KeyEventClientModel): void {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].ProcessKeyEvent(event);
        }
    }

    public OperatorChanged(event: OperatorChangedModel): void {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].OperatorChanged(event);
        }
    }

    public PutWebRTCMessage(message: WebRTCMessage): void {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].PutWebRTCMessage(message);
        }
    }

    private FindComponentName(components: ComponentViewModel[], id: number | undefined): string | undefined {
        for (const component of components) {
            const name = component.id == id ? component.name : this.FindComponentName(component.children, id);

            if (name != undefined) {
                return name;
            }
        }

        return undefined;
    }

    private GetName(): string {
        return "#" + this.rig.id + " " + this.rig.name;
    }
}