import sdk, {
  Buttons,
  DeviceProvider,
  FFmpegInput,
  MediaObject,
  OnOff,
  PressButtons,
  RequestMediaStreamOptions,
  ResponseMediaStreamOptions,
  ScryptedDeviceBase,
  ScryptedDeviceType,
  ScryptedInterface,
  Settings,
  Setting,
  SettingValue,
  VideoCamera,
} from '@scrypted/sdk';
import {
  BirdBuddyFeeder,
} from './birdbuddy-client';
import {
  BirdBuddySessionController,
  BirdBuddySessionError,
} from './session-controller';

const { deviceManager, mediaManager } = sdk;

const EMAIL_KEY = 'email';
const PASSWORD_KEY = 'password';
const AUTO_OFF_KEY = 'autoOffSeconds';
const START_TIMEOUT_KEY = 'startTimeoutSeconds';
const DEFAULT_AUTO_OFF_SECONDS = 300;
const DEFAULT_START_TIMEOUT_SECONDS = 90;
const RESTART_DELAY_BUFFER_MS = 1000;
const START_BUTTON = 'Start Stream';
const STOP_BUTTON = 'Stop Stream';
const RESTART_BUTTON = 'Restart Stream';

class BirdBuddyCamera
  extends ScryptedDeviceBase
  implements VideoCamera, OnOff, Buttons, PressButtons
{
  private autoOffTimer?: ReturnType<typeof setTimeout>;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private readonly streamOptions: ResponseMediaStreamOptions = {
    id: 'live',
    name: 'Live',
    container: 'hls',
    source: 'cloud',
    prebuffer: 0,
    prebufferBytes: 0,
    allowBatteryPrebuffer: false,
    video: {},
    audio: {},
  };

  constructor(
    nativeId: string,
    private readonly provider: BirdBuddyProvider,
    private readonly feeder: BirdBuddyFeeder,
  ) {
    super(nativeId);
    this.on = false;
    this.online = true;
    this.buttons = [
      START_BUTTON,
      STOP_BUTTON,
      RESTART_BUTTON,
    ];
  }

  async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
    return [this.streamOptions];
  }

  async getVideoStream(
    options?: RequestMediaStreamOptions,
  ): Promise<MediaObject> {
    if (options?.id && options.id !== this.streamOptions.id)
      throw new Error(`Unknown Bird Buddy stream: ${options.id}`);

    const controller = this.provider.requireController();
    try {
      const streamUrl = await controller.start(this.feeder.id);
      this.setOn(true);
      this.scheduleAutoOff();

      const input: FFmpegInput = {
        url: streamUrl,
        inputArguments: ['-i', streamUrl],
        mediaStreamOptions: this.streamOptions,
      };
      return mediaManager.createFFmpegMediaObject(input);
    } catch (error) {
      this.setOn(false);
      throw error;
    }
  }

  async turnOn(): Promise<void> {
    this.cancelRestart();
    const controller = this.provider.requireController();
    await controller.start(this.feeder.id);
    this.setOn(true);
    this.scheduleAutoOff();
  }

  async turnOff(): Promise<void> {
    this.cancelRestart();
    this.cancelAutoOff();
    try {
      await this.provider.requireController().resetSession(this.feeder.id);
    } finally {
      this.setOn(false);
    }
  }

  async pressButton(button: string): Promise<void> {
    this.console.log(`Bird Buddy button pressed: ${button}`);
    if (button === START_BUTTON) {
      this.console.log('Bird Buddy Start Stream requested');
      this.console.log(
        'Bird Buddy start may remain pending for the 120 second cooldown.',
      );
      await this.turnOn();
      this.console.log('Bird Buddy Start Stream completed');
      return;
    }
    if (button === STOP_BUTTON) {
      this.console.log('Bird Buddy Stop Stream requested');
      await this.turnOff();
      this.console.log('Bird Buddy Stop Stream completed');
      return;
    }
    if (button === RESTART_BUTTON) {
      this.console.log('Bird Buddy Restart Stream requested');
      this.cancelRestart();
      this.cancelAutoOff();
      this.setOn(false);
      const controller = this.provider.requireController();
      const hadPendingStart = controller.hasPendingStart(this.feeder.id);
      await controller.resetSession(this.feeder.id, false);
      const waitMs =
        controller.getRecoveryWaitMs() + RESTART_DELAY_BUFFER_MS;
      if (hadPendingStart) {
        this.console.log(
          'Bird Buddy Restart Stream continues the existing viewer request.',
        );
        return;
      }
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        this.console.log('Bird Buddy Restart Stream continuing');
        this.turnOn().catch(error => {
          this.console.error(
            `Could not restart Bird Buddy stream: ${safeError(error)}`,
          );
        });
      }, waitMs);
      this.restartTimer.unref?.();
      this.console.log(
        `Bird Buddy Restart Stream waiting ${Math.ceil(waitMs / 1000)} seconds`,
      );
      return;
    }
    throw new Error(`Unknown Bird Buddy control: ${button}`);
  }

  async sessionLost(feederId: string): Promise<void> {
    if (feederId !== this.feeder.id)
      return;
    this.cancelAutoOff();
    this.cancelRestart();
    this.setOn(false);
  }

  async dispose(): Promise<void> {
    this.cancelAutoOff();
    this.cancelRestart();
    if (this.provider.controller?.isActive(this.feeder.id)) {
      await this.provider.controller.stop(this.feeder.id);
    }
  }

  private scheduleAutoOff(): void {
    this.cancelAutoOff();
    const milliseconds = this.provider.autoOffSeconds * 1000;
    this.autoOffTimer = setTimeout(() => {
      this.turnOff().catch(error => {
        this.console.error(
          `Could not stop Bird Buddy stream: ${safeError(error)}`,
        );
      });
    }, milliseconds);
    this.autoOffTimer.unref?.();
  }

  private cancelAutoOff(): void {
    if (!this.autoOffTimer)
      return;
    clearTimeout(this.autoOffTimer);
    this.autoOffTimer = undefined;
  }

  private cancelRestart(): void {
    if (!this.restartTimer)
      return;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  private setOn(value: boolean): void {
    this.on = value;
    this.onDeviceEvent(ScryptedInterface.OnOff, value);
  }

}

