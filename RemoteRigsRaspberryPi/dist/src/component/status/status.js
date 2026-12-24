import SignalR from '../../common/signalr.js';
import { StatusModel, StatusType, RigComponentStatusModel } from '../../models/models.js';
export default class Status {
    constructor(status, rig_id, component_id, component_name) {
        this.last_value = null;
        this.rig_id = rig_id;
        this.component_id = component_id;
        this.component_name = component_name;
        this.status = status;
    }
    UpdateStatus(value) {
        if (this.last_value !== value) {
            this.last_value = value;
            this.SendUpdateStatus(value);
        }
    }
    /**
     * Restore the last value stored on the server (only for statuses with 'store' enabled).
     * Does not send an update; SendCurrent() will report it to the server.
     */
    LoadStoredValue(value) {
        this.last_value = value;
    }
    IsStored() {
        return this.status.store == true;
    }
    GetStatusId() {
        return this.status.id;
    }
    SendCurrent() {
        if (this.last_value != null) {
            this.SendUpdateStatus(this.last_value);
        }
    }
    GetValue() {
        return this.last_value;
    }
    GetName() {
        return "status #" + this.status.id + " name: '" + this.status.name + "' component " + this.component_name;
    }
    GetLogMessage() {
        return "status #" + this.status.id + " '" + this.status.name + "' - type: '" + StatusType[this.status.type] + "' - stored on server: " + this.IsStored();
    }
    /** Readable text of a value for the log. */
    DescribeValue(value) {
        return String(value);
    }
    SendUpdateStatus(value) {
        if (SignalR.IsConnected()) {
            var tUpdateStatusModel = new StatusModel();
            tUpdateStatusModel.type = this.status.type;
            var tRigComponentStatusModel = new RigComponentStatusModel();
            tRigComponentStatusModel.rigId = this.rig_id;
            tRigComponentStatusModel.componentId = this.component_id;
            tRigComponentStatusModel.statusId = this.status.id;
            tRigComponentStatusModel.value = value;
            tUpdateStatusModel.value = tRigComponentStatusModel;
            SignalR.UpdateStatus(tUpdateStatusModel, "component " + this.component_name + " - status #" + this.status.id + " '" + this.status.name + "' = " + this.DescribeValue(value));
        }
    }
}
//# sourceMappingURL=status.js.map