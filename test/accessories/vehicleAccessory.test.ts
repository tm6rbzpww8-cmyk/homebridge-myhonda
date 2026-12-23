import { Service, Characteristic, uuid, HapStatusError, HAPStatus } from 'hap-nodejs';
import { PlatformAccessory } from 'homebridge/lib/platformAccessory';
import type { API, Logger } from 'homebridge';

import { VehicleAccessory, VehicleAccessoryOptions } from '../../src/accessories/vehicleAccessory';
import { HondaApiClient, CommandResult } from '../../src/api/client';
import { Vehicle, VehicleCapabilities } from '../../src/api/vehicle';
import { EvStatus } from '../../src/api/dashboard';
import { HondaCapabilityError, HondaVehicleUnreachableError } from '../../src/api/errors';

function fakeApi(): API {
  return {
    hap: {
      Service,
      Characteristic,
      uuid,
      HapStatusError,
      // HAPStatus is declared as a TS `const enum` in hap-nodejs, so it can
      // only be referenced via member access, never as a bare value —
      // rebuild a plain object with just the members this plugin uses.
      HAPStatus: {
        OPERATION_TIMED_OUT: HAPStatus.OPERATION_TIMED_OUT,
        RESOURCE_DOES_NOT_EXIST: HAPStatus.RESOURCE_DOES_NOT_EXIST,
        SERVICE_COMMUNICATION_FAILURE: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      },
    },
  } as unknown as API;
}

function fakeLogger(): Logger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() } as unknown as Logger;
}

function makeVehicle(overrides: Partial<Vehicle> = {}, capabilityKeys: string[] = []): Vehicle {
  const capabilities: Record<string, { featureStatus: string }> = {};
  for (const key of capabilityKeys) {
    capabilities[key] = { featureStatus: 'active' };
  }
  return {
    vin: 'VIN123',
    nickname: 'My Honda e',
    plate: 'AB12CDE',
    modelName: 'Honda e',
    modelYear: '2020',
    fuelType: 'E',
    capabilities: VehicleCapabilities.fromApi({ capabilities }),
    ...overrides,
  };
}

const FULL_OPTIONS: VehicleAccessoryOptions = {
  enableClimateSwitch: true,
  enableChargeSwitch: true,
  enableHornSwitch: true,
  enablePresenceSensor: true,
  wakeVehicleOnPoll: false,
};

const FULL_CAPS = [
  'telematicsRemoteLockUnlock',
  'telematicsRemoteClimate',
  'telematicsRemoteCharge',
  'telematicsRemoteHorn',
];

function evStatus(overrides: Partial<EvStatus> = {}): EvStatus {
  return {
    batteryLevelPercent: 60,
    rangeClimateOn: 100,
    rangeClimateOff: 110,
    totalRange: 100,
    distanceUnit: 'km',
    chargeStatus: 'stopped',
    plugStatus: 'disconnected',
    homeAway: 'home',
    chargeLimitHomePercent: 80,
    chargeLimitAwayPercent: 100,
    climateActive: false,
    odometer: 1000,
    doorsLocked: true,
    allDoorsClosed: true,
    allWindowsClosed: true,
    ignitionOn: false,
    timeToFullChargeMinutes: 0,
    activeWarnings: [],
    ...overrides,
  };
}

function fakeClient(overrides: Partial<Record<keyof HondaApiClient, jest.Mock>> = {}): HondaApiClient {
  const success: CommandResult = { outcome: 'success' };
  return {
    lockDoors: jest.fn().mockResolvedValue(success),
    unlockDoors: jest.fn().mockResolvedValue(success),
    startClimate: jest.fn().mockResolvedValue(success),
    stopClimate: jest.fn().mockResolvedValue(success),
    startCharging: jest.fn().mockResolvedValue(success),
    stopCharging: jest.fn().mockResolvedValue(success),
    honkAndFlash: jest.fn().mockResolvedValue(success),
    ...overrides,
  } as unknown as HondaApiClient;
}

function buildAccessory(
  vehicle: Vehicle,
  client: HondaApiClient,
  options: VehicleAccessoryOptions = FULL_OPTIONS,
  log: Logger = fakeLogger(),
) {
  const platformAccessory = new PlatformAccessory('Test Car', uuid.generate(vehicle.vin));
  const accessory = new VehicleAccessory(fakeApi(), log, platformAccessory as any, vehicle, client, options, undefined);
  return { platformAccessory, accessory, log };
}

/**
 * Constructs a *second* VehicleAccessory against an *already-populated*
 * PlatformAccessory — the same object a real Homebridge restart hands the
 * platform: configureAccessory() restores a cached accessory (services
 * already attached, exactly as persisted from the previous run), and the
 * platform then constructs a fresh VehicleAccessory instance wrapping it.
 * hap-nodejs's duplicate-service check operates purely on the accessory's
 * current .services array, so reusing the same in-memory object here is a
 * faithful reproduction of that restart scenario regardless of whether the
 * pre-existing services came from an actual disk round-trip.
 */
function rebuildAccessory(
  platformAccessory: PlatformAccessory,
  vehicle: Vehicle,
  client: HondaApiClient,
  options: VehicleAccessoryOptions = FULL_OPTIONS,
  log: Logger = fakeLogger(),
) {
  const accessory = new VehicleAccessory(fakeApi(), log, platformAccessory as any, vehicle, client, options, undefined);
  return { accessory, log };
}

