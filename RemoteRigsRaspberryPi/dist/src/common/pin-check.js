import fs from 'fs';
import Debug from './debug.js';
import { PinMode, PinPullUpDown } from '../models/models.js';
/**
 * Checks whether something on this Pi can prevent the pins of the rig model from working
 * (serial console, SPI, I2C, a HAT, ...) and logs a warning for it. It never disables a pin.
 *
 * The kernel is asked which driver has claimed a pin (debugfs, needs root like pigpio does), not which function the pin
 * has right now: pigpio changes the function without asking, so after a restart that would hide the conflict.
 */
export default class PinCheck {
    static { this.PinctrlFolder = "/sys/kernel/debug/pinctrl"; }
    static { this.GpioFile = "/sys/kernel/debug/gpio"; }
    static { this.ConsoleFile = "/sys/class/tty/console/active"; }
    // the controller of the 40-pin header: Pi 1-3 and Zero / Pi 4 / Pi 5
    static { this.HeaderController = /pinctrl-(bcm2835|bcm2711|rp1)\b/; }
    static { this.MaxHeaderGpio = 27; }
    /** Call this before the pins are created. */
    static Check(components) {
        try {
            var users = new Map();
            PinCheck.CollectPins(components, (component, pin) => {
                var gpio = pin.componentMicroControllerPin?.gpio;
                if (gpio != undefined) {
                    users.set(gpio, [...(users.get(gpio) ?? []), "'" + component.name + "' pin '" + pin.componentDefinitionMicroControllerPinName + "'"]);
                    if ((gpio == 2 || gpio == 3) && pin.pinMode == PinMode.INPUT && pin.pinPullUpDown == PinPullUpDown.PUD_DOWN) {
                        PinCheck.Warn(gpio, users.get(gpio), "this pin has a fixed pull-up resistor on the board, PUD_DOWN does not work");
                    }
                }
            });
            if (users.size == 0) {
                return;
            }
            var claims = PinCheck.ReadClaims();
            var consoles = PinCheck.ReadFile(PinCheck.ConsoleFile) ?? "";
            for (const [gpio, names] of users) {
                if (gpio > PinCheck.MaxHeaderGpio) {
                    PinCheck.Warn(gpio, names, "this GPIO is not on the 40-pin header, the Pi can use it internally");
                }
                if (gpio == 0 || gpio == 1) {
                    PinCheck.Warn(gpio, names, "this pin is reserved for the HAT EEPROM and is used by the Pi during boot");
                }
                if (names.length > 1) {
                    PinCheck.Warn(gpio, names, "this GPIO is used by " + names.length + " pins of this rig model");
                }
                var claim = claims?.get(gpio);
                if (claim != undefined) {
                    PinCheck.Warn(gpio, names, "in use by " + PinCheck.Explain(claim, consoles));
                }
            }
            if (claims == null) {
                Debug.Warning(PinCheck.GetName(), "can't check whether pins are in use by SPI, I2C, UART or a HAT (" + PinCheck.PinctrlFolder + " is not readable)");
            }
        }
        catch (ex) {
            // only a check: the rig has to start anyway
            Debug.Warning(PinCheck.GetName(), "pin check failed: " + ex);
        }
    }
    static CollectPins(components, action) {
        for (const component of components) {
            for (const pin of component.pins) {
                action(component, pin);
            }
            PinCheck.CollectPins(component.children, action);
        }
    }
    // gpio -> the driver that has claimed it, null when the kernel can't be asked
    static ReadClaims() {
        var folder;
        try {
            folder = fs.readdirSync(PinCheck.PinctrlFolder).find(name => PinCheck.HeaderController.test(name));
        }
        catch {
            return null;
        }
        var pinmux = folder == undefined ? null : PinCheck.ReadFile(PinCheck.PinctrlFolder + "/" + folder + "/pinmux-pins");
        if (pinmux == null) {
            return null;
        }
        var claims = PinCheck.ParseGpioConsumers(PinCheck.ReadFile(PinCheck.GpioFile) ?? "");
        // the driver of the pin function says more than the consumer name, so it wins
        for (const [gpio, owner] of PinCheck.ParsePinmux(pinmux)) {
            claims.set(gpio, owner);
        }
        return claims;
    }
    /**
     * pinmux-pins:
     *   pin 4 (gpio4): (MUX UNCLAIMED) (GPIO UNCLAIMED)
     *   pin 14 (gpio14): fe215040.serial (GPIO UNCLAIMED) function alt5 group gpio14
     * or, depending on the kernel:
     *   pin 4 (gpio4): UNCLAIMED
     *   pin 14 (gpio14): device fe215040.serial function alt5 group gpio14
     */
    static ParsePinmux(output) {
        var claims = new Map();
        for (const line of output.split("\n")) {
            const match = /^pin (\d+) \([^)]*\): (?:device )?(\S+)/.exec(line);
            // "GPIO ...": claimed as a normal GPIO, its consumer is in the gpio file; "xxx.gpio": the controller itself
            if (match && !match[2].startsWith("(") && match[2] != "UNCLAIMED" && match[2] != "GPIO" && !match[2].endsWith(".gpio")) {
                claims.set(parseInt(match[1]), match[2]);
            }
        }
        return claims;
    }
    /**
     * /sys/kernel/debug/gpio (the numbers start at the base of the chip):
     *   gpiochip0: GPIOs 512-569, parent: platform/fe200000.gpio, pinctrl-bcm2711:
     *    gpio-516 (GPIO4               |onewire@4           ) out hi
     */
    static ParseGpioConsumers(output) {
        var claims = new Map();
        var base = null;
        for (const line of output.split("\n")) {
            if (line.startsWith("gpiochip")) {
                base = PinCheck.HeaderController.test(line) ? parseInt(/GPIOs (\d+)-/.exec(line)?.[1] ?? "0") : null;
                continue;
            }
            const match = /^\s*gpio-(\d+)\s*\([^|)]*\|([^)]*)\)/.exec(line);
            if (match && base != null && match[2].trim() != "") {
                claims.set(parseInt(match[1]) - base, match[2].trim());
            }
        }
        return claims;
    }
    static Explain(claim, consoles) {
        if (/serial|uart/i.test(claim)) {
            return /tty(S|AMA)\d+/.test(consoles)
                ? "the serial port (" + claim + ") and the serial console is on, turn both off with raspi-config"
                : "the serial port (" + claim + "), turn it off with raspi-config";
        }
        if (/spi/i.test(claim)) {
            return "SPI (" + claim + "), turn it off with raspi-config or remove its dtoverlay from config.txt";
        }
        if (/i2c/i.test(claim)) {
            return "I2C (" + claim + "), turn it off with raspi-config or remove its dtoverlay from config.txt";
        }
        if (/i2s/i.test(claim)) {
            return "I2S audio (" + claim + "), remove its dtparam or dtoverlay from config.txt";
        }
        if (/onewire|w1/i.test(claim)) {
            return "1-Wire (" + claim + "), turn it off with raspi-config";
        }
        return "'" + claim + "', check the dtoverlay lines in config.txt and the connected HATs";
    }
    static Warn(gpio, names, message) {
        Debug.Warning(PinCheck.GetName(), "GPIO " + gpio + " (" + names.join(", ") + ") may not work: " + message);
    }
    static ReadFile(path) {
        try {
            return fs.readFileSync(path, "utf8");
        }
        catch {
            return null;
        }
    }
    static GetName() {
        return "pin check";
    }
}
//# sourceMappingURL=pin-check.js.map