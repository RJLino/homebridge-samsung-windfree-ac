import { Characteristic, Service, PlatformAccessory, CharacteristicValue } from 'homebridge';

import { HomebridgePlatform } from './platform';
import { AcBackend } from './acBackend';

enum AirConditionerMode {
  Auto = 'auto',
  Cool = 'cool',
  Dry = 'dry',
  Heat = 'heat',
  Wind = 'wind'
}

enum SwitchState {
  On = 'on',
  Off = 'off'
}

enum TemperatureUnit {
  Celsius = 'C',
  Farenheit = 'F'
}

enum AirConditionerOptionalMode {
  WindFree = 'windFree',
  Quiet = 'quiet',
  Off = 'off'
}

// OCF display-light option strings, sent via the `execute` capability.
// Careful: Samsung names it backwards. 'Light_Off' turns the display ON and 'Light_On'
// turns it OFF (confirmed on the unit).
enum DisplayLight {
  On = 'Light_Off',
  Off = 'Light_On'
}

// airConditionerFanMode values
enum FanMode {
  Auto = 'auto',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  Turbo = 'turbo'
}

// fanOscillationMode values
enum OscillationMode {
  Fixed = 'fixed',
  All = 'all',
  Vertical = 'vertical',
  Horizontal = 'horizontal'
}

type CharacteristicName =
  'TemperatureDisplayUnits' | 'CurrentHeatingCoolingState' | 'TargetHeatingCoolingState' | 'CurrentTemperature' |
  'TargetTemperature' | 'CurrentRelativeHumidity' | 'On' | 'Active' | 'CurrentFanState' | 'TargetFanState' |
  'RotationSpeed' | 'SwingMode';
type Getter = () => CharacteristicValue | Promise<CharacteristicValue>;

export class AirConditionerPlatformAccessory {
  private service: Service;

  private temperatureUnit: TemperatureUnit = TemperatureUnit.Celsius;

  // Over SmartThings these ACs do not report the display (samsungce.airConditionerLighting is
  // missing and execute.data comes back null), so remember the last command and assume it starts lit.
  private displayOn = true;

  // Characteristics to push to HomeKit when the AC changes on its own.
  private readonly liveCharacteristics: { characteristic: Characteristic; getter: Getter }[] = [];
  private refreshTimer: NodeJS.Timeout | null = null;

  private readonly deviceId: string;

  public static readonly supportedCapabilities =
    [
      'switch',
      'airConditionerMode',
      'thermostatCoolingSetpoint',
    ];

  constructor(
    private readonly platform: HomebridgePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly backend: AcBackend,
  ) {

    this.deviceId = accessory.context.device.deviceId;

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(this.platform.Characteristic.Model, 'WindFree')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, '1.0.0');

    this.service =
      this.accessory.getService(this.platform.Service.Thermostat) ||
      this.accessory.addService(this.platform.Service.Thermostat);

    this.nameService(this.service, accessory.context.device.label);
    this.service.setPrimaryService(true);

    this.live(this.service, 'TemperatureDisplayUnits', this.handleTemperatureDisplayUnitsGet.bind(this));
    this.live(this.service, 'CurrentHeatingCoolingState', this.handleCurrentHeatingCoolingStateGet.bind(this));
    this.live(this.service, 'TargetHeatingCoolingState', this.handleTargetHeatingCoolingStateGet.bind(this))
      .onSet(this.handleTargetHeatingCoolingStateSet.bind(this));

    this.live(this.service, 'CurrentTemperature', this.handleCurrentTemperatureGet.bind(this));
    this.live(this.service, 'TargetTemperature', this.handleTargetTemperatureGet.bind(this))
      .onSet(this.handleTargetTemperatureSet.bind(this));

    // Humidity is an optional characteristic of the Thermostat itself, always exposed.
    this.live(this.service, 'CurrentRelativeHumidity', this.handleCurrentRelativeHumidityGet.bind(this));

    this.setupWindFreeSwitch();
    this.setupQuietSwitch();
    this.setupDisplaySwitch();
    this.setupFanService();
    this.setupSwingDirectionSwitches();
    this.setupAutoCleanSwitch();
    // Older versions had an auto-clean progress service; drop it if it is still in the cache.
    this.removeServiceByName('Auto Clean Progress');

