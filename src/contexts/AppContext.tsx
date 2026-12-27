import React, {
  createContext,
  useState,
  useEffect,
  useContext,
  useCallback,
} from 'react';
import {AppState as DeviceAppState, Platform} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import AudioService from '../services/AudioService';
import {SOUND_PACKS} from '../utils/soundUtils';
import {soundPacks} from '../assets/sounds';
import {MetronomeSound} from '../assets/sounds/metronome';
import {
  AppContextType,
  AppState,
  AppProviderProps,
  MetronomeColor,
} from '../types/appContext';
import {loadAppOpenAd} from '../components/ads/AppOpenAd';
import {initializeRewardedAd} from '../components/ads/RewardedAd';
import {initializeInterstitial} from '../components/ads/InterstitialAd';
import {UnlockService} from '../services/UnlockService';
import {useRevenueCat} from '../hooks/useRevenueCat';

const LAST_PACK_KEY = 'lastSoundPack';

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<AppProviderProps> = ({children}) => {
  const {isLifetime} = useRevenueCat();
  const [state, setState] = useState<AppState>({
    currentSoundPack: '',
    isLoading: true,
    bpm: 120,
    metronomeSound: 'tick',
    metronomeVolume: 1,
    metronomeColor: 'white',
    audioContext: null,
  });

  const initializeAudioContext = useCallback(async (): Promise<void> => {
    try {
      const context = AudioService.openEngine();
      await AudioService.waitForAndroidAudioReady();
      setState(prev => ({...prev, audioContext: context}));

      try {
        await UnlockService.initialize();

        const unlockedPacks = UnlockService.getUnlockedPacks();
        if (unlockedPacks.size > 0) {
          const soundPackIds = Object.keys(SOUND_PACKS);
          const lastPack = await AsyncStorage.getItem(LAST_PACK_KEY);
          const startPack =
            lastPack && SOUND_PACKS[lastPack] && unlockedPacks.has(lastPack)
              ? lastPack
              : soundPackIds.find(id => unlockedPacks.has(id));
          if (startPack) {
            setState(prev => ({...prev, currentSoundPack: startPack}));
          }
        }
      } catch (error) {
        // Handle error silently - don't set a fallback pack
      }
    } catch (error) {
      // Handle error silently - don't set a fallback pack
    } finally {
      setState(prev => ({...prev, isLoading: false}));
    }
  }, []);

  const loadSoundPack = useCallback(
    async (packId: string): Promise<void> => {
      if (!state.audioContext) {
        return;
      }

      setState(prev => ({...prev, isLoading: true}));

      try {
        await AudioService.setSoundPack(packId);

        const pack = soundPacks[packId];
        if (pack?.bpm) {
          const packBpm = parseInt(String(pack.bpm), 10);
          setState(prev => ({...prev, bpm: packBpm}));
          AudioService.updateBpm(packBpm);
        }
      } catch (error) {
        console.error('AppContext: Error loading sound pack:', error);
      } finally {
        setState(prev => ({...prev, isLoading: false}));
      }
    },
    [state.audioContext],
  );

  const handleSoundPackChange = useCallback(
    async (newPackId: string): Promise<void> => {
      if (
        newPackId === state.currentSoundPack ||
        state.isLoading ||
        !state.audioContext
      ) {
        return;
      }

      try {
        await AudioService.stopAllSounds();
        const success = await AudioService.setSoundPack(newPackId);

        if (success) {
          setState(prev => ({...prev, currentSoundPack: newPackId}));
          AsyncStorage.setItem(LAST_PACK_KEY, newPackId).catch(() => {});

          const pack = soundPacks[newPackId];
          if (pack?.bpm) {
            const packBpm = parseInt(String(pack.bpm), 10);
            setState(prev => ({...prev, bpm: packBpm}));
            AudioService.updateBpm(packBpm);
          }
        } else {
          console.warn(
            'AppContext: Failed to set new sound pack in AudioService.',
          );
        }
      } catch (error) {
        console.error('AppContext: Error changing sound pack:', error);
      }
    },
    [state.currentSoundPack, state.isLoading, state.audioContext],
  );

  const setBpm = useCallback((newBpm: number): void => {
    AudioService.updateBpm(newBpm);
    setState(prev => ({...prev, bpm: newBpm}));
  }, []);

  const setMetronomeVolume = useCallback((newVolume: number): void => {
    AudioService.updateVolume(newVolume);
    setState(prev => ({...prev, metronomeVolume: newVolume}));
  }, []);

  const setMetronomeColor = useCallback((color: MetronomeColor): void => {
    setState(prev => ({...prev, metronomeColor: color}));
  }, []);

  const handleMetronomeSoundChange = useCallback(
    async (newSound: MetronomeSound): Promise<void> => {
      try {
        await AudioService.updateSound(newSound);
        setState(prev => ({...prev, metronomeSound: newSound}));
      } catch (error) {
        console.error('AppContext: Error updating metronome sound:', error);
      }
    },
    [],
  );

  useEffect(() => {
    initializeAudioContext();
  }, [initializeAudioContext]);

  // On iPhone the system does this, and the metronome may go on there.
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return;
    }
    const subscription = DeviceAppState.addEventListener('change', next => {
      if (next === 'background') {
        AudioService.pauseEngine();
      } else if (next === 'active') {
        AudioService.resumeEngine();
      }
    });
    return () => {
      subscription.remove();
      AudioService.pauseEngine();
    };
  }, []);

  useEffect(() => {
    if (state.audioContext && state.currentSoundPack) {
      void loadSoundPack(state.currentSoundPack);
    }
  }, [state.audioContext, state.currentSoundPack, loadSoundPack]);

  useEffect(() => {
    if (state.audioContext && !state.isLoading && !isLifetime) {
      const initializeAds = async () => {
        try {
          await Promise.allSettled([
            loadAppOpenAd(),
            initializeRewardedAd(),
            initializeInterstitial(),
          ]);
        } catch (error) {
          console.error('Error initializing ads:', error);
        }
      };

      setTimeout(initializeAds, 1000);
    }
  }, [state.audioContext, state.isLoading, isLifetime]);

  useEffect(() => {
    if (isLifetime) {
      UnlockService.unlockAllPacks().catch(() => {});
    }
  }, [isLifetime]);

  const contextValue: AppContextType = {
    currentSoundPack: state.currentSoundPack,
    setCurrentSoundPack: handleSoundPackChange,
    isLoading: state.isLoading,
    availableSoundPacks: Object.values(SOUND_PACKS),

    bpm: state.bpm,
    setBpm,
    metronomeSound: state.metronomeSound,
    setMetronomeSound: handleMetronomeSoundChange,
    metronomeVolume: state.metronomeVolume,
    setMetronomeVolume,
    metronomeColor: state.metronomeColor,
    setMetronomeColor,

    audioContext: state.audioContext,
  };

  return (
    <AppContext.Provider value={contextValue}>{children}</AppContext.Provider>
  );
};

export const useAppContext = (): AppContextType => {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
};

export {AppContext};
