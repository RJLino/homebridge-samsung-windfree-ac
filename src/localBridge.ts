import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import path from 'path';
import readline from 'readline';

import { Command, ComponentStatus } from '@smartthings/core-sdk';
import { HAP, Logger } from 'homebridge';

import { AcBackend } from './acBackend';
import { LocalWrite, Rep, Resources, toStatus, toWrite } from './localMapping';

export interface LocalDevice {
  name: string;
  // The SmartThings device id. HomeKit identifies the accessory by it, so it must not change.
  deviceId: string;
  host: string;
  // false keeps the accessory in HomeKit as "No Response" without ever contacting the AC.
  enabled?: boolean;
}

export interface LocalBridgeOptions {
  python: string;
  certificate: string;
  key: string;
}

const SCRIPT = path.join(__dirname, '..', 'local', 'ac_bridge.py');
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;
// HomeKit gives up on a write after about 10 s.
const WRITE_TIMEOUT_MS = 9_500;
// Sent back to back, WindFree off, the temperature and WindFree on left the old temperature; with
// this pause between them the new one stays (tested on the office AC, 2026-12-27).
const OPTIONAL_MODE_SETTLE_MS = 2_000;
const PAUSE = 'pause';

class WriteError extends Error {
  // refused: the AC answered, and said no.
  constructor(message: string, public readonly refused = false) {
    super(message);
  }
}

// Runs the Python process that holds the LAN connections and routes its messages.
export class LocalBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = false;
  private restartDelay = RESTART_MIN_MS;
  private seq = 0;
  private readonly backends = new Map<string, LocalBackend>();
  private readonly pending = new Map<number, (error?: WriteError) => void>();

  constructor(
    private readonly options: LocalBridgeOptions,
    private readonly log: Logger,
    private readonly hap: HAP,
  ) {}

  addDevice(device: LocalDevice): LocalBackend {
    const backend = new LocalBackend(this, device, this.log, this.hap);
    this.backends.set(device.deviceId, backend);
    return backend;
  }

  start(): void {
    const devices = [...this.backends.values()].map(backend => backend.device).filter(device => device.enabled !== false);
    if (this.stopped || !devices.length) {
      return;
    }

    const child = spawn(this.options.python, ['-u', SCRIPT]);
    this.child = child;
    const startedAt = Date.now();

    readline.createInterface({ input: child.stdout }).on('line', line => this.onMessage(line));
    readline.createInterface({ input: child.stderr }).on('line', line => this.log.info('[local bridge]', line));
    // Writing to a process that just died must not take Homebridge down; "close" handles it.
    child.stdin.on('error', error => this.log.debug('[local bridge] stdin:', error.message));

    let reason = '';
    child.on('error', error => {
      reason = error.message;
    });
    child.on('close', code => {
      this.child = null;
      this.pending.forEach(settle => settle(new WriteError('the local bridge stopped')));
      this.backends.forEach(backend => backend.setOnline(false, 'the local bridge stopped'));
      if (this.stopped) {
        return;
      }
      if (Date.now() - startedAt > RESTART_MAX_MS) {
        this.restartDelay = RESTART_MIN_MS;
      }
      this.log.error(`The local AC bridge stopped (${reason || `code ${code}`}), restarting in ${this.restartDelay / 1000}s.`);
      setTimeout(() => this.start(), this.restartDelay);
      this.restartDelay = Math.min(this.restartDelay * 2, RESTART_MAX_MS);
    });

    this.send({
      type: 'config',
      certificate: this.options.certificate,
      key: this.options.key,
      devices: devices.map(({ deviceId, host }) => ({ id: deviceId, host })),
    });
  }

  // Closing stdin is what tells the process to release the ACs and exit.
  stop(): void {
    this.stopped = true;
    this.child?.stdin.end();
  }

  write(id: string, { href, body }: LocalWrite): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(new WriteError('the local bridge is not running'));
        return;
      }
      const seq = ++this.seq;
      const timer = setTimeout(() => settle(new WriteError('no answer from the AC')), WRITE_TIMEOUT_MS);
      const settle = (error?: WriteError) => {
        clearTimeout(timer);
        this.pending.delete(seq);
        error ? reject(error) : resolve();
      };
      this.pending.set(seq, settle);
      this.send({ type: 'write', seq, id, href, body });
    });
  }

  private send(message: unknown): void {
    this.child?.stdin.write(JSON.stringify(message) + '\n');
  }

  private onMessage(line: string): void {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log.debug('[local bridge]', line);
      return;
    }
    switch (message.type) {
      case 'state':
        this.backends.get(message.id)?.setResource(message.href, message.rep);
        break;
      case 'link':
        this.backends.get(message.id)?.setOnline(message.online, message.reason);
        break;
      case 'result':
        this.pending.get(message.seq)?.(message.ok ? undefined : new WriteError(message.error, message.refused));
        break;
    }
  }
}

