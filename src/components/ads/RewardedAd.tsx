import {
  RewardedAd,
  RewardedAdEventType,
  AdEventType,
} from 'react-native-google-mobile-ads';
import {getAdUnitId, isGoogleMobileAdsInitialized} from './adConfig';
import AsyncStorage from '@react-native-async-storage/async-storage';
import AudioService from '../../services/AudioService';
import {ownScreenClosed, ownScreenOpened} from './ownScreen';

let rewardedAd: RewardedAd | null = null;
let isAdLoaded = false;
let rewardEarned = false;
let retryCount = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
let adCompletionCallback:
  | ((success: boolean, rewardEarned: boolean) => void)
  | null = null;

async function updateRewardedAdShownTime() {
  try {
    await AsyncStorage.setItem(
      'lastAdShownTime_rewarded',
      Date.now().toString(),
    );
  } catch (error) {
    console.error('Failed to update rewarded ad shown time:', error);
  }
}

// Without a retry, one failed load (no network at start, for example) means no
// pack can be unlocked with a video until the app is restarted.
function retryLater() {
  if (retryTimer) {
    return;
  }
  const delay =
    RETRY_DELAYS_MS[Math.min(retryCount, RETRY_DELAYS_MS.length - 1)];
  retryCount++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    initializeRewardedAd().catch(console.error);
  }, delay);
}

export async function initializeRewardedAd() {
  if (!isGoogleMobileAdsInitialized()) {
    return new Promise<void>(resolve => {
      const checkInitialization = () => {
        if (isGoogleMobileAdsInitialized()) {
          initializeRewardedAd().then(resolve);
        } else {
          setTimeout(checkInitialization, 1000);
        }
      };
      checkInitialization();
    });
  }

  if (rewardedAd) {
    rewardedAd.removeAllListeners();
  }

  isAdLoaded = false;
  rewardEarned = false;

  const consent = await AsyncStorage.getItem('trackingConsent');
  const requestNonPersonalizedAdsOnly = consent !== 'granted';

  const adUnitId = getAdUnitId('rewarded');

  rewardedAd = RewardedAd.createForAdRequest(adUnitId!, {
    requestNonPersonalizedAdsOnly,
  });

  rewardedAd.addAdEventListener(RewardedAdEventType.LOADED, () => {
    isAdLoaded = true;
    retryCount = 0;
  });

  rewardedAd.addAdEventListener(RewardedAdEventType.EARNED_REWARD, _reward => {
    rewardEarned = true;
  });

  rewardedAd.addAdEventListener(AdEventType.OPENED, () => {});

  rewardedAd.addAdEventListener(AdEventType.CLOSED, async () => {
    ownScreenClosed('rewarded');
    await updateRewardedAdShownTime();

    if (adCompletionCallback) {
      adCompletionCallback(true, rewardEarned);
      adCompletionCallback = null;
    }

    rewardedAd = null;
    isAdLoaded = false;
    rewardEarned = false;

    initializeRewardedAd();
  });

  rewardedAd.addAdEventListener(AdEventType.ERROR, _error => {
    ownScreenClosed('rewarded');
    if (adCompletionCallback) {
      adCompletionCallback(false, false);
      adCompletionCallback = null;
    }

    isAdLoaded = false;
    rewardEarned = false;
    retryLater();
  });

  try {
    await rewardedAd.load();
  } catch (error) {
    console.error('Error loading rewarded ad:', error);
    isAdLoaded = false;
  }
}

export async function showRewardedAd(): Promise<{
  success: boolean;
  rewardEarned: boolean;
}> {
  if (!rewardedAd || !isAdLoaded) {
    throw new Error('No rewarded ad available');
  }

  return new Promise((resolve, reject) => {
    adCompletionCallback = (success: boolean) => {
      if (success) {
        resolve({success: true, rewardEarned});
      } else {
        reject(new Error('Ad failed to show properly'));
      }
    };

    try {
      AudioService.markVideoAdPlayed();
      ownScreenOpened('rewarded');
      rewardedAd!.show();
    } catch (error) {
      ownScreenClosed('rewarded');
      adCompletionCallback = null;
      reject(error);
    }
  });
}

export function isRewardedAdReady(): boolean {
  return isAdLoaded;
}

export default null;
