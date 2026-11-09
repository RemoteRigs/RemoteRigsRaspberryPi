import { Gpio } from 'pigpio';
import { PinMode, PinPullUpDown } from '../../models/models.js';
import Debug from '../../common/debug.js';
/**
 * Wrapper around a pigpio Gpio.
 *
 * Code blocks only get this wrapper, never the Gpio itself: the Gpio is stored in a
 * module-scoped WeakMap, so it is not reachable through any property of the Pin at runtime.
 *
 * When no GPIO is configured the pin is a "null pin": every call logs a warning and
 * reads return 0, so a missing pin never crashes the rig.
 *
 * API for code blocks:
 *   Read(): number                      digital read (0/1)
 *   Write(value)                        digital write (0/1 or false/true), OUTPUT pins only
 *   PwmWrite(dutyCycle)                 software PWM, 0..PwmRange (default 255), OUTPUT pins only
 *   SetPwmRange(range) / GetPwmRange()
 *   SetPwmFrequency(hz) / GetPwmFrequency()
 *   GetPwmDutyCycle()
 *   HardwarePwmWrite(frequency, dutyCycle)  dutyCycle 0..1000000, OUTPUT pins only
 *   ServoWrite(pulseWidth)              0 (off) or 500..2500 us, OUTPUT pins only
 *   GetServoPulseWidth()
 *   IsNull(): boolean                   true when no GPIO is configured
 *   GetGpio(): number | undefined       the configured GPIO number
 */