class BirdBuddyProvider
  extends ScryptedDeviceBase
  implements DeviceProvider, Settings
{
  private readonly cameras = new Map<string, BirdBuddyCamera>();
  private readonly feeders = new Map<string, BirdBuddyFeeder>();
  private configurePromise?: Promise<void>;
  private removeLostListener?: () => void;
  controller?: BirdBuddySessionController;

  constructor(nativeId?: string) {
    super(nativeId);
    void this.configure().catch(error => {
      this.console.error(`Bird Buddy setup failed: ${safeError(error)}`);
    });
  }

  get autoOffSeconds(): number {
    return positiveIntegerSetting(
      this.storage.getItem(AUTO_OFF_KEY),
      DEFAULT_AUTO_OFF_SECONDS,
    );
  }

  get startTimeoutSeconds(): number {
    return positiveIntegerSetting(
      this.storage.getItem(START_TIMEOUT_KEY),
      DEFAULT_START_TIMEOUT_SECONDS,
    );
  }

  async getSettings(): Promise<Setting[]> {
    return [
      {
        key: EMAIL_KEY,
        title: 'Email',
        description: 'Bird Buddy account created with an email and password.',
        value: this.storage.getItem(EMAIL_KEY) ?? '',
      },
      {
        key: PASSWORD_KEY,
        title: 'Password',
        type: 'password',
        value: this.storage.getItem(PASSWORD_KEY) ?? '',
      },
      {
        key: AUTO_OFF_KEY,
        title: 'Maximum Live View (seconds)',
        description:
          'The feeder is stopped automatically after this duration.',
        type: 'number',
        value: this.autoOffSeconds,
      },
      {
        key: START_TIMEOUT_KEY,
        title: 'Wake Timeout (seconds)',
        description: 'Maximum time to wait for the feeder to become active.',
        type: 'number',
        value: this.startTimeoutSeconds,
      },
    ];
  }

  async putSetting(key: string, value: SettingValue): Promise<void> {
    if (
      key !== EMAIL_KEY
      && key !== PASSWORD_KEY
      && key !== AUTO_OFF_KEY
      && key !== START_TIMEOUT_KEY
    ) {
      throw new Error(`Unknown Bird Buddy setting: ${key}`);
    }

    this.storage.setItem(key, value == null ? '' : value.toString());
    await this.configure();
    this.onDeviceEvent(ScryptedInterface.Settings, undefined);
  }

  async getDevice(nativeId: string): Promise<BirdBuddyCamera | undefined> {
    let camera = this.cameras.get(nativeId);
    if (camera)
      return camera;

    const feeder = this.feeders.get(nativeId);
    if (!feeder)
      return undefined;

    camera = new BirdBuddyCamera(nativeId, this, feeder);
    this.cameras.set(nativeId, camera);
    return camera;
  }

  async releaseDevice(_id: string, nativeId: string): Promise<void> {
    const camera = this.cameras.get(nativeId);
    if (camera)
      await camera.dispose();
    this.cameras.delete(nativeId);
  }

  requireController(): BirdBuddySessionController {
    if (!this.controller) {
      throw new BirdBuddySessionError(
        'Bird Buddy credentials have not been configured.',
      );
    }
    return this.controller;
  }

  private async configure(): Promise<void> {
    if (this.configurePromise) {
      try {
        await this.configurePromise;
      } catch {
        // The failure is reported by the original setup or settings call.
      }
    }

    const email = this.storage.getItem(EMAIL_KEY)?.trim();
    const password = this.storage.getItem(PASSWORD_KEY);
    if (!email || !password) {
      this.console.log(
        'Set the Bird Buddy email and password to discover feeders.',
      );
      return;
    }

    const work = this.reconfigure(email, password);
    this.configurePromise = work;
    try {
      await work;
    } finally {
      if (this.configurePromise === work)
        this.configurePromise = undefined;
    }
  }

  private async reconfigure(email: string, password: string): Promise<void> {
    const previousController = this.controller;
    this.controller = undefined;
    await previousController?.stop();
    previousController?.dispose();
    this.removeLostListener?.();
    this.removeLostListener = undefined;

    const controller = new BirdBuddySessionController(email, password, {
      startTimeoutSeconds: this.startTimeoutSeconds,
    });
    const feeders = await controller.discoverFeeders();
    const streamable = feeders.filter(feeder => !feeder.supportsWebRTC);
    const skipped = feeders.length - streamable.length;
    if (skipped)
      this.console.warn(`${skipped} WebRTC feeder(s) are not supported yet.`);
    if (!streamable.length)
      throw new Error('No HLS-compatible Bird Buddy feeders were found.');

    this.controller = controller;
    this.removeLostListener = controller.addLostListener(feederId => {
      for (const camera of this.cameras.values())
        void camera.sessionLost(feederId);
    });

    for (const camera of this.cameras.values())
      await camera.dispose();
    this.cameras.clear();
    this.feeders.clear();

    const nextDevices = streamable.map(feeder => {
      this.feeders.set(feeder.id, feeder);
      return {
        nativeId: feeder.id,
        name: feeder.name,
        type: ScryptedDeviceType.Camera,
        interfaces: [
          ScryptedInterface.VideoCamera,
          ScryptedInterface.OnOff,
          ScryptedInterface.Buttons,
          ScryptedInterface.PressButtons,
        ],
      };
    });

    await deviceManager.onDevicesChanged({ devices: nextDevices });
  }
}

function positiveIntegerSetting(
  value: string | null,
  fallback: number,
): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

export default BirdBuddyProvider;
