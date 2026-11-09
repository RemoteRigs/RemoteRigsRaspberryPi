import { Gpio } from 'pigpio';
import { PinMode, PinPullUpDown } from '../../models/models.js';
import Debug from '../../common/debug.js';
export default class Pin {
    constructor(component, pin) {
        this.pin = null;
        this.component = component;
        this.microcontrollerpin = pin;
        if (this.microcontrollerpin.componentMicroControllerPin.gpio != undefined) {
            if (this.microcontrollerpin.pinMode == PinMode.INPUT) {
                var pinPullUpDown = PinPullUpDown.PUD_OFF;
                if (this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_UP) {
                    pinPullUpDown = Gpio.PUD_UP;
                }
                else if (this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_DOWN) {
                    pinPullUpDown = Gpio.PUD_DOWN;
                }
                this.pin = new Gpio(this.microcontrollerpin.componentMicroControllerPin.gpio, {
                    mode: Gpio.INPUT,
                    pullUpDown: pinPullUpDown,
                    alert: this.microcontrollerpin.codeBlock != undefined
                });
                if (this.microcontrollerpin.codeBlock != undefined) {
                    this.pin.enableAlert();
                    this.pin.on('alert', (level, tick) => {
                        if (this.microcontrollerpin.codeBlock != undefined) {
                            this.component.PinAlert(this.microcontrollerpin.codeBlock, level, tick);
                        }
                    });
                }
            }
            else {
                this.pin = new Gpio(this.microcontrollerpin.componentMicroControllerPin.gpio, {
                    mode: Gpio.OUTPUT
                });
            }
        }
        else {
            Debug.Warning(this.GetName(), "no GPIO configured, pin is disabled (null pin)");
            this.pin = null;
        }
    }
    servoWrite(value) {
        if (this.pin == null) {
            Debug.Warning(this.GetName(), "servoWrite(" + value + ") ignored, no GPIO configured");
            return;
        }
        this.pin.servoWrite(value);
    }
    GetEnablePullUp() {
        return this.microcontrollerpin.pinPullUpDown == PinPullUpDown.PUD_UP;
    }
    Read() {
        if (this.pin == null) {
            Debug.Warning(this.GetName(), "Read() returns 0, no GPIO configured");
            return 0;
        }
        return this.pin.digitalRead();
    }
    GetLogMessage() {
        //codeBlock ?: CodeBlockViewModel | undefined;
        var tMessage = this.GetName();
        tMessage += " - PinMode: '" + this.GetPinMode() + "'";
        tMessage += " - PinPullUpDown: '" + this.GetPinPullUpDownStr() + "'";
        if (this.microcontrollerpin.componentMicroControllerPin.gpio != undefined) {
            tMessage += " - GPIO: '" + this.microcontrollerpin.componentMicroControllerPin.gpio + "'";
        }
        else {
            tMessage += " - GPIO: none (null pin)";
        }
        //if (this.microcontrollerpin.codeBlock != undefined) {
        //    tMessage += " - AlertCode: '" + this.microcontrollerpin.componentMicroControllerPin.gpio + "'";
        //}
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