/** Counts services grouped by "UUID:subtype" — a duplicate means more than one entry shares a key. */
function serviceCountsByUuidAndSubtype(platformAccessory: PlatformAccessory): Map<string, number> {
  const counts = new Map<string, number>();
  for (const svc of platformAccessory.services) {
    const key = `${svc.UUID}:${svc.subtype ?? ''}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** A promise plus its resolver, exposed separately — for tests that need to control exactly when an in-flight Honda command completes. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('VehicleAccessory service setup', () => {
  it('always adds a Lock Mechanism service', () => {
    const { platformAccessory } = buildAccessory(makeVehicle(), fakeClient());
    expect(platformAccessory.getService(Service.LockMechanism)).toBeDefined();
  });

  it('adds EV services (Battery, Contact Sensor) for an electric vehicle', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({ fuelType: 'E' }), fakeClient());
    expect(platformAccessory.getService(Service.Battery)).toBeDefined();
    expect(platformAccessory.getService(Service.ContactSensor)).toBeDefined();
  });

  it('does not add EV services for a non-electric vehicle', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({ fuelType: 'P' }), fakeClient());
    expect(platformAccessory.getService(Service.Battery)).toBeUndefined();
    expect(platformAccessory.getService(Service.ContactSensor)).toBeUndefined();
  });

  it('only adds the climate switch when the vehicle reports the capability', () => {
    const capable = buildAccessory(makeVehicle({}, ['telematicsRemoteClimate']), fakeClient());
    const incapable = buildAccessory(makeVehicle({ vin: 'VIN456' }, []), fakeClient());

    expect(capable.platformAccessory.getServiceById(Service.Switch, 'climate')).toBeDefined();
    expect(incapable.platformAccessory.getServiceById(Service.Switch, 'climate')).toBeUndefined();
  });

  it('only adds the horn ("Find My Car") switch when the vehicle reports the remoteHorn capability, and it is a real registered Service when it does', () => {
    // Regression coverage: reported live that Horn/Find My Car was absent
    // from a real Honda e's HomeKit accessory. setupHornSwitch() is gated
    // identically to setupClimateSwitch()/setupChargeSwitch() (both of
    // which the same report confirmed *do* show up), so this proves the
    // gating and registration code itself is correct — confirming the
    // service genuinely exists on the PlatformAccessory (not merely
    // assumed hidden by the Home app) when Honda reports the capability,
    // and is genuinely and deliberately absent (not silently dropped by a
    // bug) when Honda does not report it.
    const capable = buildAccessory(makeVehicle({}, ['telematicsRemoteHorn']), fakeClient());
    const incapable = buildAccessory(makeVehicle({ vin: 'VIN456' }, []), fakeClient());

    const hornService = capable.platformAccessory.getServiceById(Service.Switch, 'horn');
    expect(hornService).toBeDefined();
    expect(hornService).toBeInstanceOf(Service);
    expect(capable.platformAccessory.services).toContain(hornService);
    expect(hornService!.getCharacteristic(Characteristic.Name).value).toBe('Find My Car');

    expect(incapable.platformAccessory.getServiceById(Service.Switch, 'horn')).toBeUndefined();
  });

  it('respects enableChargeSwitch/enableHornSwitch/enablePresenceSensor options', () => {
    const options: VehicleAccessoryOptions = { ...FULL_OPTIONS, enableChargeSwitch: false, enableHornSwitch: false, enablePresenceSensor: false };
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient(), options);

    expect(platformAccessory.getServiceById(Service.Switch, 'charging')).toBeUndefined();
    expect(platformAccessory.getServiceById(Service.Switch, 'horn')).toBeUndefined();
    expect(platformAccessory.getServiceById(Service.OccupancySensor, 'presence')).toBeUndefined();
  });

  it('sets accessory information from the vehicle', () => {
    const { platformAccessory } = buildAccessory(makeVehicle(), fakeClient());
    const info = platformAccessory.getService(Service.AccessoryInformation)!;
    expect(info.getCharacteristic(Characteristic.Manufacturer).value).toBe('Honda');
    expect(info.getCharacteristic(Characteristic.Model).value).toBe('Honda e');
    expect(info.getCharacteristic(Characteristic.SerialNumber).value).toBe('VIN123');
  });
});

describe('VehicleAccessory restart / cached-accessory reconstruction (regression for "Cannot add a Service with the same UUID")', () => {
  // Reported live: after a real Homebridge restart, Homebridge's own
  // configureAccessory() hands the platform a PlatformAccessory restored
  // from its on-disk cache — services already attached from the previous
  // run — before the platform constructs a fresh VehicleAccessory around
  // it. That reconstruction must not try to re-add services that already
  // exist on the accessory. rebuildAccessory() reproduces exactly that:
  // a second VehicleAccessory built against an already-populated accessory.

  it('does not throw when constructed a second time against an already-populated accessory (the reported crash)', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());

    expect(() => rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient())).not.toThrow();
  });

  it('every intended service exists exactly once after a simulated restart — no duplicate UUID/subtype pairs, for any service', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    // Populate the lazily-created Cabin Temperature sensor too, before the
    // "restart" — it's the one service added outside the constructor, via
    // applyStatus(), so it needs its own duplicate-on-reconstruction check.
    accessory.applyStatus(evStatus({ cabinTempCelsius: 20 }));

    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    const counts = serviceCountsByUuidAndSubtype(platformAccessory);
    for (const [key, count] of counts) {
      expect({ key, count }).toEqual({ key, count: 1 });
    }
    // Sanity: every expected service actually made it into the count at all
    // (a bug that silently dropped a service would also "pass" a bare
    // no-duplicates check).
    expect(counts.size).toBe(9); // AccessoryInformation, Lock, Battery, ContactSensor, 3 Switches, OccupancySensor, TemperatureSensor
  });

  it('specifically covers the Charging switch (subtype "charging") reported in the crash', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    const chargingServices = platformAccessory.services
      .filter((s) => s.UUID === Service.Switch.UUID && s.subtype === 'charging');
    expect(chargingServices).toHaveLength(1);
  });

  it('covers every other subtype-keyed service too: Climate, Find My Car, and Away From Home', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    expect(platformAccessory.getServiceById(Service.Switch, 'climate')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.Switch, 'horn')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.OccupancySensor, 'presence')).toBeDefined();
    for (const key of ['climate', 'horn']) {
      expect(platformAccessory.services
        .filter((s) => s.UUID === Service.Switch.UUID && s.subtype === key)).toHaveLength(1);
    }
    expect(platformAccessory.services
      .filter((s) => s.UUID === Service.OccupancySensor.UUID)).toHaveLength(1);
  });

  it('covers the non-subtype services too (Lock, Battery, Charge Cable) — no duplicates on reconstruction', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    for (const type of [Service.LockMechanism, Service.Battery, Service.ContactSensor]) {
      expect(platformAccessory.services.filter((s) => s.UUID === type.UUID)).toHaveLength(1);
    }
  });

  it('covers the lazily-added Cabin Temperature sensor: no duplicate if applyStatus runs again after reconstruction', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    accessory.applyStatus(evStatus({ cabinTempCelsius: 18 }));

    const { accessory: rebuiltAccessory } = rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());
    expect(() => rebuiltAccessory.applyStatus(evStatus({ cabinTempCelsius: 19 }))).not.toThrow();

    const tempServices = platformAccessory.services
      .filter((s) => s.UUID === Service.TemperatureSensor.UUID);
    expect(tempServices).toHaveLength(1);
    expect(tempServices[0].getCharacteristic(Characteristic.CurrentTemperature).value).toBe(19);
  });

  it('refreshes each service Name on reconstruction, so a name-scheme change (e.g. 81b0ebc) takes effect on already-cached accessories', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    // Simulate an accessory that was cached under the OLD prefixed-name
    // scheme, before the reconstruction refreshes it.
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    lock.updateCharacteristic(Characteristic.Name, 'Blue Honda e Doors');
    const chargeSwitch = platformAccessory.getServiceById(Service.Switch, 'charging')!;
    chargeSwitch.updateCharacteristic(Characteristic.Name, 'Blue Honda e Charging');

    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    expect(lock.getCharacteristic(Characteristic.Name).value).toBe('Doors');
    expect(chargeSwitch.getCharacteristic(Characteristic.Name).value).toBe('Charging');
  });

  it('reconstruction still marks Lock primary and keeps Battery linked to it, without duplicating the link', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    rebuildAccessory(platformAccessory, makeVehicle({}, FULL_CAPS), fakeClient());

    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const battery = platformAccessory.getService(Service.Battery)!;
    expect(lock.isPrimaryService).toBe(true);
    expect(lock.linkedServices).toEqual([battery]);
  });
});

describe('VehicleAccessory Lock Current/Target State mapping (regression for "exceeded maximum of 1")', () => {
  // Reported live: "This plugin generated a warning from the characteristic
  // 'Lock Target State': characteristic was supplied illegal value: number 3
  // exceeded maximum of 1." That exact message is hap-nodejs's own
  // Characteristic.validateUserInput() text (see
  // node_modules/hap-nodejs/dist/lib/Characteristic.js), raised when the
  // real handleGetRequest() pipeline validates a get-handler's returned
  // value against the characteristic's declared min/maxValue. These tests
  // drive that real pipeline (not a hand-rolled range check) and listen for
  // hap-nodejs's own 'characteristic-warning' event, the same event
  // Homebridge surfaces as the logged warning.
  function collectWarnings(characteristic: Characteristic): string[] {
    const warnings: string[] = [];
    characteristic.on('characteristic-warning', (_type: string, message: string) => warnings.push(message));
    return warnings;
  }

  it('LockTargetState never emits a HAP warning before the first status poll (the reported bug)', async () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const targetChar = lock.getCharacteristic(Characteristic.LockTargetState);
    const warnings = collectWarnings(targetChar);

    const value = await targetChar.handleGetRequest();

    expect(warnings).toEqual([]);
    // LockTargetState's HAP-declared range is strictly [0, 1] (UNSECURED/SECURED) —
    // it has no UNKNOWN value, unlike LockCurrentState.
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(1);
    expect(value).toBe(Characteristic.LockTargetState.SECURED);
  });

  it('LockCurrentState correctly reports UNKNOWN before the first status poll — valid for LockCurrentState, unlike LockTargetState', async () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const currentChar = lock.getCharacteristic(Characteristic.LockCurrentState);
    const warnings = collectWarnings(currentChar);

    const value = await currentChar.handleGetRequest();

    expect(warnings).toEqual([]);
    expect(value).toBe(Characteristic.LockCurrentState.UNKNOWN);
  });

  it('reports SECURED for both Current and Target state when Honda reports doorsLocked=true, with no HAP warnings', async () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    accessory.applyStatus(evStatus({ doorsLocked: true }));

    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const currentChar = lock.getCharacteristic(Characteristic.LockCurrentState);
    const targetChar = lock.getCharacteristic(Characteristic.LockTargetState);
    const warnings = [...collectWarnings(currentChar), ...collectWarnings(targetChar)];

    expect(await currentChar.handleGetRequest()).toBe(Characteristic.LockCurrentState.SECURED);
    expect(await targetChar.handleGetRequest()).toBe(Characteristic.LockTargetState.SECURED);
    expect(warnings).toEqual([]);
  });

  it('reports UNSECURED for both Current and Target state when Honda reports doorsLocked=false, with no HAP warnings', async () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    accessory.applyStatus(evStatus({ doorsLocked: false }));

    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const currentChar = lock.getCharacteristic(Characteristic.LockCurrentState);
    const targetChar = lock.getCharacteristic(Characteristic.LockTargetState);
    const warnings = [...collectWarnings(currentChar), ...collectWarnings(targetChar)];

    expect(await currentChar.handleGetRequest()).toBe(Characteristic.LockCurrentState.UNSECURED);
    expect(await targetChar.handleGetRequest()).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(warnings).toEqual([]);
  });

  it('keeps LockTargetState in sync with reality on every poll, not just after a HomeKit-initiated command', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    accessory.applyStatus(evStatus({ doorsLocked: true }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.SECURED);
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.SECURED);

    // Simulate the vehicle being unlocked by some other means (key fob, the
    // Honda app itself) and picked up on the next poll — Target should
    // follow reality, not stay stuck on the last HomeKit-issued command.
    accessory.applyStatus(evStatus({ doorsLocked: false }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.UNSECURED);
  });
});

describe('VehicleAccessory lock/unlock command loop (regression for the live-hardware "Locking/Unlocking" oscillation)', () => {
  // Reported live: tapping "unlock" in Home successfully unlocked the car,
  // then the plugin immediately entered a loop of alternating "Unlocking
  // doors" / "Locking doors" commands every few seconds. Root cause: Honda's
  // dashboard cache (read by routine polling, client.ts's getDashboard) is a
  // separate read path from a command's own completion confirmation
  // (waitForCommand) and can lag behind a just-completed command by several
  // seconds to tens of seconds. Before this fix, applyStatus() blindly
  // mirrored whatever that (possibly stale) poll reported into
  // LockTargetState — so a poll landing in that lag window pushed the
  // pre-command state back out as a "new" target value. A real HomeKit
  // controller can read that unsolicited contradiction as needing
  // correction and re-issue the opposite SET command, which the plugin
  // would faithfully execute as a genuine new Honda command — an
  // externally-driven but self-sustaining oscillation with no further
  // HomeKit tap involved. These tests drive the real LockMechanism/
  // LockCurrentState/LockTargetState pipeline (handleSetRequest /
  // handleGetRequest), not a hand-rolled mock.

  it('a single HomeKit unlock tap issues exactly one Honda unlock command, and a stale poll reporting the pre-command (locked) state afterwards does not flip TargetState back or issue any further command', async () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    accessory.applyStatus(evStatus({ doorsLocked: true }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.SECURED);

    await lock.getCharacteristic(Characteristic.LockTargetState)
      .handleSetRequest(Characteristic.LockTargetState.UNSECURED, undefined as any);
    expect(client.unlockDoors).toHaveBeenCalledTimes(1);
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.UNSECURED);

    // A status poll landing right after the command, still reading Honda's
    // stale pre-command cache (doorsLocked: true) — this is the exact
    // condition that used to flip TargetState back to SECURED and, on real
    // hardware, trigger the loop.
    accessory.applyStatus(evStatus({ doorsLocked: true }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.UNSECURED);

    // Repeated stale polls must not budge it either.
    accessory.applyStatus(evStatus({ doorsLocked: true }));
    accessory.applyStatus(evStatus({ doorsLocked: true }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);

    expect(client.unlockDoors).toHaveBeenCalledTimes(1);
    expect(client.lockDoors).not.toHaveBeenCalled();
  });

  it('a single HomeKit lock tap issues exactly one Honda lock command, and stale polls reporting the pre-command (unlocked) state afterwards do not flip TargetState back or issue any further command', async () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    accessory.applyStatus(evStatus({ doorsLocked: false }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);

    await lock.getCharacteristic(Characteristic.LockTargetState)
      .handleSetRequest(Characteristic.LockTargetState.SECURED, undefined as any);
    expect(client.lockDoors).toHaveBeenCalledTimes(1);

    accessory.applyStatus(evStatus({ doorsLocked: false }));
    accessory.applyStatus(evStatus({ doorsLocked: false }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.SECURED);
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.SECURED);

    expect(client.lockDoors).toHaveBeenCalledTimes(1);
    expect(client.unlockDoors).not.toHaveBeenCalled();
  });

  it('an external state change (no prior HomeKit command) is reflected in HomeKit immediately and issues zero Honda commands', () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    accessory.applyStatus(evStatus({ doorsLocked: true }));
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.SECURED);

    // The vehicle is unlocked externally (key fob, the Honda app) and the
    // next poll picks it up — no HomeKit command was ever issued.
    accessory.applyStatus(evStatus({ doorsLocked: false }));

    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.UNSECURED);
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(client.lockDoors).not.toHaveBeenCalled();
    expect(client.unlockDoors).not.toHaveBeenCalled();
  });

  it('a genuine external change is still picked up once the settle window has passed, so physical-key/Honda-app changes are not permanently masked', async () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    accessory.applyStatus(evStatus({ doorsLocked: true }));
    await lock.getCharacteristic(Characteristic.LockTargetState)
      .handleSetRequest(Characteristic.LockTargetState.UNSECURED, undefined as any);
    expect(client.unlockDoors).toHaveBeenCalledTimes(1);

    // Simulate enough real time passing (well past LOCK_STATE_SETTLE_MS)
    // that Honda's dashboard cache would credibly have caught up — a poll
    // reporting "locked" at this point is a real external re-lock, not
    // stale cache lag, and must be trusted.
    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow + 5 * 60_000);
    try {
      accessory.applyStatus(evStatus({ doorsLocked: true }));
    } finally {
      nowSpy.mockRestore();
    }

    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.SECURED);
    expect(lock.getCharacteristic(Characteristic.LockTargetState).value).toBe(Characteristic.LockTargetState.SECURED);
    // Still exactly one command overall — the settle-window expiry itself
    // must never issue a Honda command; it only changes which state
    // applyStatus() trusts.
    expect(client.unlockDoors).toHaveBeenCalledTimes(1);
    expect(client.lockDoors).not.toHaveBeenCalled();
  });

  it('a duplicate/retried HomeKit write for the same target while a command is already in flight reuses its outcome instead of issuing a second Honda command', async () => {
    const { promise: unlockPromise, resolve: resolveUnlock } = deferred<CommandResult>();
    const client = fakeClient({ unlockDoors: jest.fn().mockReturnValue(unlockPromise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const targetChar = lock.getCharacteristic(Characteristic.LockTargetState);

    // Two writes for the same target arrive before the first Honda command
    // has resolved — e.g. a retried HAP write for what was really one tap.
    const first = targetChar.handleSetRequest(Characteristic.LockTargetState.UNSECURED, undefined as any);
    const second = targetChar.handleSetRequest(Characteristic.LockTargetState.UNSECURED, undefined as any);

    resolveUnlock({ outcome: 'success' });
    await Promise.all([first, second]);

    expect(client.unlockDoors).toHaveBeenCalledTimes(1);
  });
});

describe('VehicleAccessory Climate command repetition (regression for the live-hardware "turning climate control on" x3 + timeout loop)', () => {
  // Reported live: tapping Climate on produced three "turning climate
  // control on" log lines nine seconds apart, followed by a string of
  // "climate control command timed out" entries, with no further HomeKit
  // interaction — the same fundamental problem as the Lock loop (d594a1a),
  // but on a plain Switch: Honda's own command can legitimately take
  // several seconds to tens of seconds (see client.ts's waitForCommand),
  // and a HomeKit controller that doesn't see the write acknowledged
  // quickly enough can resend it while the first is still in flight.
  // Without de-duplication, each resend became an independent Honda API
  // call. setupClimateSwitch() now goes through the same RemoteCommandGuard
  // as Lock (climateGuard) instead of a bespoke fix, and applyStatus()
  // reads Climate's On state through the same guard too, so a stale poll
  // can't flip it back mid-command either.

  it('reproduces the exact live pattern: three concurrent HomeKit "on" writes (simulating undelivered-acknowledgment retries) before the first resolves collapse into exactly one Honda startClimate call', async () => {
    const { promise: climatePromise, resolve: resolveClimate } = deferred<CommandResult>();
    const client = fakeClient({ startClimate: jest.fn().mockReturnValue(climatePromise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    // Three writes for the same target (On=true) arrive ~9s apart on real
    // hardware, all before the first Honda command resolves.
    const first = onChar.handleSetRequest(true, undefined as any);
    const second = onChar.handleSetRequest(true, undefined as any);
    const third = onChar.handleSetRequest(true, undefined as any);

    resolveClimate({ outcome: 'success' });
    await Promise.all([first, second, third]);

    expect(client.startClimate).toHaveBeenCalledTimes(1);
  });

  it('a single HomeKit tap issues exactly one Honda startClimate command', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'climate')!;

    await sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any);

    expect(client.startClimate).toHaveBeenCalledTimes(1);
    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);
  });

  it('a stale poll reporting the pre-command (off) state right after a successful "on" command does not flip the switch back or issue another command', async () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'climate')!;

    accessory.applyStatus(evStatus({ climateActive: false }));
    await sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any);
    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);

    // Honda's dashboard cache still reporting the pre-command state.
    accessory.applyStatus(evStatus({ climateActive: false }));
    accessory.applyStatus(evStatus({ climateActive: false }));

    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);
    expect(client.startClimate).toHaveBeenCalledTimes(1);
    expect(client.stopClimate).not.toHaveBeenCalled();
  });

  it('a genuine external climate change (no prior HomeKit command) updates HomeKit and issues zero Honda commands', () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'climate')!;

    accessory.applyStatus(evStatus({ climateActive: false }));
    accessory.applyStatus(evStatus({ climateActive: true }));

    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);
    expect(client.startClimate).not.toHaveBeenCalled();
    expect(client.stopClimate).not.toHaveBeenCalled();
  });

  it('a command timeout is surfaced to HomeKit as OPERATION_TIMED_OUT and does not get the switch stuck showing "on"', async () => {
    const startClimate = jest.fn().mockRejectedValue(new HondaVehicleUnreachableError());
    const client = fakeClient({ startClimate });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    expect(startClimate).toHaveBeenCalledTimes(1);

    // The failed command must not be treated as confirmed — the switch
    // reads back whatever the last known-good state was (off, the
    // default before any status poll), not stuck showing "on".
    expect(onChar.value).toBe(false);
  });

  it('REGRESSION (live hardware): a write for the same target arriving shortly after the previous attempt already timed out — not while it was still in flight — does not dispatch a second Honda command', async () => {
    // This is the exact real-world pattern: "turning climate control on"
    // repeated ~9-25s apart with "climate control command timed out" in
    // between each one — sequential, not concurrent. Pure in-flight
    // de-duplication (the previous fix) does nothing here, because by the
    // time each retry arrives, the prior attempt has already settled
    // (failed) and cleared its in-flight marker, so it looked like a
    // brand-new, fully legitimate request.
    const startClimate = jest.fn().mockRejectedValue(new HondaVehicleUnreachableError());
    const client = fakeClient({ startClimate });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    // Six sequential "on" writes, each awaited to completion (so each
    // previous one has fully settled/timed out) before the next arrives —
    // exactly like the live log, not an overlapping burst.
    for (let i = 0; i < 6; i++) {
      await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    }

    expect(startClimate).toHaveBeenCalledTimes(1);
  });

  it('a fresh command for the same target is allowed again once the settle window has passed since the failure', async () => {
    const startClimate = jest.fn()
      .mockRejectedValueOnce(new HondaVehicleUnreachableError())
      .mockResolvedValueOnce({ outcome: 'success' });
    const client = fakeClient({ startClimate });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    expect(startClimate).toHaveBeenCalledTimes(1);

    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow + 3 * 60_000);
    try {
      await onChar.handleSetRequest(true, undefined as any);
    } finally {
      nowSpy.mockRestore();
    }
    expect(startClimate).toHaveBeenCalledTimes(2);
    expect(onChar.value).toBe(true);
  });

  it('REGRESSION (live hardware, requested scenario): ON command in flight, three stale polls, then the command times out — still exactly one Honda call, no automatic retry', async () => {
    const { promise: climatePromise, reject: rejectClimate } = deferred<CommandResult>();
    const startClimate = jest.fn().mockReturnValue(climatePromise);
    const client = fakeClient({ startClimate });
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    accessory.applyStatus(evStatus({ climateActive: false }));
    const onRequest = onChar.handleSetRequest(true, undefined as any);

    // Three stale polls while the command is still unresolved.
    accessory.applyStatus(evStatus({ climateActive: false }));
    accessory.applyStatus(evStatus({ climateActive: false }));
    accessory.applyStatus(evStatus({ climateActive: false }));

    rejectClimate(new HondaVehicleUnreachableError());
    await expect(onRequest).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    expect(startClimate).toHaveBeenCalledTimes(1);

    // A further write for the same target immediately after the timeout —
    // simulating HomeKit's own automatic retry — must not dispatch again.
    await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    expect(startClimate).toHaveBeenCalledTimes(1);
  });

  it('multiple concurrent duplicate writes while a command is timing out still produce only one Honda call — no retry storm', async () => {
    const { promise: climatePromise, reject: rejectClimate } = deferred<CommandResult>();
    const client = fakeClient({ startClimate: jest.fn().mockReturnValue(climatePromise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'climate')!.getCharacteristic(Characteristic.On);

    const first = onChar.handleSetRequest(true, undefined as any);
    const second = onChar.handleSetRequest(true, undefined as any);
    const third = onChar.handleSetRequest(true, undefined as any);

    rejectClimate(new HondaVehicleUnreachableError());
    await expect(first).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    await expect(second).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    await expect(third).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);

    expect(client.startClimate).toHaveBeenCalledTimes(1);
  });
});

describe('VehicleAccessory Charging command repetition (same guard as Climate)', () => {
  it('a single HomeKit tap issues exactly one Honda startCharging command', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'charging')!;

    await sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any);

    expect(client.startCharging).toHaveBeenCalledTimes(1);
  });

  it('repeated concurrent writes for the same target while a command is in flight produce exactly one Honda call', async () => {
    const { promise: chargePromise, resolve: resolveCharge } = deferred<CommandResult>();
    const client = fakeClient({ startCharging: jest.fn().mockReturnValue(chargePromise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'charging')!.getCharacteristic(Characteristic.On);

    const first = onChar.handleSetRequest(true, undefined as any);
    const second = onChar.handleSetRequest(true, undefined as any);
    resolveCharge({ outcome: 'success' });
    await Promise.all([first, second]);

    expect(client.startCharging).toHaveBeenCalledTimes(1);
  });

  it('a stale poll reporting the pre-command state right after a successful command does not flip the switch back or issue another command', async () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'charging')!;

    accessory.applyStatus(evStatus({ chargeStatus: 'stopped' }));
    await sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any);

    accessory.applyStatus(evStatus({ chargeStatus: 'stopped' }));

    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);
    expect(client.startCharging).toHaveBeenCalledTimes(1);
    expect(client.stopCharging).not.toHaveBeenCalled();
  });

  it('a genuine external charging change (no prior HomeKit command) updates HomeKit and issues zero Honda commands', () => {
    const client = fakeClient();
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'charging')!;

    accessory.applyStatus(evStatus({ chargeStatus: 'stopped' }));
    accessory.applyStatus(evStatus({ chargeStatus: 'charging' }));

    expect(sw.getCharacteristic(Characteristic.On).value).toBe(true);
    expect(client.startCharging).not.toHaveBeenCalled();
    expect(client.stopCharging).not.toHaveBeenCalled();
  });

  it('a command timeout does not retry automatically: repeated sequential writes for the same target after it already timed out produce only one Honda call', async () => {
    const startCharging = jest.fn().mockRejectedValue(new HondaVehicleUnreachableError());
    const client = fakeClient({ startCharging });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'charging')!.getCharacteristic(Characteristic.On);

    for (let i = 0; i < 3; i++) {
      await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
    }

    expect(startCharging).toHaveBeenCalledTimes(1);
  });

  it('a fresh charging command for the same target is allowed again once the settle window has passed since the failure', async () => {
    const startCharging = jest.fn()
      .mockRejectedValueOnce(new HondaVehicleUnreachableError())
      .mockResolvedValueOnce({ outcome: 'success' });
    const client = fakeClient({ startCharging });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'charging')!.getCharacteristic(Characteristic.On);

    await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);

    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60_000);
    try {
      await onChar.handleSetRequest(true, undefined as any);
    } finally {
      nowSpy.mockRestore();
    }
    expect(startCharging).toHaveBeenCalledTimes(2);
  });
});

describe('VehicleAccessory Horn/Find My Car command repetition (same guard, momentary action)', () => {
  it('a single HomeKit trigger issues exactly one Honda honkAndFlash command', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'horn')!;

    await sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any);

    expect(client.honkAndFlash).toHaveBeenCalledTimes(1);
  });

  it('repeated concurrent triggers while a honk command is in flight produce exactly one Honda call, not one honk per retry', async () => {
    const { promise: hornPromise, resolve: resolveHorn } = deferred<CommandResult>();
    const client = fakeClient({ honkAndFlash: jest.fn().mockReturnValue(hornPromise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'horn')!.getCharacteristic(Characteristic.On);

    const first = onChar.handleSetRequest(true, undefined as any);
    const second = onChar.handleSetRequest(true, undefined as any);
    const third = onChar.handleSetRequest(true, undefined as any);

    resolveHorn({ outcome: 'success' });
    await Promise.all([first, second, third]);

    expect(client.honkAndFlash).toHaveBeenCalledTimes(1);
  });

  it('a command timeout does not retry automatically, still resets the switch to off, and repeated sequential triggers after the timeout produce only one Honda call', async () => {
    jest.useFakeTimers();
    try {
      const honkAndFlash = jest.fn().mockRejectedValue(new HondaVehicleUnreachableError());
      const client = fakeClient({ honkAndFlash });
      const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
      const onChar = platformAccessory.getServiceById(Service.Switch, 'horn')!.getCharacteristic(Characteristic.On);

      await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
      expect(honkAndFlash).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1500);
      expect(onChar.value).toBe(false);

      await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);
      expect(honkAndFlash).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a fresh honk is allowed again once the settle window has passed since the failure', async () => {
    const honkAndFlash = jest.fn()
      .mockRejectedValueOnce(new HondaVehicleUnreachableError())
      .mockResolvedValueOnce({ outcome: 'success' });
    const client = fakeClient({ honkAndFlash });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const onChar = platformAccessory.getServiceById(Service.Switch, 'horn')!.getCharacteristic(Characteristic.On);

    await expect(onChar.handleSetRequest(true, undefined as any)).rejects.toBe(HAPStatus.OPERATION_TIMED_OUT);

    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60_000);
    try {
      await onChar.handleSetRequest(true, undefined as any);
    } finally {
      nowSpy.mockRestore();
    }
    expect(honkAndFlash).toHaveBeenCalledTimes(2);
  });
});

describe('VehicleAccessory buttons springing back while Honda is still working (regression for live report, v1.0.3)', () => {
  // Reported live: a tapped control sprang back to its old position, then
  // jumped to the intended one much later. The write handler waited for
  // Honda's confirmation (up to 90s) before answering HomeKit, which gives
  // up after about 10s, and reads/polls in between reported the old state.
  const HOMEKIT_PATIENCE_MS = 5000;
  const SECURED = Characteristic.LockTargetState.SECURED;
  const UNSECURED = Characteristic.LockTargetState.UNSECURED;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Performs a HomeKit write and reports whether it was answered within HomeKit's patience. */
  async function tap(characteristic: Characteristic, value: boolean | number): Promise<{ answered: boolean }> {
    const result = { answered: false };
    characteristic.handleSetRequest(value, undefined as any).then(() => {
      result.answered = true;
    }, () => undefined);
    await jest.advanceTimersByTimeAsync(HOMEKIT_PATIENCE_MS);
    return result;
  }

  const switches = [
    { subtype: 'climate', method: 'startClimate' as const, off: { climateActive: false } },
    { subtype: 'charging', method: 'startCharging' as const, off: { chargeStatus: 'stopped' as const } },
  ];

  describe.each(switches)('$subtype switch', ({ subtype, method, off }) => {
    function setup(withStatus = true) {
      const command = deferred<CommandResult>();
      const client = fakeClient({ [method]: jest.fn().mockReturnValue(command.promise) });
      const built = buildAccessory(makeVehicle({}, FULL_CAPS), client);
      if (withStatus) {
        built.accessory.applyStatus(evStatus(off));
      }
      const on = built.platformAccessory.getServiceById(Service.Switch, subtype)!.getCharacteristic(Characteristic.On);
      return { ...built, command, client, on };
    }

    it('answers HomeKit promptly and stays put through reads and stale polls until Honda confirms', async () => {
      const { accessory, command, client, on } = setup();

      expect((await tap(on, true)).answered).toBe(true);
      accessory.applyStatus(evStatus(off));
      expect(on.value).toBe(true);
      expect(await on.handleGetRequest()).toBe(true);

      command.resolve({ outcome: 'success' });
      await jest.advanceTimersByTimeAsync(100);
      accessory.applyStatus(evStatus(off));
      expect(on.value).toBe(true);
      expect(client[method]).toHaveBeenCalledTimes(1);
    });

    it('goes back, logs why, and sends nothing further when Honda times out later', async () => {
      const { command, client, on, log } = setup();

      expect((await tap(on, true)).answered).toBe(true);
      expect(on.value).toBe(true);

      command.reject(new HondaVehicleUnreachableError());
      await jest.advanceTimersByTimeAsync(100);
      expect(on.value).toBe(false);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'), expect.anything(), expect.anything());

      await tap(on, true);
      expect(on.value).toBe(false);
      expect(client[method]).toHaveBeenCalledTimes(1);
    });

    it('does not spring back on a late confirmation when no status poll has succeeded yet', async () => {
      const { command, on } = setup(false);

      expect((await tap(on, true)).answered).toBe(true);
      command.resolve({ outcome: 'success' });
      await jest.advanceTimersByTimeAsync(100);

      expect(on.value).toBe(true);
      expect(await on.handleGetRequest()).toBe(true);
    });
  });

  function setupLock() {
    const command = deferred<CommandResult>();
    const client = fakeClient({ lockDoors: jest.fn().mockReturnValue(command.promise) });
    const built = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    built.accessory.applyStatus(evStatus({ doorsLocked: false }));
    const lock = built.platformAccessory.getService(Service.LockMechanism)!;
    return {
      ...built,
      command,
      client,
      target: lock.getCharacteristic(Characteristic.LockTargetState),
      current: lock.getCharacteristic(Characteristic.LockCurrentState),
    };
  }

  it('lock: shows "Locking" (target locked, current still unlocked) and never claims locked before Honda confirms', async () => {
    const { accessory, command, client, target, current } = setupLock();

    expect((await tap(target, SECURED)).answered).toBe(true);
    accessory.applyStatus(evStatus({ doorsLocked: false }));
    expect(target.value).toBe(SECURED);
    expect(await target.handleGetRequest()).toBe(SECURED);
    expect(current.value).toBe(Characteristic.LockCurrentState.UNSECURED);
    expect(await current.handleGetRequest()).toBe(Characteristic.LockCurrentState.UNSECURED);

    command.resolve({ outcome: 'success' });
    await jest.advanceTimersByTimeAsync(100);
    expect(target.value).toBe(SECURED);
    expect(current.value).toBe(Characteristic.LockCurrentState.SECURED);
    expect(client.lockDoors).toHaveBeenCalledTimes(1);
  });

  it('lock: returns to unlocked when Honda reports the command failed later', async () => {
    const { command, client, target, current } = setupLock();

    expect((await tap(target, SECURED)).answered).toBe(true);
    command.resolve({ outcome: 'failed', reason: 'nope' });
    await jest.advanceTimersByTimeAsync(100);

    expect(target.value).toBe(UNSECURED);
    expect(current.value).toBe(Characteristic.LockCurrentState.UNSECURED);
    expect(client.lockDoors).toHaveBeenCalledTimes(1);
    expect(client.unlockDoors).not.toHaveBeenCalled();
  });

  it('lock: an earlier command failing does not undo a newer tap that is still running', async () => {
    const { command, client, target } = setupLock();
    const unlock = deferred<CommandResult>();
    (client.unlockDoors as jest.Mock).mockReturnValue(unlock.promise);

    await tap(target, SECURED);
    await tap(target, UNSECURED);
    command.reject(new HondaVehicleUnreachableError());
    await jest.advanceTimersByTimeAsync(100);
    expect(target.value).toBe(UNSECURED);

    unlock.resolve({ outcome: 'success' });
    await jest.advanceTimersByTimeAsync(100);
    expect(target.value).toBe(UNSECURED);
    expect(client.lockDoors).toHaveBeenCalledTimes(1);
    expect(client.unlockDoors).toHaveBeenCalledTimes(1);
  });

  it('horn: answers promptly, stays on while the command runs, then resets', async () => {
    const command = deferred<CommandResult>();
    const client = fakeClient({ honkAndFlash: jest.fn().mockReturnValue(command.promise) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const on = platformAccessory.getServiceById(Service.Switch, 'horn')!.getCharacteristic(Characteristic.On);

    expect((await tap(on, true)).answered).toBe(true);
    expect(await on.handleGetRequest()).toBe(true);
    command.resolve({ outcome: 'success' });
    await jest.advanceTimersByTimeAsync(1500);
    expect(on.value).toBe(false);
    expect(client.honkAndFlash).toHaveBeenCalledTimes(1);
  });
});

describe('VehicleAccessory Charge Cable', () => {
  const warningsAbout = (log: Logger) => (log.warn as jest.Mock).mock.calls.filter(([message]) => /charge cable/i.test(message));

  it('reads like the charge port door: Open when plugged in (charging or not), Closed when unplugged', async () => {
    const { platformAccessory, accessory, log } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const contact = platformAccessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState);

    accessory.applyStatus(evStatus({ plugStatus: 'connected', chargeStatus: 'stopped' }));
    expect(contact.value).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);
    expect(await contact.handleGetRequest()).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);

    accessory.applyStatus(evStatus({ plugStatus: 'disconnected', chargeStatus: 'stopped' }));
    expect(contact.value).toBe(Characteristic.ContactSensorState.CONTACT_DETECTED);
    expect(await contact.handleGetRequest()).toBe(Characteristic.ContactSensorState.CONTACT_DETECTED);
    expect(warningsAbout(log)).toHaveLength(0);
  });

  it('warns once, not on every poll, when Honda uses a wording the plugin does not recognise', () => {
    const { accessory, log } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());

    accessory.applyStatus(evStatus({ plugStatus: 'unknown', plugStatusRaw: 'something new' }));
    accessory.applyStatus(evStatus({ plugStatus: 'unknown', plugStatusRaw: 'something new' }));

    expect(warningsAbout(log)).toHaveLength(1);
    expect(warningsAbout(log)[0]).toContain('something new');
  });
});

describe('VehicleAccessory HomeKit service naming', () => {
  // Regression coverage for the "every tile just shows the vehicle name"
  // issue: each service's Name characteristic must be a short, distinct
  // label — NOT prefixed with the vehicle's own nickname (the old
  // "<nickname> Doors" form) — because Apple's Home app collapses a
  // service's displayed label back to the accessory name when the
  // service's own name is just a repeat of it.
  it('constructs a full Honda EV accessory with every expected service, name, and subtype', () => {
    const { platformAccessory, accessory } = buildAccessory(
      makeVehicle({ nickname: 'Blue Honda e' }, FULL_CAPS),
      fakeClient(),
    );
    accessory.applyStatus(evStatus({ cabinTempCelsius: 19 }));

    const expectations: Array<{ service: typeof Service.LockMechanism; subtype?: string; name: string }> = [
      { service: Service.LockMechanism, name: 'Doors' },
      { service: Service.Battery, name: 'Battery' },
      { service: Service.ContactSensor, name: 'Charge Cable' },
      { service: Service.Switch, subtype: 'climate', name: 'Climate' },
      { service: Service.Switch, subtype: 'charging', name: 'Charging' },
      { service: Service.Switch, subtype: 'horn', name: 'Find My Car' },
      { service: Service.OccupancySensor, subtype: 'presence', name: 'Away From Home' },
      { service: Service.TemperatureSensor, subtype: 'cabin-temp', name: 'Cabin Temperature' },
    ];

    for (const { service: serviceType, subtype, name } of expectations) {
      const service = subtype
        ? platformAccessory.getServiceById(serviceType, subtype)
        : platformAccessory.getService(serviceType);
      expect(service).toBeDefined();
      expect(service!.getCharacteristic(Characteristic.Name).value).toBe(name);
      // None of these should ever start with the vehicle's nickname — that
      // redundant-prefix form is exactly the bug this test guards against.
      expect(service!.getCharacteristic(Characteristic.Name).value).not.toMatch(/^Blue Honda e/);
    }
  });

  it('does not prefix service names with the vehicle nickname, model, or "Honda"', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({ nickname: 'My Honda e' }, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    expect(lock.getCharacteristic(Characteristic.Name).value).toBe('Doors');
  });

  it('marks the Lock Mechanism (Doors) as the accessory primary service', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    expect(lock.isPrimaryService).toBe(true);
  });

  it('links the Battery service to the Lock Mechanism, so Home can show it on the Doors tile', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    const battery = platformAccessory.getService(Service.Battery)!;
    expect(lock.linkedServices).toContain(battery);
  });

  it('does not link Battery to Lock for a non-electric vehicle (no Battery service exists)', () => {
    const { platformAccessory } = buildAccessory(makeVehicle({ fuelType: 'P' }, FULL_CAPS), fakeClient());
    const lock = platformAccessory.getService(Service.LockMechanism)!;
    expect(lock.linkedServices).toEqual([]);
  });

  it('gives every Switch/sensor service a distinct HAP subtype so they persist as separate services', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    accessory.applyStatus(evStatus({ cabinTempCelsius: 20 }));

    expect(platformAccessory.getServiceById(Service.Switch, 'climate')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.Switch, 'charging')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.Switch, 'horn')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.OccupancySensor, 'presence')).toBeDefined();
    expect(platformAccessory.getServiceById(Service.TemperatureSensor, 'cabin-temp')).toBeDefined();
  });
});

describe('VehicleAccessory applyStatus', () => {
  it('updates lock, battery, contact, switch and presence characteristics', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());

    accessory.applyStatus(evStatus({
      doorsLocked: false,
      batteryLevelPercent: 15,
      chargeStatus: 'charging',
      plugStatus: 'connected',
      climateActive: true,
      homeAway: 'away',
    }));

    const lock = platformAccessory.getService(Service.LockMechanism)!;
    expect(lock.getCharacteristic(Characteristic.LockCurrentState).value).toBe(Characteristic.LockCurrentState.UNSECURED);

    const battery = platformAccessory.getService(Service.Battery)!;
    expect(battery.getCharacteristic(Characteristic.BatteryLevel).value).toBe(15);
    expect(battery.getCharacteristic(Characteristic.ChargingState).value).toBe(Characteristic.ChargingState.CHARGING);
    expect(battery.getCharacteristic(Characteristic.StatusLowBattery).value).toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);

    const contact = platformAccessory.getService(Service.ContactSensor)!;
    expect(contact.getCharacteristic(Characteristic.ContactSensorState).value).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);

    const climateSwitch = platformAccessory.getServiceById(Service.Switch, 'climate')!;
    expect(climateSwitch.getCharacteristic(Characteristic.On).value).toBe(true);

    const presence = platformAccessory.getServiceById(Service.OccupancySensor, 'presence')!;
    expect(presence.getCharacteristic(Characteristic.OccupancyDetected).value).toBe(Characteristic.OccupancyDetected.OCCUPANCY_DETECTED);
  });

  it('adds a temperature sensor lazily once cabin temperature is known', () => {
    const { platformAccessory, accessory } = buildAccessory(makeVehicle({}, FULL_CAPS), fakeClient());
    expect(platformAccessory.getService(Service.TemperatureSensor)).toBeUndefined();

    accessory.applyStatus(evStatus({ cabinTempCelsius: 21 }));

    const sensor = platformAccessory.getService(Service.TemperatureSensor)!;
    expect(sensor).toBeDefined();
    expect(sensor.getCharacteristic(Characteristic.CurrentTemperature).value).toBe(21);
  });
});

describe('VehicleAccessory log redaction', () => {
  it('never logs the full VIN, falling back to a redacted VIN when no nickname is set', async () => {
    const client = fakeClient();
    const vehicleWithoutNickname = makeVehicle({ nickname: '', vin: 'SHHGE1234500001' }, FULL_CAPS);
    const { platformAccessory, log } = buildAccessory(vehicleWithoutNickname, client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    await lock.getCharacteristic(Characteristic.LockTargetState).handleSetRequest(Characteristic.LockTargetState.SECURED, undefined as any);

    const allLoggedText = [...(log.info as jest.Mock).mock.calls, ...(log.warn as jest.Mock).mock.calls, ...(log.error as jest.Mock).mock.calls]
      .flat()
      .filter((arg): arg is string => typeof arg === 'string')
      .join('\n');

    expect(allLoggedText).not.toContain('SHHGE1234500001');
    expect(allLoggedText).toContain('…0001');
  });

  it('prefers the nickname over the VIN in logs when a nickname is set', async () => {
    const client = fakeClient();
    const { platformAccessory, log } = buildAccessory(makeVehicle({ nickname: 'My Honda e', vin: 'SHHGE1234500001' }, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    await lock.getCharacteristic(Characteristic.LockTargetState).handleSetRequest(Characteristic.LockTargetState.SECURED, undefined as any);

    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('%s'), 'My Honda e', expect.anything());
  });
});

describe('VehicleAccessory command handling', () => {
  it('locks the vehicle when LockTargetState is set to SECURED', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    await lock.getCharacteristic(Characteristic.LockTargetState).handleSetRequest(Characteristic.LockTargetState.SECURED, undefined as any);

    expect(client.lockDoors).toHaveBeenCalledWith('VIN123', expect.anything());
  });

  it('unlocks the vehicle when LockTargetState is set to UNSECURED', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    await lock.getCharacteristic(Characteristic.LockTargetState).handleSetRequest(Characteristic.LockTargetState.UNSECURED, undefined as any);

    expect(client.unlockDoors).toHaveBeenCalledWith('VIN123', expect.anything());
  });

  it('rejects with RESOURCE_DOES_NOT_EXIST when locking is not supported', async () => {
    const client = fakeClient();
    const { platformAccessory } = buildAccessory(makeVehicle({}, []), client);
    const lock = platformAccessory.getService(Service.LockMechanism)!;

    // hap-nodejs's characteristic set pipeline rejects with the raw HAPStatus
    // numeric code (not the HapStatusError instance) once it catches the
    // error thrown from the onSet handler — see Characteristic.js.
    await expect(
      lock.getCharacteristic(Characteristic.LockTargetState).handleSetRequest(Characteristic.LockTargetState.SECURED, undefined as any),
    ).rejects.toBe(HAPStatus.RESOURCE_DOES_NOT_EXIST);
    expect(client.lockDoors).not.toHaveBeenCalled();
  });

  it('translates a capability error from the API layer into RESOURCE_DOES_NOT_EXIST', async () => {
    const client = fakeClient({ startClimate: jest.fn().mockRejectedValue(new HondaCapabilityError('nope')) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'climate')!;

    await expect(sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any)).rejects.toBe(
      HAPStatus.RESOURCE_DOES_NOT_EXIST,
    );
  });

  it('translates a vehicle-unreachable error into OPERATION_TIMED_OUT', async () => {
    const client = fakeClient({ startClimate: jest.fn().mockRejectedValue(new HondaVehicleUnreachableError()) });
    const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
    const sw = platformAccessory.getServiceById(Service.Switch, 'climate')!;

    await expect(sw.getCharacteristic(Characteristic.On).handleSetRequest(true, undefined as any)).rejects.toBe(
      HAPStatus.OPERATION_TIMED_OUT,
    );
  });

  it('resets the horn switch back to off shortly after triggering', async () => {
    jest.useFakeTimers();
    try {
      const client = fakeClient();
      const { platformAccessory } = buildAccessory(makeVehicle({}, FULL_CAPS), client);
      const sw = platformAccessory.getServiceById(Service.Switch, 'horn')!;
      const onCharacteristic = sw.getCharacteristic(Characteristic.On);

      const updates: unknown[] = [];
      onCharacteristic.on('change', (change) => updates.push(change.newValue));

      await onCharacteristic.handleSetRequest(true, undefined as any);
      expect(client.honkAndFlash).toHaveBeenCalled();

      jest.advanceTimersByTime(1500);
      expect(onCharacteristic.value).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
