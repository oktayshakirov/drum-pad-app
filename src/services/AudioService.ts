import {AudioContext, AudioBuffer} from 'react-native-audio-api';
import {Image, Platform} from 'react-native';
import {getSoundModuleId, getAvailableSoundNames} from '../utils/soundUtils';
import {soundPacks} from '../assets/sounds';
import AudioAssetLoader from './AudioAssetLoader';
import type {
  MetronomeState,
  DemoState,
  SoundPackState,
  SoundEvent,
} from '../types/audioService';

const LOG_PREFIX = 'AudioService:';

// Every engine ever made stays in this list on purpose. When JavaScript throws
// one away, react-native-audio-api 0.8 calls Java from a thread that may not do
// that, and Android closes the app ("Unable to retrieve jni environment").
const keptEngines: AudioContext[] = [];

function createEngine(): AudioContext {
  const engine = new AudioContext();
  keptEngines.push(engine);
  return engine;
}

class AudioService {
  private audioContext: AudioContext | null;
  private metronomeState: MetronomeState;
  private demoState: DemoState;
  private soundPackState: SoundPackState;
  private soundListeners: Set<(event: SoundEvent) => void> = new Set();
  private playInstanceCounter: number = 0;
  private needsAudioRecovery: boolean = false;
  private audioRecovery: Promise<void> | null = null;
  // Counts up with every start and stop, so a request that was still loading
  // can see that it is no longer wanted.
  private metronomeRequest: number = 0;
  private demoRequest: number = 0;

  constructor() {
    this.audioContext = null;

    this.metronomeState = {
      isPlaying: false,
      bpm: 120,
      currentSound: 'tick',
      volume: 1,
      nextBeatTime: 0.0,
      schedulerLookahead: 25.0,
      scheduleAheadTime: 0.1,
      timerId: null,
      onTickCallback: null,
      soundBuffers: new Map(),
      gainNode: null,
      activeSourceNodes: new Set(),
    };

    this.demoState = {
      isPlaying: false,
      activeSource: null,
      buffers: new Map(),
    };

    this.soundPackState = {
      currentPack: null,
      soundBuffers: new Map(),
      soundGroups: {},
      activeGroupSources: new Map(),
      activeSingleSources: new Map(),
    };
  }

  /**
   * The app's one engine. On Android the back button removes the screens but
   * not this service, so opening the app again gets the same engine back.
   */
  openEngine(): AudioContext {
    if (!this.audioContext || this.audioContext.state === 'closed') {
      this.audioContext = createEngine();
      this.needsAudioRecovery = false;
      this._initializeMetronomeGainNode();
    }
    return this.audioContext;
  }

