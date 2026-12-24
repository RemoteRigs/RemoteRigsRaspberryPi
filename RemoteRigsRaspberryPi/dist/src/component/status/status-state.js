import Debug from '../../common/debug.js';
import Status from './status.js';
export default class StatusState extends Status {
    constructor(status, rig_id, component_id, component_name) {
        super(status, rig_id, component_id, component_name);
    }
    SelectState(value) {
        for (var i = 0; i < this.status.states.length; i++) {
            if (this.status.states[i].name == value) {
                this.UpdateStatus(this.status.states[i].id);
                return;
            }
        }
        Debug.LogAlways(this.GetName(), "UNKNOWN STATE: '" + value + "'", true);
    }
    GetValueStr() {
        if (this.last_value != null) {
            for (var i = 0; i < this.status.states.length; i++) {
                if (this.status.states[i].id == this.last_value) {
                    return this.status.states[i].name;
                }
            }
        }
        return "";
    }
    GetLogMessage() {
        return super.GetLogMessage() + " - states: " + this.status.states.map(s => "#" + s.id + " '" + s.name + "'").join(", ");
    }
    DescribeValue(value) {
        var state = this.status.states.find(s => s.id == value);
        return state != undefined ? "'" + state.name + "' (#" + value + ")" : "unknown state #" + value;
    }
}
//# sourceMappingURL=status-state.js.map