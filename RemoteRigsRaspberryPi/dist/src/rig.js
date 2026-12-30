import Component from './component/component.js';
import Debug from './common/debug.js';
import SignalR from './common/signalr.js';
import PinCheck from './common/pin-check.js';
import SoftwareUpdate from './common/software-update.js';
import { StatusModel, StatusType, RigModelLoadedModel, LogSettingType } from './models/models.js';
export default class Rig {
    constructor(rigModel) {
        this.rig = rigModel;
        this.components = new Array();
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
    CreateComponents() {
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
    Init() {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].Init();
        }
        Debug.LogAlways(this.GetName(), "rig 'init' functions executed", true);
    }
    Shutdown() {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].Shutdown();
        }
    }
    SendCurrent() {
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
    ProcessKeyEvent(event) {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].ProcessKeyEvent(event);
        }
    }
    OperatorChanged(event) {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].OperatorChanged(event);
        }
    }
    PutWebRTCMessage(message) {
        for (var i = 0; i < this.components.length; i++) {
            this.components[i].PutWebRTCMessage(message);
        }
    }
    FindComponentName(components, id) {
        for (const component of components) {
            const name = component.id == id ? component.name : this.FindComponentName(component.children, id);
            if (name != undefined) {
                return name;
            }
        }
        return undefined;
    }
    GetName() {
        return "#" + this.rig.id + " " + this.rig.name;
    }
}
//# sourceMappingURL=rig.js.map