    this.backend.onChange?.(() => this.scheduleRefresh());
  }

  // ─── Live updates ────────────────────────────────────────────────────────────

  private live(service: Service, name: CharacteristicName, getter: Getter): Characteristic {
    const characteristic = service.getCharacteristic(this.platform.Characteristic[name]);
    this.liveCharacteristics.push({ characteristic, getter });
    return characteristic.onGet(getter);
  }

  // One change on the AC usually arrives as several messages.
  private scheduleRefresh(): void {
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = null;
      this.refresh();
    }, 200);
  }

  private async refresh(): Promise<void> {
    for (const { characteristic, getter } of this.liveCharacteristics) {
      try {
        characteristic.updateValue(await getter());
      } catch (error) {
        // Marks the tile as "No Response" until the AC is back.
        characteristic.updateValue(error as Error);
      }
    }
  }

  // ─── Setup dos servicos opcionais (add/remove conforme config) ───────────────

  private setupWindFreeSwitch(): void {
    this.platform.log.debug('Optional WindFree Switch: ', this.platform.config.OptionalWindFreeSwitch);
    if (this.platform.config.OptionalWindFreeSwitch) {
      this.platform.log.debug('Adding WindFree Switch');

      const windFreeSwitchService =
      this.accessory.getService('WindFree') ||
      this.accessory.addService(this.platform.Service.Switch, 'WindFree', `windfree-${this.deviceId}`);

      this.nameService(windFreeSwitchService, 'WindFree');

      this.live(windFreeSwitchService, 'On', this.handleWindFreeSwitchGet.bind(this))
        .onSet(this.handleWindFreeSwitchSet.bind(this));
    } else {
      this.removeServiceByName('WindFree');
    }
  }

  private setupQuietSwitch(): void {
    if (this.platform.config.OptionalQuietSwitch) {
      const quietSwitchService =
      this.accessory.getService('Quiet') ||
      this.accessory.addService(this.platform.Service.Switch, 'Quiet', `quiet-${this.deviceId}`);

      this.nameService(quietSwitchService, 'Quiet');

      this.live(quietSwitchService, 'On', this.handleQuietSwitchGet.bind(this))
        .onSet(this.handleQuietSwitchSet.bind(this));
    } else {
      this.removeServiceByName('Quiet');
    }
  }

  private setupDisplaySwitch(): void {
    this.platform.log.debug('Optional Display Switch: ', this.platform.config.OptionalDisplaySwitch);
    if (this.platform.config.OptionalDisplaySwitch) {
      this.platform.log.debug('Adding Display Switch');

      const displaySwitchService =
      this.accessory.getService('Display') ||
      this.accessory.addService(this.platform.Service.Switch, 'Display', `display-${this.deviceId}`);

      this.nameService(displaySwitchService, 'Display');

      this.live(displaySwitchService, 'On', this.handleDisplaySwitchGet.bind(this))
        .onSet(this.handleDisplaySwitchSet.bind(this));
    } else {
      this.removeServiceByName('Display');
    }
  }

  private setupFanService(): void {
    // Ligado por omissao (opt-out): controlo de velocidade + oscilacao (swing).
    const enabled = this.platform.config.OptionalFanControl !== false;
    this.platform.log.debug('Optional Fan Control: ', enabled);
    if (!enabled) {
      this.removeServiceByName('Fan');
      return;
    }

    this.platform.log.debug('Adding Fan Service');

    const fanService =
      this.accessory.getService('Fan') ||
      this.accessory.addService(this.platform.Service.Fanv2, 'Fan', `fan-${this.deviceId}`);

    this.nameService(fanService, 'Fan');

    this.live(fanService, 'Active', this.handleFanActiveGet.bind(this))
      .onSet(this.handleFanActiveSet.bind(this));

    this.live(fanService, 'CurrentFanState', this.handleCurrentFanStateGet.bind(this));
    this.live(fanService, 'TargetFanState', this.handleTargetFanStateGet.bind(this))
      .onSet(this.handleTargetFanStateSet.bind(this));

    this.live(fanService, 'RotationSpeed', this.handleRotationSpeedGet.bind(this))
      .setProps({ minValue: 0, maxValue: 100, minStep: 25 })
      .onSet(this.handleRotationSpeedSet.bind(this));

    this.live(fanService, 'SwingMode', this.handleSwingModeGet.bind(this))
      .onSet(this.handleSwingModeSet.bind(this));
  }

  private setupSwingDirectionSwitches(): void {
    // Switches extra para as direcoes especificas de oscilacao (vertical/horizontal).
    const enabled = this.platform.config.OptionalSwingDirectionSwitches !== false;
    this.platform.log.debug('Optional Swing Direction Switches: ', enabled);

    if (enabled) {
      this.setupOscillationSwitch('Swing Vertical', `swing-vertical-${this.deviceId}`, OscillationMode.Vertical);
      this.setupOscillationSwitch('Swing Horizontal', `swing-horizontal-${this.deviceId}`, OscillationMode.Horizontal);
    } else {
      this.removeServiceByName('Swing Vertical');
      this.removeServiceByName('Swing Horizontal');
    }
  }

  private setupOscillationSwitch(name: string, subtype: string, mode: OscillationMode): void {
    const service =
      this.accessory.getService(name) ||
      this.accessory.addService(this.platform.Service.Switch, name, subtype);

    this.nameService(service, name);

    this.live(service, 'On', async () => (await this.getOscillationMode()) === mode)
      .onSet(async (value) => {
        await this.setOscillationMode(value ? mode : OscillationMode.Fixed);
      });
  }

  private setupAutoCleanSwitch(): void {
    const enabled = this.platform.config.OptionalAutoCleanSwitch !== false;
    this.platform.log.debug('Optional Auto Clean Switch: ', enabled);
    if (enabled) {
      const service =
        this.accessory.getService('Auto Clean') ||
        this.accessory.addService(this.platform.Service.Switch, 'Auto Clean', `autoclean-${this.deviceId}`);

      this.nameService(service, 'Auto Clean');

      this.live(service, 'On', this.handleAutoCleanGet.bind(this))
        .onSet(this.handleAutoCleanSet.bind(this));
    } else {
      this.removeServiceByName('Auto Clean');
    }
  }

  private removeServiceByName(name: string): void {
    const service = this.accessory.getService(name);
    if (service) {
      this.platform.log.debug('Removing service:', name);
      this.accessory.removeService(service);
    }
  }

  // O Apple Home ignora o caracteristico Name em servicos secundarios e mostra o nome do
  // acessorio. Definir ConfiguredName faz com que cada tile apareca com o seu proprio nome.
  private nameService(service: Service, name: string): void {
    const { Characteristic } = this.platform;
    service.setCharacteristic(Characteristic.Name, name);
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    service.setCharacteristic(Characteristic.ConfiguredName, name);
  }

  // ─── WindFree ────────────────────────────────────────────────────────────────

  private async handleWindFreeSwitchGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET WindFreeSwitch');

    const deviceStatus = await this.getDeviceStatus();
    const windFreeSwitchStatus = deviceStatus['custom.airConditionerOptionalMode'].acOptionalMode.value as AirConditionerOptionalMode;
    const airConditionerMode = deviceStatus.airConditionerMode.airConditionerMode.value as AirConditionerMode;

    if (airConditionerMode === AirConditionerMode.Auto) {
      this.platform.log.debug('WindFreeSwitch is not supported in Auto mode');
      return false;
    }

    return windFreeSwitchStatus === AirConditionerOptionalMode.WindFree;
  }

  private async handleWindFreeSwitchSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET WindFreeSwitch:', value);

    // A scene sets the mode and WindFree together: judge WindFree by the new mode.
    await this.backend.settled?.();
    const deviceStatus = await this.getDeviceStatus();
    const airConditionerMode = deviceStatus.airConditionerMode.airConditionerMode.value as AirConditionerMode;

    if (airConditionerMode === AirConditionerMode.Auto) {
      this.platform.log.debug('WindFreeSwitch is not supported in Auto mode');
      return;
    }

    await this.backend.execute([{
      capability: 'custom.airConditionerOptionalMode',
      command: 'setAcOptionalMode',
      arguments: value ? [AirConditionerOptionalMode.WindFree] : [AirConditionerOptionalMode.Off],
    }]);
  }

  // ─── Quiet ───────────────────────────────────────────────────────────────────
  // Another optional mode: turning Quiet on replaces WindFree, and either switch off clears both.

  private async handleQuietSwitchGet(): Promise<CharacteristicValue> {
    const deviceStatus = await this.getDeviceStatus();
    return deviceStatus['custom.airConditionerOptionalMode']?.acOptionalMode?.value === AirConditionerOptionalMode.Quiet;
  }

  private async handleQuietSwitchSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET QuietSwitch:', value);
    await this.backend.execute([{
      capability: 'custom.airConditionerOptionalMode',
      command: 'setAcOptionalMode',
      arguments: value ? [AirConditionerOptionalMode.Quiet] : [AirConditionerOptionalMode.Off],
    }]);
  }

  // ─── Display ────────────────────────────────────────────────────────

  private async handleDisplaySwitchGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET DisplaySwitch');
    const deviceStatus = await this.getDeviceStatus();
    const lighting = deviceStatus['samsungce.airConditionerLighting']?.lighting?.value;
    return lighting === undefined ? this.displayOn : lighting === SwitchState.On;
  }

  private async handleDisplaySwitchSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET DisplaySwitch:', value);

    const on = value as boolean;
    await this.backend.execute([{
      capability: 'execute',
      command: 'execute',
      arguments: ['mode/vs/0', {
        'x.com.samsung.da.options': [on ? DisplayLight.On : DisplayLight.Off],
      }],
    }]);
    this.displayOn = on;
  }

  // ─── Temperatura / modo (Thermostat) ───────────────────────────────────────────

  private handleTemperatureDisplayUnitsGet(): CharacteristicValue {
    this.platform.log.debug('Triggered GET TemperatureDisplayUnits');

    return this.temperatureUnit === TemperatureUnit.Celsius
      ? this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS
      : this.platform.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
  }

  private async handleCurrentHeatingCoolingStateGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET CurrentHeatingCoolingState');

    const deviceStatus = await this.getDeviceStatus();
    const currentHeatingCoolingState = this.platform.Characteristic.CurrentHeatingCoolingState;
    const airConditionerSwitchStatus = deviceStatus.switch.switch.value as SwitchState;
    const airConditionerMode = deviceStatus.airConditionerMode.airConditionerMode.value as AirConditionerMode;
    const coolingSetpoint = deviceStatus.thermostatCoolingSetpoint.coolingSetpoint.value as number;
    const temperature = deviceStatus.temperatureMeasurement.temperature.value as number;

    this.platform.log.debug('CurrentHeatingCoolingState:', airConditionerMode);

    if (airConditionerSwitchStatus === SwitchState.Off) {
      return currentHeatingCoolingState.OFF;
    } else if (airConditionerMode === AirConditionerMode.Cool) {
      return currentHeatingCoolingState.COOL;
    } else if (airConditionerMode === AirConditionerMode.Auto) {
      return temperature > coolingSetpoint ? currentHeatingCoolingState.COOL : currentHeatingCoolingState.HEAT;
    } else if (airConditionerMode === AirConditionerMode.Heat) {
      return currentHeatingCoolingState.HEAT;
    } else {
      return currentHeatingCoolingState.OFF;
    }
  }

  private async handleTargetHeatingCoolingStateGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET TargetHeatingCoolingState');

    const deviceStatus = await this.getDeviceStatus();
    const airConditionerSwitchStatus = deviceStatus.switch.switch.value as SwitchState;
    const targetHeatingCoolingState = this.platform.Characteristic.TargetHeatingCoolingState;
    const airConditionerMode = deviceStatus.airConditionerMode.airConditionerMode.value as AirConditionerMode;

    this.platform.log.debug('TargetHeatingCoolingState:', airConditionerMode);

    if (airConditionerSwitchStatus === SwitchState.Off) {
      return targetHeatingCoolingState.OFF;
    } else if (airConditionerMode === AirConditionerMode.Cool) {
      return targetHeatingCoolingState.COOL;
    } else if (airConditionerMode === AirConditionerMode.Auto) {
      return targetHeatingCoolingState.AUTO;
    } else if (airConditionerMode === AirConditionerMode.Heat) {
      return targetHeatingCoolingState.HEAT;
    } else {
      return targetHeatingCoolingState.OFF;
    }
  }

  private async handleTargetHeatingCoolingStateSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET TargetHeatingCoolingState:', value);

    const TargetHeatingCoolingState = this.platform.Characteristic.TargetHeatingCoolingState;

    this.platform.log.debug('TargetHeatingCoolingState:', TargetHeatingCoolingState);

    const targetHeatingCoolingStateToAirConditionerMode = () => {
      switch (value) {
        case TargetHeatingCoolingState.AUTO:
          return AirConditionerMode.Auto;
        case TargetHeatingCoolingState.COOL:
          return AirConditionerMode.Cool;
        case TargetHeatingCoolingState.HEAT:
          return AirConditionerMode.Heat;
        default:
          return undefined;
      }
    };

    const airConditionerMode = targetHeatingCoolingStateToAirConditionerMode();

    const commands = airConditionerMode ? [
      {
        capability: 'switch',
        command: SwitchState.On,
      },
      {
        capability: 'airConditionerMode',
        command: 'setAirConditionerMode',
        arguments: [airConditionerMode],
      },
    ] : [
      {
        capability: 'switch',
        command: SwitchState.Off,
      },
    ];

    await this.backend.execute(commands);
  }

  private async handleCurrentTemperatureGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET CurrentTemperature');

    const deviceStatus = await this.getDeviceStatus();
    const temperature = deviceStatus.temperatureMeasurement.temperature.value;

    return temperature as CharacteristicValue;
  }

  private async handleTargetTemperatureGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET TargetTemperature');

    const deviceStatus = await this.getDeviceStatus();
    const temperature = deviceStatus.thermostatCoolingSetpoint.coolingSetpoint.value;

    return temperature as CharacteristicValue;
  }

  private async handleTargetTemperatureSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET TargetTemperature:', value);

    await this.backend.execute([{
      capability: 'thermostatCoolingSetpoint',
      command: 'setCoolingSetpoint',
      arguments: [value as number],
    }]);
  }

  // ─── Humidade ──────────────────────────────────────────────────────────────────

  private async handleCurrentRelativeHumidityGet(): Promise<CharacteristicValue> {
    this.platform.log.debug('Triggered GET CurrentRelativeHumidity');

    const deviceStatus = await this.getDeviceStatus();
    const humidity = deviceStatus['relativeHumidityMeasurement']?.humidity?.value;

    return typeof humidity === 'number' ? humidity : 0;
  }

  // ─── Ventoinha: velocidade + estado (Fanv2) ────────────────────────────────────

  private async handleFanActiveGet(): Promise<CharacteristicValue> {
    const deviceStatus = await this.getDeviceStatus();
    const on = deviceStatus.switch.switch.value === SwitchState.On;
    return on ? this.platform.Characteristic.Active.ACTIVE : this.platform.Characteristic.Active.INACTIVE;
  }

  private async handleFanActiveSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET Fan Active:', value);
    const on = value === this.platform.Characteristic.Active.ACTIVE;
    await this.backend.execute([{
      capability: 'switch',
      command: on ? SwitchState.On : SwitchState.Off,
    }]);
  }

  private async handleCurrentFanStateGet(): Promise<CharacteristicValue> {
    const CurrentFanState = this.platform.Characteristic.CurrentFanState;
    const deviceStatus = await this.getDeviceStatus();
    const on = deviceStatus.switch.switch.value === SwitchState.On;
    return on ? CurrentFanState.BLOWING_AIR : CurrentFanState.INACTIVE;
  }

  private async handleTargetFanStateGet(): Promise<CharacteristicValue> {
    const TargetFanState = this.platform.Characteristic.TargetFanState;
    const fanMode = await this.getFanMode();
    return fanMode === FanMode.Auto ? TargetFanState.AUTO : TargetFanState.MANUAL;
  }

  private async handleTargetFanStateSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET TargetFanState:', value);
    const auto = value === this.platform.Characteristic.TargetFanState.AUTO;

    if (auto) {
      await this.setFanMode(FanMode.Auto);
    } else {
      // Manual: se estava em auto, arranca num valor sensato (medium).
      const current = await this.getFanMode();
      if (current === FanMode.Auto) {
        await this.setFanMode(FanMode.Medium);
      }
    }
  }

  private async handleRotationSpeedGet(): Promise<CharacteristicValue> {
    const fanMode = await this.getFanMode();
    return this.fanModeToPercent(fanMode);
  }

  private async handleRotationSpeedSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET RotationSpeed:', value);
    const percent = value as number;
    if (percent <= 0) {
      // Slider a zero: desligar o AC.
      await this.backend.execute([{ capability: 'switch', command: SwitchState.Off }]);
      return;
    }
    await this.setFanMode(this.percentToFanMode(percent));
  }

  private fanModeToPercent(fanMode: FanMode): number {
    switch (fanMode) {
      case FanMode.Low: return 25;
      case FanMode.Medium: return 50;
      case FanMode.High: return 75;
      case FanMode.Turbo: return 100;
      case FanMode.Auto:
      default: return 50; // auto nao tem velocidade fixa; TargetFanState indica o modo auto
    }
  }

  private percentToFanMode(percent: number): FanMode {
    if (percent <= 25) {
      return FanMode.Low;
    }
    if (percent <= 50) {
      return FanMode.Medium;
    }
    if (percent <= 75) {
      return FanMode.High;
    }
    return FanMode.Turbo;
  }

  private async getFanMode(): Promise<FanMode> {
    const deviceStatus = await this.getDeviceStatus();
    return (deviceStatus['airConditionerFanMode']?.fanMode?.value as FanMode) ?? FanMode.Auto;
  }

  private async setFanMode(mode: FanMode) {
    await this.backend.execute([{
      capability: 'airConditionerFanMode',
      command: 'setFanMode',
      arguments: [mode],
    }]);
  }

  // ─── Oscilacao (swing) ──────────────────────────────────────────────────────────

  private async handleSwingModeGet(): Promise<CharacteristicValue> {
    const SwingMode = this.platform.Characteristic.SwingMode;
    const mode = await this.getOscillationMode();
    return mode === OscillationMode.Fixed ? SwingMode.SWING_DISABLED : SwingMode.SWING_ENABLED;
  }

  private async handleSwingModeSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET SwingMode:', value);
    const enabled = value === this.platform.Characteristic.SwingMode.SWING_ENABLED;
    await this.setOscillationMode(enabled ? OscillationMode.All : OscillationMode.Fixed);
  }

  private async getOscillationMode(): Promise<OscillationMode> {
    const deviceStatus = await this.getDeviceStatus();
    return (deviceStatus['fanOscillationMode']?.fanOscillationMode?.value as OscillationMode) ?? OscillationMode.Fixed;
  }

  private async setOscillationMode(mode: OscillationMode) {
    await this.backend.execute([{
      capability: 'fanOscillationMode',
      command: 'setFanOscillationMode',
      arguments: [mode],
    }]);
  }

  // ─── Auto-limpeza ────────────────────────────────────────────────────────────────

  private async handleAutoCleanGet(): Promise<CharacteristicValue> {
    const deviceStatus = await this.getDeviceStatus();
    const mode = deviceStatus['custom.autoCleaningMode']?.autoCleaningMode?.value;
    return mode === SwitchState.On;
  }

  private async handleAutoCleanSet(value: CharacteristicValue) {
    this.platform.log.debug('Triggered SET Auto Clean:', value);
    await this.backend.execute([{
      capability: 'custom.autoCleaningMode',
      command: 'setAutoCleaningMode',
      arguments: [value ? SwitchState.On : SwitchState.Off],
    }]);
  }

  private getDeviceStatus() {
    return this.backend.getStatus();
  }
}
