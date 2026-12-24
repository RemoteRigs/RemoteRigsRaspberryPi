import { ComponentStatusViewModel } from '../../models/models.js';
import Debug from '../../common/debug.js';
import Status from './status.js';

export default class StatusState extends Status {

    constructor(status: ComponentStatusViewModel, rig_id: number, component_id: number, component_name: string) {
        super(status, rig_id, component_id, component_name);
    }

    public SelectState(value: string): void {
        for (var i = 0; i < this.status.states.length; i++) {
            if (this.status.states[i].name == value) {
                this.UpdateStatus(this.status.states[i].id);
                return;
            }
        }

        Debug.LogAlways(this.GetName(), "UNKNOWN STATE: '" + value + "'", true);
    }

    public GetValueStr(): string {
        if (this.last_value != null) {
            for (var i = 0; i < this.status.states.length; i++) {
                if (this.status.states[i].id == this.last_value) {
                    return this.status.states[i].name;
                }
            }
        }

        return "";
    }

    public override GetLogMessage(): string {
        return super.GetLogMessage() + " - states: " + this.status.states.map(s => "#" + s.id + " '" + s.name + "'").join(", ");
    }

    protected override DescribeValue(value: number): string {
        var state = this.status.states.find(s => s.id == value);

        return state != undefined ? "'" + state.name + "' (#" + value + ")" : "unknown state #" + value;
    }
}