export class LocalBackend implements AcBackend {
  private online: boolean | null = null;
  private readonly resources: Resources = new Map();
  private listener: (() => void) | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly bridge: LocalBridge,
    public readonly device: LocalDevice,
    private readonly log: Logger,
    private readonly hap: HAP,
  ) {}

  onChange(listener: () => void): void {
    this.listener = listener;
  }

  setResource(href: string, rep: Rep): void {
    this.resources.set(href, rep);
    this.listener?.();
  }

  setOnline(online: boolean, reason: string): void {
    if (online === this.online) {
      return;
    }
    this.online = online;
    if (online) {
      this.log.info(`${this.device.name}: connected over the local network.`);
    } else {
      this.log.warn(`${this.device.name}: no local connection. ${reason}`);
    }
    this.listener?.();
  }

  // The bridge connects only on demand, so this is the state from the last session; after a
  // failed connection HomeKit shows "No Response".
  async getStatus(): Promise<ComponentStatus> {
    if (!this.online) {
      throw this.noResponse();
    }
    return toStatus(this.resources);
  }

  // HomeKit sends everything a scene changes at once; the AC gets it in that order, one by one.
  execute(commands: Command[]): Promise<void> {
    const run = this.queue.then(() => this.run(commands));
    this.queue = run.catch(() => undefined);
    return run;
  }

  settled(): Promise<void> {
    return this.queue;
  }

  // Tried even when the last refresh failed: a write is what makes the bridge connect.
  private async run(commands: Command[]): Promise<void> {
    for (const command of this.expand(commands)) {
      if (command === PAUSE) {
        await new Promise(resolve => setTimeout(resolve, OPTIONAL_MODE_SETTLE_MS));
        continue;
      }
      try {
        await this.bridge.write(this.device.deviceId, toWrite(command));
      } catch (error) {
        this.log.error(`${this.device.name}: ${command.capability} failed. ${error instanceof Error ? error.message : error}`);
        throw error instanceof WriteError && error.refused
          ? new this.hap.HapStatusError(this.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
          : this.noResponse();
      }
    }
  }

  // While WindFree is on the AC accepts a new temperature but keeps the old one, so lift the
  // optional mode around the change, giving the AC time between the steps.
  private expand(commands: Command[]): (Command | typeof PAUSE)[] {
    const optionalMode = toStatus(this.resources)['custom.airConditionerOptionalMode'].acOptionalMode.value;
    const setOptionalMode = (mode: unknown): Command => ({
      capability: 'custom.airConditionerOptionalMode',
      command: 'setAcOptionalMode',
      arguments: [mode as string],
    });
    return commands.flatMap(command =>
      command.capability === 'thermostatCoolingSetpoint' && optionalMode && optionalMode !== 'off'
        ? [setOptionalMode('off'), PAUSE, command, PAUSE, setOptionalMode(optionalMode)]
        : [command]);
  }

  private noResponse(): Error {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
}