  /**
   * Android: call when the app is left. A running engine keeps the phone awake
   * even when it plays nothing, and its clock runs on, so the metronome would
   * play all the missed beats at once on return. The metronome and a demo go
   * on where they were; a pad doesn't, its rest would sound out of nowhere.
   */
  async pauseEngine(): Promise<void> {
    try {
      this._stopPads();
      if (this.audioContext?.state === 'running') {
        await this.audioContext.suspend();
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} Error pausing the engine:`, error);
    }
  }

  async resumeEngine(): Promise<void> {
    try {
      if (this.audioContext?.state === 'suspended') {
        await this.audioContext.resume();
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} Error resuming the engine:`, error);
    }
  }

  /** Call after openEngine on Android before loading/decoding audio (cold start / Play builds). */
  async waitForAndroidAudioReady(): Promise<void> {
    if (Platform.OS !== 'android' || !this.audioContext) {
      return;
    }
    await this._ensureAndroidAudioContextReady();
  }

  private async _ensureAndroidAudioContextReady(): Promise<void> {
    if (!this.audioContext) {
      return;
    }

    try {
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      const silentBuffer = this.audioContext.createBuffer(1, 1, 22050);
      const silentSource = this.audioContext.createBufferSource();
      silentSource.buffer = silentBuffer;
      silentSource.connect(this.audioContext.destination);
      silentSource.start();
      silentSource.stop();
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} Android audio context preparation warning:`,
        error,
      );
    }
  }

  async setSoundPack(soundPack: string): Promise<boolean> {
    await this._ensureInitialized();

    if (
      this.soundPackState.currentPack === soundPack &&
      this.soundPackState.soundBuffers.size > 0
    ) {
      return true;
    }

    await this.stopAllSounds();

    this.soundPackState.soundBuffers.forEach((buffer, key) => {
      try {
        this.soundPackState.soundBuffers.delete(key);
      } catch (e) {
        console.warn(`${LOG_PREFIX} Error disposing buffer ${key}:`, e);
      }
    });
    this.soundPackState.soundBuffers.clear();

    this.clearDemoBuffers();
    this.soundPackState.currentPack = soundPack;
    this.soundPackState.soundGroups =
      (soundPacks as any)[soundPack]?.soundGroups || {};

    const soundNames = getAvailableSoundNames(soundPack);
    if (!soundNames?.length) {
      this.soundPackState.currentPack = null;
      return false;
    }

    try {
      await this._loadPackSounds(soundPack);
      return true;
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error during batch sound loading:`,
        (error as Error).message,
      );
      return false;
    }
  }

  private async _loadPackSounds(soundPack: string): Promise<void> {
    await Promise.all(
      getAvailableSoundNames(soundPack).map(async (name: string) => {
        if (this.soundPackState.soundBuffers.has(name)) {
          return;
        }
        const buffer = await this._loadAndDecodeSound(
          getSoundModuleId(soundPack, name),
          `${soundPack}/${name}`,
        );
        // Packs share sound names, so a late sound must not end up in the next pack
        if (buffer && this.soundPackState.currentPack === soundPack) {
          this.soundPackState.soundBuffers.set(name, buffer);
        }
      }),
    );
  }

  onSoundEvent(listener: (event: SoundEvent) => void) {
    this.soundListeners.add(listener);
  }

  offSoundEvent(listener: (event: SoundEvent) => void) {
    this.soundListeners.delete(listener);
  }

  private _emitSoundEvent(event: SoundEvent) {
    this.soundListeners.forEach(listener => listener(event));
  }

  markVideoAdPlayed(): void {
    this.needsAudioRecovery = true;
  }

  isAudioRecoveryNeeded(): boolean {
    return this.needsAudioRecovery;
  }

  async recoverFromVideoAdAudioIssue(): Promise<void> {
    if (!this.audioRecovery) {
      this.audioRecovery = this._rebuildAudio().finally(() => {
        this.audioRecovery = null;
      });
    }
    return this.audioRecovery;
  }

  private async _rebuildAudio(): Promise<void> {
    if (!this.audioContext) {
      return;
    }

    try {
      const {isPlaying, onTickCallback, bpm, currentSound, volume} =
        this.metronomeState;

      await this.stopAllSounds();
      const request = this.metronomeRequest;

      const oldContext = this.audioContext;
      this.audioContext = createEngine();

      this.soundPackState.soundBuffers.clear();

      this.metronomeState.soundBuffers.clear();

      this._initializeMetronomeGainNode();

      if (Platform.OS === 'android') {
        await this._ensureAndroidAudioContextReady();
      }

      await oldContext.close();
      this.needsAudioRecovery = false;

      // Load the whole pack again right away. Otherwise every pad is late the
      // first time it is hit after an ad.
      if (this.soundPackState.currentPack) {
        this._loadPackSounds(this.soundPackState.currentPack).catch(error => {
          console.warn(`${LOG_PREFIX} Error reloading sounds:`, error);
        });
      }

      // Not if stop or start was pressed while the engine was being rebuilt:
      // the metronome would tick on with its button showing "play".
      if (isPlaying && onTickCallback && request === this.metronomeRequest) {
        await this.startMetronome(bpm, onTickCallback, currentSound, volume);
      }
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Failed to recover from video ad audio issue:`,
        error,
      );
    }
  }

  async playSound(soundPack: string, soundName: string): Promise<boolean> {
    await this._ensureInitialized();

    if (this.needsAudioRecovery) {
      await this.recoverFromVideoAdAudioIssue();
    }

    if (this.soundPackState.currentPack !== soundPack) {
      const switched = await this.setSoundPack(soundPack);
      if (!switched) {
        return false;
      }
    }

    const groupName = this._findGroupForSound(soundName);
    this._stopPreviousSound(soundName, groupName);

    let audioBuffer = this.soundPackState.soundBuffers.get(soundName);
    if (!audioBuffer) {
      const moduleId = getSoundModuleId(soundPack, soundName);
      const loadedBuffer = await this._loadAndDecodeSound(
        moduleId,
        `${soundPack}/${soundName}`,
      );
      if (loadedBuffer) {
        audioBuffer = loadedBuffer;
        this.soundPackState.soundBuffers.set(soundName, loadedBuffer);
      } else {
        return false;
      }
    }

    try {
      if (this.audioContext!.state === 'suspended') {
        await this.audioContext!.resume();
      }

      const source = this.audioContext!.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.audioContext!.destination);

      const playInstanceId = ++this.playInstanceCounter;

      this._emitSoundEvent({
        type: 'start',
        soundName,
        soundPack,
        duration: audioBuffer.duration,
        playInstanceId,
      });

      if (groupName) {
        this.soundPackState.activeGroupSources.set(groupName, source);
        source.onEnded = () => {
          if (
            this.soundPackState.activeGroupSources.get(groupName) === source
          ) {
            this.soundPackState.activeGroupSources.delete(groupName);
          }
          this._emitSoundEvent({
            type: 'end',
            soundName,
            soundPack,
            playInstanceId,
          });
        };
      } else {
        this.soundPackState.activeSingleSources.set(soundName, source);
        source.onEnded = () => {
          if (
            this.soundPackState.activeSingleSources.get(soundName) === source
          ) {
            this.soundPackState.activeSingleSources.delete(soundName);
          }
          this._emitSoundEvent({
            type: 'end',
            soundName,
            soundPack,
            playInstanceId,
          });
        };
      }

      source.start();
      return true;
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error playing sound:`,
        (error as Error).message,
      );
      return false;
    }
  }

  async startMetronome(
    bpm: number,
    onTick: () => void,
    soundName: string = 'tick',
    volume: number = 1,
  ): Promise<void> {
    if (this.metronomeState.timerId) {
      this.updateBpm(bpm);
      this.updateVolume(volume);
      return;
    }

    if (bpm <= 0) {
      return;
    }

    const request = ++this.metronomeRequest;

    await this._ensureInitialized();
    await this._loadMetronomeSound(soundName);

    const buffer = this.metronomeState.soundBuffers.get(soundName);
    if (!buffer || request !== this.metronomeRequest) {
      return;
    }

    this._clearMetronome();

    this.metronomeState.bpm = bpm;
    this.metronomeState.onTickCallback = onTick;
    this.metronomeState.currentSound = soundName;
    this.metronomeState.isPlaying = true;
    this.metronomeState.volume = volume;

    if (this.metronomeState.gainNode) {
      this.metronomeState.gainNode.gain.setValueAtTime(
        volume,
        this.audioContext!.currentTime,
      );
    }

    if (this.audioContext!.state === 'suspended') {
      await this.audioContext!.resume();
      if (request !== this.metronomeRequest) {
        return;
      }
    }

    this.metronomeState.nextBeatTime = this.audioContext!.currentTime + 0.1;
    this._metronomeScheduler();
  }

  async stopMetronome(): Promise<void> {
    this.metronomeRequest++;
    this._clearMetronome();
  }

  private _clearMetronome(): void {
    if (this.metronomeState.timerId) {
      clearTimeout(this.metronomeState.timerId);
      this.metronomeState.timerId = null;
    }

    this.metronomeState.onTickCallback = null;
    this.metronomeState.isPlaying = false;

    this.metronomeState.activeSourceNodes.forEach(node => {
      try {
        node.stop();
      } catch (e) {}
    });
    this.metronomeState.activeSourceNodes.clear();
  }

  updateBpm(newBpm: number): void {
    this.metronomeState.bpm = newBpm;
  }

  updateVolume(newVolume: number): void {
    this.metronomeState.volume = newVolume;
    if (this.metronomeState.gainNode && this.audioContext) {
      this.metronomeState.gainNode.gain.setValueAtTime(
        newVolume,
        this.audioContext.currentTime,
      );
    }
  }

  async updateSound(newSound: string): Promise<void> {
    if (this.metronomeState.currentSound !== newSound) {
      await this._loadMetronomeSound(newSound);
      this.metronomeState.currentSound = newSound;
    }
  }

  /** Resolves true only when the demo has played to its end. */
  async playDemo(packId: string): Promise<boolean | Promise<boolean>> {
    if (!packId) {
      return false;
    }

    await this._ensureInitialized();

    try {
      await this.stopDemo();
      const request = this.demoRequest;

      const pack = (soundPacks as any)[packId];
      if (!pack?.demo) {
        return false;
      }

      const buffer = await this._loadDemoBuffer(packId, pack.demo);
      if (!buffer) {
        return false;
      }

      if (this.audioContext!.state === 'suspended') {
        await this.audioContext!.resume();
      }

      // Stopped, or another demo was started, while this one was loading.
      // Like any stopped demo it never finishes, so the caller keeps waiting
      // and does not reset the play button of the newer demo.
      if (request !== this.demoRequest) {
        return new Promise<boolean>(() => {});
      }

      const source = this.audioContext!.createBufferSource();
      source.buffer = buffer;
      source.connect(this.audioContext!.destination);

      const playPromise = new Promise<boolean>(resolve => {
        source.onEnded = () => {
          if (this.demoState.activeSource === source) {
            this.demoState.activeSource = null;
            this.demoState.isPlaying = false;
            resolve(true);
          }
        };
      });

      source.start();
      this.demoState.activeSource = source;
      this.demoState.isPlaying = true;

      return playPromise;
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error playing demo:`,
        (error as Error).message,
      );
      this.demoState.activeSource = null;
      this.demoState.isPlaying = false;
      return false;
    }
  }

  async stopDemo(): Promise<void> {
    this.demoRequest++;
    if (this.demoState.activeSource) {
      try {
        this.demoState.activeSource.stop();
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} Error stopping demo:`,
          (error as Error).message,
        );
      } finally {
        this.demoState.activeSource = null;
        this.demoState.isPlaying = false;
      }
    }
  }

  async stopAllSounds(): Promise<void> {
    await this.stopMetronome();
    await this.stopDemo();
    this._stopPads();
  }

  private _stopPads(): void {
    this.soundPackState.activeGroupSources.forEach(source => {
      try {
        source.stop();
      } catch (e) {}
    });
    this.soundPackState.activeGroupSources.clear();

    this.soundPackState.activeSingleSources.forEach(source => {
      try {
        source.stop();
      } catch (e) {}
    });
    this.soundPackState.activeSingleSources.clear();
  }

  clearDemoBuffers(): void {
    try {
      this.demoState.buffers.clear();
    } catch (e) {
      console.warn(`${LOG_PREFIX} Error clearing demo buffers:`, e);
    }
  }

  private async _ensureInitialized(): Promise<void> {
    if (!this.audioContext) {
      throw new Error('AudioContextNotAvailable');
    }
  }

  private async _loadAndDecodeSound(
    soundModuleId: any,
    soundIdentifier: string = 'UnknownSound',
  ): Promise<AudioBuffer | null> {
    if (!soundModuleId) {
      return null;
    }

    // For Android release builds, try loading directly from assets directory first
    if (Platform.OS === 'android' && this.audioContext) {
      try {
        const arrayBuffer = await this._loadFromAndroidAssets(soundIdentifier);
        if (arrayBuffer) {
          if (this.audioContext.state === 'suspended') {
            await this.audioContext.resume();
          }
          return await this.audioContext.decodeAudioData(arrayBuffer);
        }
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} Android assets loading failed for ${soundIdentifier}:`,
          (error as Error).message,
        );
      }
    }

    // Fallback to Image.resolveAssetSource for other platforms or if Android assets fail
    let assetSource;
    try {
      assetSource = Image.resolveAssetSource(soundModuleId);
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Failed to resolve asset source for ${soundIdentifier}:`,
        (error as Error).message,
      );
      return null;
    }

    if (!assetSource?.uri) {
      return null;
    }

    try {
      const response = await fetch(assetSource.uri);
      if (!response.ok) {
        throw new Error(
          `Failed with status ${response.status}: ${response.statusText}`,
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      if (!this.audioContext || this.audioContext.state === 'closed') {
        throw new Error('AudioContextUnavailableForDecoding');
      }

      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      return await this.audioContext.decodeAudioData(arrayBuffer);
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error loading/decoding ${soundIdentifier}:`,
        (error as Error).message,
      );
      return null;
    }
  }

  private async _loadFromAndroidAssets(
    soundIdentifier: string,
  ): Promise<ArrayBuffer | null> {
    try {
      let assetPath: string;

      if (soundIdentifier.startsWith('demo-')) {
        const packName = soundIdentifier.replace('demo-', '');
        assetPath = `sounds/packs/${packName}/demo.mp3`;
      } else if (soundIdentifier.includes('/')) {
        const [packName, soundName] = soundIdentifier.split('/');
        if (packName === 'metronome') {
          assetPath = `sounds/metronome/${soundName}.mp3`;
        } else {
          assetPath = `sounds/packs/${packName}/samples/${soundName}.mp3`;
        }
      } else {
        assetPath = `sounds/metronome/${soundIdentifier}.mp3`;
      }

      try {
        const fileUri = await AudioAssetLoader.copyAudioAssetToCache(assetPath);
        const response = await fetch(fileUri);
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`);
        }
        return await response.arrayBuffer();
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} Native Android asset loading failed for ${assetPath}:`,
          (error as Error).message,
        );
      }

      return null;
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} Native Android assets loading error:`,
        (error as Error).message,
      );
      return null;
    }
  }

  private _findGroupForSound(soundName: string): string | null {
    for (const group in this.soundPackState.soundGroups) {
      if (this.soundPackState.soundGroups[group].includes(soundName)) {
        return group;
      }
    }
    return null;
  }

  private _stopPreviousSound(
    soundName: string,
    groupName: string | null,
  ): void {
    if (groupName) {
      if (this.soundPackState.activeGroupSources.has(groupName)) {
        const oldSource = this.soundPackState.activeGroupSources.get(groupName);
        try {
          oldSource?.stop();
        } catch (e) {}
      }
    } else {
      if (this.soundPackState.activeSingleSources.has(soundName)) {
        const oldSource =
          this.soundPackState.activeSingleSources.get(soundName);
        try {
          oldSource?.stop();
        } catch (e) {}
      }
    }
  }

  private _initializeMetronomeGainNode(): void {
    if (this.audioContext) {
      this.metronomeState.gainNode = this.audioContext.createGain();
      this.metronomeState.gainNode.connect(this.audioContext.destination);
      this.metronomeState.gainNode.gain.setValueAtTime(
        this.metronomeState.volume,
        this.audioContext.currentTime,
      );
    }
  }

  private async _loadMetronomeSound(
    soundName: string,
  ): Promise<AudioBuffer | null> {
    if (this.metronomeState.soundBuffers.has(soundName)) {
      return this.metronomeState.soundBuffers.get(soundName) || null;
    }

    await this._ensureInitialized();
    const tickModuleId = getSoundModuleId('metronome', soundName);
    const buffer = await this._loadAndDecodeSound(
      tickModuleId,
      `metronome/${soundName}`,
    );

    if (buffer) {
      this.metronomeState.soundBuffers.set(soundName, buffer);
    }

    return buffer;
  }

  private _metronomeScheduler(): void {
    while (
      this.metronomeState.nextBeatTime <
      this.audioContext!.currentTime + this.metronomeState.scheduleAheadTime
    ) {
      this._scheduleMetronomeTick(this.metronomeState.nextBeatTime).catch(
        error => {
          console.error(
            `${LOG_PREFIX} Error in metronome tick scheduling:`,
            error,
          );
        },
      );
      this.metronomeState.nextBeatTime += 60.0 / this.metronomeState.bpm;
    }

    this.metronomeState.timerId = setTimeout(
      () => this._metronomeScheduler(),
      this.metronomeState.schedulerLookahead,
    );
  }

  private async _scheduleMetronomeTick(time: number): Promise<void> {
    let buffer = this.metronomeState.soundBuffers.get(
      this.metronomeState.currentSound,
    );

    if (!buffer) {
      const reloadedBuffer = await this._loadMetronomeSound(
        this.metronomeState.currentSound,
      );
      buffer = reloadedBuffer || undefined;
    }

    if (!buffer || !this.metronomeState.gainNode) {
      return;
    }

    try {
      const source = this.audioContext!.createBufferSource();
      source.buffer = buffer;
      source.connect(this.metronomeState.gainNode);
      source.start(time);

      if (this.metronomeState.onTickCallback) {
        const delay = (time - this.audioContext!.currentTime) * 1000;
        setTimeout(this.metronomeState.onTickCallback, Math.max(0, delay));
      }

      this.metronomeState.activeSourceNodes.add(source);
      source.onEnded = () =>
        this.metronomeState.activeSourceNodes.delete(source);
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error scheduling metronome tick:`,
        (error as Error).message,
      );
    }
  }

  private async _loadDemoBuffer(
    packId: string,
    demoModuleId: any,
  ): Promise<AudioBuffer | null> {
    const cachedBuffer = this.demoState.buffers.get(packId);
    if (cachedBuffer) {
      return cachedBuffer;
    }

    // For Android release builds, try loading demo directly from assets directory first
    if (Platform.OS === 'android' && this.audioContext) {
      try {
        const arrayBuffer = await this._loadFromAndroidAssets(`demo-${packId}`);
        if (arrayBuffer) {
          if (this.audioContext.state === 'suspended') {
            await this.audioContext.resume();
          }
          const buffer = await this.audioContext.decodeAudioData(arrayBuffer);
          this.demoState.buffers.set(packId, buffer);
          return buffer;
        }
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} Android demo assets loading failed for ${packId}:`,
          (error as Error).message,
        );
      }
    }

    // Fallback to Image.resolveAssetSource for other platforms or if Android assets fail
    try {
      const assetSource = Image.resolveAssetSource(demoModuleId);
      if (!assetSource?.uri) {
        return null;
      }

      const response = await fetch(assetSource.uri);
      if (!response.ok) {
        throw new Error(`Failed to fetch demo: ${response.statusText}`);
      }

      const arrayBuffer = await response.arrayBuffer();

      if (this.audioContext!.state === 'suspended') {
        await this.audioContext!.resume();
      }

      const buffer = await this.audioContext!.decodeAudioData(arrayBuffer);
      this.demoState.buffers.set(packId, buffer);
      return buffer;
    } catch (error) {
      console.error(
        `${LOG_PREFIX} Error loading demo buffer:`,
        (error as Error).message,
      );
      return null;
    }
  }
}

export default new AudioService();
