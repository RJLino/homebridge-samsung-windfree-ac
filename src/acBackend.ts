import { Command, ComponentStatus, SmartThingsClient } from '@smartthings/core-sdk';
import { Logger } from 'homebridge';

// What an AC accessory needs from whatever talks to the AC. Status and commands use the
// SmartThings capability names, which the accessory was written against.
export interface AcBackend {
  getStatus(): Promise<ComponentStatus>;
  // Rejects unless the AC accepted the commands.
  execute(commands: Command[]): Promise<void>;
  // Resolves once the commands already under way are done.
  settled?(): Promise<void>;
  // Called when the state, or the link to the AC, changes without HomeKit asking.
  onChange?(listener: () => void): void;
}

export class SmartThingsBackend implements AcBackend {
  // Short status cache shared by every characteristic, so that refreshing one tile
  // does not fire a dozen API calls.
  private statusCache: { data: ComponentStatus; ts: number } | null = null;
  private readonly STATUS_CACHE_MS = 2500;

  constructor(
    private readonly client: SmartThingsClient,
    private readonly deviceId: string,
    private readonly log: Logger,
  ) {}

  async getStatus(): Promise<ComponentStatus> {
    const now = Date.now();
    if (this.statusCache && now - this.statusCache.ts < this.STATUS_CACHE_MS) {
      return this.statusCache.data;
    }

    this.log.debug('Triggered GET DeviceStatus');
    const data = await this.client.devices.getStatus(this.deviceId);

    if (!data.components?.main) {
      this.log.error('Failed to get device status');
      throw new Error('Failed to get device status');
    }

    this.statusCache = { data: data.components.main, ts: now };
    return this.statusCache.data;
  }

  async execute(commands: Command[]): Promise<void> {
    const response = await this.client.devices.executeCommands(this.deviceId, commands);
    // The next read has to reflect the change.
    this.statusCache = null;

    if (!response.results.length) {
      throw new Error('SmartThings did not run the command');
    }
  }
}