// Pin -> Gpio. Module scoped on purpose: code blocks can't reach it.
const gpios = new WeakMap();
export default class Pin {
    constructor(component, pin) {
        this.lastWarning = {};
        this.component = component;
        this.microcontrollerpin = pin;
        var gpioNumber = this.microcontrollerpin.componentMicroControllerPin?.gpio;
        if (gpioNumber == undefined) {
            Debug.Warning(this.GetName(), "no GPIO configured, pin is disabled (null pin)");
            return;
        }
        try {
            if (this.microcontrollerpin.pinMode == PinMode.INPUT) {
                var pinPullUpDown = Gpio.PUD_OFF;
                if (this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_UP) {
                    pinPullUpDown = Gpio.PUD_UP;
                }
                else if (this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_DOWN) {
                    pinPullUpDown = Gpio.PUD_DOWN;
                }
                var inputGpio = new Gpio(gpioNumber, {
                    mode: Gpio.INPUT,
                    pullUpDown: pinPullUpDown,
                    alert: this.microcontrollerpin.codeBlock != undefined
                });
                if (this.microcontrollerpin.codeBlock != undefined) {
                    inputGpio.on('alert', (level, tick) => {
                        if (this.microcontrollerpin.codeBlock != undefined) {
                            this.component.PinAlert(this.microcontrollerpin.codeBlock, level, tick);
                        }
                    });
                }
                gpios.set(this, inputGpio);
            }
            else {
                gpios.set(this, new Gpio(gpioNumber, {
                    mode: Gpio.OUTPUT
                }));
            }
        }
        catch (ex) {
            gpios.delete(this);
            Debug.Warning(this.GetName(), "failed to initialize GPIO " + gpioNumber + ", pin is disabled (null pin): " + ex);
        }
    }
    // ---------- API for code blocks ----------
    IsNull() {
        return !gpios.has(this);
    }
    GetGpio() {
        return this.microcontrollerpin.componentMicroControllerPin?.gpio;
    }
    IsOutput() {
        return this.microcontrollerpin.pinMode == PinMode.OUTPUT;
    }
    GetEnablePullUp() {
        return this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_UP;
    }
    Read() {
        return this.Call("Read", [], false, (gpio) => gpio.digitalRead());
    }
    Write(value) {
        var level = (value === true || value === 1) ? 1 : 0;
        if (value !== 0 && value !== 1 && value !== true && value !== false) {
            this.WarnThrottled("Write", "Write(" + value + ") invalid value, use 0/1 or false/true");
            return;
        }
        this.Call("Write", [value], true, (gpio) => { gpio.digitalWrite(level); return 0; });
    }
    PwmWrite(dutyCycle) {
        this.Call("PwmWrite", [dutyCycle], true, (gpio) => { gpio.pwmWrite(Math.round(dutyCycle)); return 0; });
    }
    SetPwmRange(range) {
        this.Call("SetPwmRange", [range], true, (gpio) => { gpio.pwmRange(Math.round(range)); return 0; });
    }
    GetPwmRange() {
        return this.Call("GetPwmRange", [], false, (gpio) => gpio.getPwmRange());
    }
    SetPwmFrequency(frequency) {
        this.Call("SetPwmFrequency", [frequency], true, (gpio) => { gpio.pwmFrequency(Math.round(frequency)); return 0; });
    }
    GetPwmFrequency() {
        return this.Call("GetPwmFrequency", [], false, (gpio) => gpio.getPwmFrequency());
    }
    GetPwmDutyCycle() {
        return this.Call("GetPwmDutyCycle", [], false, (gpio) => gpio.getPwmDutyCycle());
    }
    HardwarePwmWrite(frequency, dutyCycle) {
        this.Call("HardwarePwmWrite", [frequency, dutyCycle], true, (gpio) => { gpio.hardwarePwmWrite(Math.round(frequency), Math.round(dutyCycle)); return 0; });
    }
    ServoWrite(pulseWidth) {
        this.Call("ServoWrite", [pulseWidth], true, (gpio) => { gpio.servoWrite(Math.round(pulseWidth)); return 0; });
    }
    GetServoPulseWidth() {
        return this.Call("GetServoPulseWidth", [], false, (gpio) => gpio.getServoPulseWidth());
    }
    // ---------- internals ----------
    Call(method, args, requiresOutput, action) {
        var gpio = gpios.get(this);
        if (gpio == undefined) {
            this.WarnThrottled(method, method + "(" + args.join(", ") + ") ignored, no GPIO configured (returns 0)");
            return 0;
        }
        if (requiresOutput && !this.IsOutput()) {
            this.WarnThrottled(method, method + "(" + args.join(", ") + ") ignored, pin is configured as INPUT");
            return 0;
        }
        try {
            return action(gpio);
        }
        catch (ex) {
            this.WarnThrottled(method, method + "(" + args.join(", ") + ") failed: " + ex);
            return 0;
        }
    }
    // Max one warning per method per 5 seconds, so a polling loop doesn't flood the log.
    WarnThrottled(key, message) {
        var now = Date.now();
        if (this.lastWarning[key] != undefined && now - this.lastWarning[key] < 5000) {
            return;
        }
        this.lastWarning[key] = now;
        Debug.Warning(this.GetName(), message);
    }
    GetLogMessage() {
        var tMessage = this.GetName();
        tMessage += " - PinMode: '" + this.GetPinMode() + "'";
        tMessage += " - PinPullUpDown: '" + this.GetPinPullUpDownStr() + "'";
        if (gpios.has(this)) {
            tMessage += " - GPIO: '" + this.GetGpio() + "'";
        }
        else {
            tMessage += " - GPIO: none (null pin)";
        }
        return tMessage;
    }
    GetPinPullUpDownStr() {
        switch (this.microcontrollerpin.pinPullUpDown) {
            case PinPullUpDown.PUD_DOWN:
                return "PUD_DOWN";
            case PinPullUpDown.PUD_OFF:
                return "PUD_OFF";
            case PinPullUpDown.PUD_UP:
                return "PUD_UP";
        }
        return "";
    }
    GetPinMode() {
        switch (this.microcontrollerpin.pinMode) {
            case PinMode.INPUT:
                return "INPUT";
            case PinMode.OUTPUT:
                return "OUTPUT";
        }
        return "";
    }
    GetName() {
        return "pin '" + this.microcontrollerpin.componentDefinitionMicroControllerPinName + "'";
    }
}
//# sourceMappingURL=pin.js.map