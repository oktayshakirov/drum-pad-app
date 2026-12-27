import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
} from 'react';
import {Platform} from 'react-native';
import type {CustomerInfo} from 'react-native-purchases';
import RevenueCatUI, {
  PAYWALL_RESULT,
} from 'react-native-purchases-ui';
import {
  configureRevenueCat,
  getCustomerInfo,
  canOpenPaywall,
  restorePurchases,
  hasLifetimeEntitlement,
  type RevenueCatError,
} from '../services/revenueCat';
import {ENTITLEMENT_LIFETIME} from '../constants/revenueCat';
import {whileOwnScreen} from '../components/ads/ownScreen';

export interface UseRevenueCatResult {
  /** User owns the lifetime entitlement (all packs + no ads). */
  isLifetime: boolean;
  customerInfo: CustomerInfo | null;
  loading: boolean;
  error: RevenueCatError | null;
  refresh: () => Promise<void>;
  showPaywall: () => Promise<void>;
  showPaywallIfNeeded: () => Promise<boolean>;
  restore: () => Promise<{success: boolean; error?: RevenueCatError}>;
  isAvailable: boolean;
}

const RevenueCatContext = createContext<UseRevenueCatResult | null>(null);

function useRevenueCatImpl(): UseRevenueCatResult {
  const [customerInfo, setCustomerInfo] = useState<CustomerInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<RevenueCatError | null>(null);

  const isAvailable = Platform.OS === 'ios' || Platform.OS === 'android';

  const fetchCustomerInfo = useCallback(async () => {
    if (!isAvailable) {
      setLoading(false);
      return;
    }
    const {customerInfo: info, error: err} = await getCustomerInfo();
    setCustomerInfo(info ?? null);
    setError(err ?? null);
  }, [isAvailable]);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      if (!isAvailable) {
        setLoading(false);
        return;
      }
      const {ok, error: configError} = await configureRevenueCat();
      if (cancelled) {
        return;
      }
      if (!ok && configError) {
        setError(configError);
        setLoading(false);
        return;
      }
      await fetchCustomerInfo();
      if (!cancelled) {
        setLoading(false);
      }
    }

    init();
    return () => {
      cancelled = true;
    };
  }, [isAvailable, fetchCustomerInfo]);

  const refresh = useCallback(async () => {
    if (!isAvailable) {
      return;
    }
    setLoading(true);
    await fetchCustomerInfo();
    setLoading(false);
  }, [isAvailable, fetchCustomerInfo]);

  const showPaywall = useCallback(async () => {
    if (!isAvailable || !(await canOpenPaywall())) {
      return;
    }
    try {
      await whileOwnScreen('paywall', () =>
        RevenueCatUI.presentPaywall({displayCloseButton: true}),
      );
      await fetchCustomerInfo();
    } catch {
      await fetchCustomerInfo();
    }
  }, [isAvailable, fetchCustomerInfo]);

  // Opens by itself on the pack list, so it stays quiet when paying is impossible.
  const showPaywallIfNeeded = useCallback(async (): Promise<boolean> => {
    if (!isAvailable || !(await canOpenPaywall(true))) {
      return false;
    }
    try {
      const result = await whileOwnScreen('paywall', () =>
        RevenueCatUI.presentPaywallIfNeeded({
          requiredEntitlementIdentifier: ENTITLEMENT_LIFETIME,
          displayCloseButton: true,
        }),
      );
      await fetchCustomerInfo();
      return result !== PAYWALL_RESULT.NOT_PRESENTED;
    } catch {
      await fetchCustomerInfo();
      return false;
    }
  }, [isAvailable, fetchCustomerInfo]);

  const restore = useCallback(async () => {
    if (!isAvailable) {
      return {
        success: false,
        error: {
          code: 'UNSUPPORTED',
          message: 'Not available on this platform.',
        },
      };
    }
    setLoading(true);
    const {customerInfo: info, error: err} = await restorePurchases();
    setCustomerInfo(info ?? null);
    setError(err ?? null);
    setLoading(false);
    return {success: Boolean(info && !err), error: err ?? undefined};
  }, [isAvailable]);

  const isLifetime = hasLifetimeEntitlement(customerInfo);

  return {
    isLifetime,
    customerInfo,
    loading,
    error,
    refresh,
    showPaywall,
    showPaywallIfNeeded,
    restore,
    isAvailable,
  };
}

export function RevenueCatProvider({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const value = useRevenueCatImpl();
  return React.createElement(
    RevenueCatContext.Provider,
    {value},
    children,
  );
}

export function useRevenueCat(): UseRevenueCatResult {
  const ctx = useContext(RevenueCatContext);
  if (!ctx) {
    throw new Error('useRevenueCat must be used within RevenueCatProvider');
  }
  return ctx;
}
