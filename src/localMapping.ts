import { Command, ComponentStatus } from '@smartthings/core-sdk';

// Translates between the SmartThings capabilities used by the accessory and the resources
// the AC itself serves on the LAN.

export type Rep = Record<string, unknown>;
export type Resources = Map<string, Rep>;
export interface LocalWrite {
  href: string;
  body: Rep;
}

const POWER = '/power/vs/0';
const MODE = '/mode/vs/0';
const TEMPERATURE = '/temperature/current/0';
const SETPOINT = '/temperature/desired/0';
const OPTIONAL_MODE = '/mode/convenient/vs/0';
const FAN = '/wind/strength/vs/0';
const DIRECTION = '/wind/direction/vs/0';
const HUMIDITY = '/humidity/vs/0';
const AUTO_CLEAN = '/option/autoclean/vs/0';

const DA = 'x.com.samsung.da.';

// SmartThings name -> code used by the AC
const MODES = { auto: 'Auto', cool: 'Cool', dry: 'Dry', heat: 'Heat', wind: 'Wind' };
// Quiet works although these ACs leave it out of their own supportedModes.
const OPTIONAL_MODES = { off: 'Off', windFree: 'Nano', windFreeSleep: 'NanoSleep', quiet: 'Quiet', speed: 'Speed', sleep: 'Sleep' };
const FAN_MODES = { auto: '0', low: '1', medium: '2', high: '3', turbo: '4' };
const DIRECTIONS = { fixed: 'Fix', all: 'All', vertical: 'Up_And_Low', horizontal: 'Left_And_Right' };
const SWITCH = { on: 'On', off: 'Off' };

function encode(codes: Record<string, string>, value: unknown): string {
  const code = codes[String(value)];
  if (code === undefined) {
    throw new Error(`The AC has no equivalent for "${value}"`);
  }
  return code;
}

function decode(codes: Record<string, string>, code: unknown): string | undefined {
  return Object.keys(codes).find(name => codes[name] === code);
}

// `modes` is a list on some resources and a plain string on others.
function mode(resources: Resources, href: string): unknown {
  const value = resources.get(href)?.[`${DA}modes`];
  return Array.isArray(value) ? value[0] : value;
}

function displayLight(resources: Resources): string | undefined {
  const options = resources.get(MODE)?.[`${DA}options`];
  const token = Array.isArray(options) ? options.find(option => String(option).startsWith('Light_')) : undefined;
  // Samsung names it backwards: Light_Off means the display is lit.
  return token === undefined ? undefined : token === 'Light_Off' ? 'on' : 'off';
}

function humidity(resources: Resources): number | undefined {
  const rep = resources.get(HUMIDITY);
  const value = Number(rep?.[`${DA}fivepercentHumidity`] ?? rep?.[`${DA}humidity`]);
  return Number.isFinite(value) ? value : undefined;
}

export function toStatus(resources: Resources): ComponentStatus {
  const attribute = (name: string, value: unknown) => ({ [name]: { value } });

  return {
    'switch': attribute('switch', decode(SWITCH, resources.get(POWER)?.[`${DA}power`])),
    'airConditionerMode': attribute('airConditionerMode', decode(MODES, mode(resources, MODE))),
    'temperatureMeasurement': attribute('temperature', resources.get(TEMPERATURE)?.temperature),
    'thermostatCoolingSetpoint': attribute('coolingSetpoint', resources.get(SETPOINT)?.temperature),
    'custom.airConditionerOptionalMode': attribute('acOptionalMode', decode(OPTIONAL_MODES, mode(resources, OPTIONAL_MODE))),
    'airConditionerFanMode': attribute('fanMode', decode(FAN_MODES, mode(resources, FAN))),
    'fanOscillationMode': attribute('fanOscillationMode', decode(DIRECTIONS, mode(resources, DIRECTION))),
    'relativeHumidityMeasurement': attribute('humidity', humidity(resources)),
    'custom.autoCleaningMode': attribute('autoCleaningMode', decode(SWITCH, resources.get(AUTO_CLEAN)?.[`${DA}settingStatus`])),
    'samsungce.airConditionerLighting': attribute('lighting', displayLight(resources)),
  } as ComponentStatus;
}

export function toWrite({ capability, command, arguments: args = [] }: Command): LocalWrite {
  switch (capability) {
    case 'switch':
      return { href: POWER, body: { [`${DA}power`]: encode(SWITCH, command) } };
    case 'airConditionerMode':
      return { href: MODE, body: { [`${DA}modes`]: [encode(MODES, args[0])] } };
    case 'thermostatCoolingSetpoint':
      // These ACs only take whole degrees.
      return { href: SETPOINT, body: { temperature: Math.round(Number(args[0])) } };
    case 'custom.airConditionerOptionalMode':
      return { href: OPTIONAL_MODE, body: { [`${DA}modes`]: encode(OPTIONAL_MODES, args[0]) } };
    case 'airConditionerFanMode':
      return { href: FAN, body: { [`${DA}modes`]: encode(FAN_MODES, args[0]) } };
    case 'fanOscillationMode':
      return { href: DIRECTION, body: { [`${DA}modes`]: encode(DIRECTIONS, args[0]) } };
    case 'custom.autoCleaningMode':
      return { href: AUTO_CLEAN, body: { [`${DA}settingStatus`]: encode(SWITCH, args[0]) } };
    case 'execute':
      // Already addressed to a resource of the AC.
      return { href: `/${args[0]}`, body: args[1] as Rep };
    default:
      throw new Error(`No local equivalent for ${capability}.${command}`);
  }
}
