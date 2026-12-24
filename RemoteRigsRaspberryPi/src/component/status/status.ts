import SignalR from '../../common/signalr.js';
import { ComponentStatusViewModel, StatusModel, StatusType, RigComponentStatusModel } from '../../models/models.js';


export default class Status {
    protected last_value: number | null = null;

    protected rig_id: number;
    protected component_id: number;
    protected component_name: string;
    protected status: ComponentStatusViewModel;

    constructor(status: ComponentStatusViewModel, rig_id: number, component_id: number, component_name: string) {
        this.rig_id = rig_id;
        this.component_id = component_id;
        this.component_name = component_name;
        this.status = status;
    }

    public UpdateStatus(value: number): void {
        if (this.last_value !== value) {
            this.last_value = value;
            this.SendUpdateStatus(value);
        }
    }

    /**
     * Restore the last value stored on the server (only for statuses with 'store' enabled).
     * Does not send an update; SendCurrent() will report it to the server.
     */
    public LoadStoredValue(value: number): void {
        this.last_value = value;
    }

    public IsStored(): boolean {
        return this.status.store == true;
    }

    public GetStatusId(): number {
        return this.status.id;
    }

    public SendCurrent(): void {
        if (this.last_value != null) {
            this.SendUpdateStatus(this.last_value);
        }
    }

    public GetValue(): number | null {
        return this.last_value;
    }

    public GetName(): string {
        return "status #" + this.status.id + " name: '" + this.status.name + "' component " + this.component_name;
    }

    public GetLogMessage(): string {
        return "status #" + this.status.id + " '" + this.status.name + "' - type: '" + StatusType[this.status.type] + "' - stored on server: " + this.IsStored();
    }

    /** Readable text of a value for the log. */
    protected DescribeValue(value: number): string {
        return String(value);
    }

    private SendUpdateStatus(value: number): void {
        if (SignalR.IsConnected()) {
            var tUpdateStatusModel: StatusModel = new StatusModel();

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