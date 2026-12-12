import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, AppState, KeyboardAvoidingView, Linking, Platform,
  Pressable, RefreshControl, ScrollView, StatusBar, StyleSheet, Text, TextInput, View,
} from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { SafeAreaView } from 'react-native-safe-area-context';

const URL = process.env.EXPO_PUBLIC_SUPABASE_URL || Constants.expoConfig?.extra?.supabaseUrl || '';
const KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || Constants.expoConfig?.extra?.supabasePublishableKey || '';
const SESSION_KEY = 'nearkart-rider-session-v1';
const LOCATION_TASK = 'nearkart-rider-background-location';
const C = { bg: '#07172f', panel: '#102b49', panel2: '#163757', line: '#294768', text: '#f3f7ff', muted: '#a9bdd8', cyan: '#20c5df', green: '#00c99a', red: '#ff647c', amber: '#ffbd59' };

let activeSession = null;

async function saveSession(value) {
  activeSession = value;
  if (value) await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(value));
  else await SecureStore.deleteItemAsync(SESSION_KEY);
}

async function rawRequest(path, method, body, token) {
  if (!URL || !KEY) throw new Error('Supabase project configuration is missing.');
  const headers = { apikey: KEY, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(URL + path, { method: method || 'GET', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await response.json(); } catch (_) {}
  if (!response.ok) {
    const error = new Error(data?.message || data?.msg || data?.error_description || data?.error || ('Request failed (' + response.status + ')'));
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

async function refreshStoredSession(session) {
  if (!session?.refresh_token) return null;
  const next = await rawRequest('/auth/v1/token?grant_type=refresh_token', 'POST', { refresh_token: session.refresh_token }, null);
  const updated = { access_token: next.access_token, refresh_token: next.refresh_token || session.refresh_token, user: next.user || session.user, expires_at: Date.now() + Number(next.expires_in || 3600) * 1000 };
  await saveSession(updated);
  return updated;
}

async function api(path, options = {}) {
  let session = activeSession;
  if (session?.expires_at && session.expires_at < Date.now() + 60000) {
    try { session = await refreshStoredSession(session); } catch (_) {}
  }
  try {
    return await rawRequest(path, options.method || 'GET', options.body, session?.access_token || null);
  } catch (error) {
    if (error.status === 401 && session?.refresh_token) {
      const renewed = await refreshStoredSession(session);
      return rawRequest(path, options.method || 'GET', options.body, renewed?.access_token || null);
    }
    throw error;
  }
}

const rpc = (name, args = {}) => api('/rest/v1/rpc/' + name, { method: 'POST', body: args });
const toArray = value => Array.isArray(value) ? value : (Array.isArray(value?.data) ? value.data : []);
const messageOf = error => {
  const value = String(error?.message || error || 'Something went wrong');
  if (/invalid login credentials/i.test(value)) return 'Email ya password galat hai.';
  if (/email not confirmed/i.test(value)) return 'Pehle email inbox mein confirmation link open karo, phir login karo.';
  if (/network request failed|fetch failed/i.test(value)) return 'Internet connection check karke dobara try karo.';
  return value;
};

async function uploadRiderLocation(session, coords) {
  if (!session?.access_token || !session?.user?.id || !coords) return;
  const latitude = Number(coords.latitude);
  const longitude = Number(coords.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;
  await rawRequest('/rest/v1/rpc/rider_update_location', 'POST', {
    p_latitude: latitude,
    p_longitude: longitude,
  }, session.access_token);
}

async function updateBackgroundLocation(locations) {
  const last = Array.isArray(locations) ? locations[locations.length - 1] : null;
  if (!last?.coords) return;
  const stored = await SecureStore.getItemAsync(SESSION_KEY);
  if (!stored) return;
  let session;
  try { session = JSON.parse(stored); } catch (_) { return; }
  try {
    await uploadRiderLocation(session, last.coords);
  } catch (error) {
    if (error.status === 401 && session?.refresh_token) {
      try {
        const next = await refreshStoredSession(session);
        await uploadRiderLocation(next, last.coords);
      } catch (_) {}
    }
  }
}

if (!TaskManager.isTaskDefined(LOCATION_TASK)) {
  TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
    if (error) return;
    await updateBackgroundLocation(data?.locations || []);
  });
}

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowAlert: true, shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

function Button({ title, onPress, kind = 'primary', disabled = false, small = false }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} style={({ pressed }) => [
      styles.button, kind === 'danger' && styles.buttonDanger, kind === 'ghost' && styles.buttonGhost,
      small && styles.buttonSmall, disabled && styles.disabled, pressed && !disabled && { opacity: 0.82 },
    ]}>
      <Text style={[styles.buttonText, kind === 'ghost' && styles.buttonGhostText]}>{title}</Text>
    </Pressable>
  );
}

function Field({ label, value, onChangeText, secureTextEntry, keyboardType, maxLength, autoCapitalize = 'none' }) {
  return (
    <View style={styles.fieldWrap}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        value={value} onChangeText={onChangeText} secureTextEntry={secureTextEntry}
        keyboardType={keyboardType || 'default'} maxLength={maxLength} autoCapitalize={autoCapitalize}
        autoCorrect={false} placeholderTextColor="#7890aa" style={styles.input}
      />
    </View>
  );
}

function Card({ children, style }) {
  return <View style={[styles.card, style]}>{children}</View>;
}

function RouteLink({ pickupLat, pickupLon, dropLat, dropLon }) {
  const values = [pickupLat, pickupLon, dropLat, dropLon].map(Number);
  if (!values.every(Number.isFinite)) return null;
  const url = 'https://www.google.com/maps/dir/?api=1&origin=' + values[0] + ',' + values[1] + '&destination=' + values[2] + ',' + values[3] + '&travelmode=driving';
  return <Button title="Open pickup → drop route" kind="ghost" small onPress={() => Linking.openURL(url)} />;
}

export default function App() {
  const [session, setSession] = useState(null);
  const [authMode, setAuthMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [signupName, setSignupName] = useState('');
  const [signupPhone, setSignupPhone] = useState('');
  const [vehicleType, setVehicleType] = useState('Bike');
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authMessage, setAuthMessage] = useState('');
  const [profile, setProfile] = useState(null);
  const [deliveries, setDeliveries] = useState([]);
  const [requests, setRequests] = useState([]);
  const [earnings, setEarnings] = useState(null);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [shopName, setShopName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [otpValues, setOtpValues] = useState({});
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [gpsStatus, setGpsStatus] = useState('GPS not started');
  const lastRequestIds = useRef(new Set());
  const pushRegistered = useRef(false);
  const foregroundWatch = useRef(null);
  const appState = useRef(AppState.currentState);

  const syncSession = useCallback(async value => {
    await saveSession(value);
    setSession(value);
  }, []);

  const loadRiderData = useCallback(async (quiet = false) => {
    if (!activeSession) return;
    if (!quiet) setLoading(true);
    try {
      const p = await rpc('rider_get_my_profile', {});
      const current = Array.isArray(p) ? p[0] : p;
      setProfile(current || null);
      if (current?.registered) {
        const [d, r, e] = await Promise.all([
          rpc('rider_get_my_deliveries', {}),
          rpc('rider_get_my_assignment_requests', {}),
          rpc('rider_get_my_earnings', {}),
        ]);
        setDeliveries(toArray(d));
        setEarnings(Array.isArray(e) ? e[0] : e);
        const incoming = toArray(r);
        const fresh = incoming.filter(item => item.request_id && !lastRequestIds.current.has(String(item.request_id)));
        if (fresh.length && lastRequestIds.current.size) {
          try {
            await Notifications.scheduleNotificationAsync({
              content: { title: 'New NearKart delivery request', body: 'A nearby shop has sent you a delivery offer.' },
              trigger: null,
            });
          } catch (_) {}
        }
        lastRequestIds.current = new Set(incoming.map(item => String(item.request_id)));
        setRequests(incoming);
        setFullName(current.name || '');
        setPhone(current.phone || '');
      } else {
        setDeliveries([]);
        setRequests([]);
        setEarnings(null);
      }
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const stored = await SecureStore.getItemAsync(SESSION_KEY);
        if (stored) {
          const parsed = JSON.parse(stored);
          activeSession = parsed;
          if (parsed?.expires_at && parsed.expires_at < Date.now() + 60000) {
            try { await refreshStoredSession(parsed); } catch (_) {}
          }
          if (alive) setSession(activeSession);
        }
      } catch (_) {}
      if (alive) setLoading(false);
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (session) loadRiderData();
  }, [session, loadRiderData]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      const wasBackground = /inactive|background/.test(appState.current);
      appState.current = next;
      if (wasBackground && next === 'active' && activeSession) loadRiderData(true);
    });
    return () => subscription.remove();
  }, [loadRiderData]);

  useEffect(() => {
    if (!session || !profile?.registered || pushRegistered.current) return;
    let cancelled = false;
    (async () => {
      try {
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync('default', {
            name: 'NearKart Rider updates',
            importance: Notifications.AndroidImportance.MAX,
            vibrationPattern: [0, 180, 120, 180],
            sound: 'nearkart_notification.mp3',
          });
        }
        let permission = await Notifications.getPermissionsAsync();
        if (permission.status !== 'granted') permission = await Notifications.requestPermissionsAsync();
        if (permission.status !== 'granted') return;
        const token = Platform.OS === 'android'
          ? await Notifications.getDevicePushTokenAsync()
          : await Notifications.getExpoPushTokenAsync({ projectId: '3744b922-34e1-4087-841c-999a2d5549a2' });
        if (cancelled || !token?.data) return;
        await rpc('register_push_token', {
          p_token: token.data,
          p_platform: Platform.OS === 'android' ? 'android-fcm' : Platform.OS,
          p_device_name: 'NearKart Rider',
        });
        pushRegistered.current = true;
      } catch (error) {
        setMessage('Push notifications setup: ' + messageOf(error));
      }
    })();
    return () => { cancelled = true; };
  }, [session, profile?.registered]);

  useEffect(() => {
    const handleUrl = ({ url }) => {
      if (String(url || '').startsWith('nearkart-rider://auth/callback')) {
        setAuthMessage('Email confirmation link open ho gaya. Ab apne Rider account se login karo.');
      }
    };
    Linking.getInitialURL().then(url => { if (url) handleUrl({ url }); }).catch(() => {});
    const subscription = Linking.addEventListener('url', handleUrl);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!session || !profile?.registered) return;
    const timer = setInterval(() => loadRiderData(true), 15000);
    return () => clearInterval(timer);
  }, [session, profile?.registered, loadRiderData]);

  useEffect(() => {
    if (!session || !profile?.registered || !profile?.online_status) {
      if (foregroundWatch.current) {
        foregroundWatch.current.remove();
        foregroundWatch.current = null;
      }
      return;
    }
    let alive = true;
    (async () => {
      try {
        const permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') {
          setGpsStatus('Location permission denied');
          return;
        }
        const current = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.BestForNavigation });
        await uploadRiderLocation(activeSession, current.coords);
        if (alive) setGpsStatus('GPS live · ±' + Math.round(current.coords.accuracy || 0) + ' m');
        foregroundWatch.current = await Location.watchPositionAsync({
          accuracy: Location.Accuracy.BestForNavigation, timeInterval: 10000, distanceInterval: 10,
        }, async position => {
          try {
            await uploadRiderLocation(activeSession, position.coords);
            if (alive) setGpsStatus('GPS live · ±' + Math.round(position.coords.accuracy || 0) + ' m');
          } catch (error) {
            if (alive) setGpsStatus('GPS update failed: ' + messageOf(error));
          }
        });
      } catch (error) {
        if (alive) setGpsStatus(messageOf(error));
      }
    })();
    return () => {
      alive = false;
      if (foregroundWatch.current) {
        foregroundWatch.current.remove();
        foregroundWatch.current = null;
      }
    };
  }, [session, profile?.registered, profile?.online_status]);

  const authenticate = async () => {
    if (authBusy) return;
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail.includes('@') || password.length < 6) {
      setAuthMessage('Valid email aur minimum 6-character password enter karo.');
      return;
    }
    if (authMode === 'signup' && (signupName.trim().length < 2 || signupPhone.replace(/\D/g, '').length < 10)) {
      setAuthMessage('Signup ke waqt wahi full name aur 10-digit phone enter karo jo seller ko diya tha.');
      return;
    }
    setAuthBusy(true);
    setAuthMessage('');
    try {
      if (authMode === 'signup') {
        const redirect = encodeURIComponent('nearkart-rider://auth/callback');
        const result = await rawRequest('/auth/v1/signup?redirect_to=' + redirect, 'POST', {
          email: cleanEmail, password, data: {
            role: 'rider', full_name: signupName.trim(), phone: signupPhone.trim(),
            vehicle_type: vehicleType.trim() || 'Bike', vehicle_number: vehicleNumber.trim(),
          },
        }, null);
        if (result?.access_token && result?.user) {
          const next = { access_token: result.access_token, refresh_token: result.refresh_token, user: result.user, expires_at: Date.now() + Number(result.expires_in || 3600) * 1000 };
          await syncSession(next);
        } else {
          setAuthMode('login');
          setAuthMessage('Account create ho gaya. Email inbox mein NearKart Rider confirmation link open karo, phir login karo.');
        }
      } else {
        const result = await rawRequest('/auth/v1/token?grant_type=password', 'POST', { email: cleanEmail, password }, null);
        await syncSession({ access_token: result.access_token, refresh_token: result.refresh_token, user: result.user, expires_at: Date.now() + Number(result.expires_in || 3600) * 1000 });
      }
    } catch (error) {
      setAuthMessage(messageOf(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const logout = async () => {
    try {
      if (profile?.online_status && activeSession) {
        await rpc('rider_set_online_status', { p_online: false });
      }
    } catch (_) {}
    try { if (activeSession?.access_token) await api('/auth/v1/logout', { method: 'POST' }); } catch (_) {}
    try {
      if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)) await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    } catch (_) {}
    if (foregroundWatch.current) foregroundWatch.current.remove();
    foregroundWatch.current = null;
    pushRegistered.current = false;
    lastRequestIds.current = new Set();
    await syncSession(null);
    setProfile(null); setDeliveries([]); setRequests([]); setEarnings(null); setMessage('');
  };

  const activateRider = async () => {
    if (busy) return;
    if (inviteCode.length !== 4) {
      setMessage('Seller ka 4-digit code enter karo.');
      return;
    }
    setBusy('activate'); setMessage('');
    try {
      const result = await rpc('rider_complete_delivery_partner_invite', { p_code: inviteCode });
      const value = Array.isArray(result) ? result[0] : result;
      if (value?.success !== true) setMessage(value?.message || 'Seller invitation verify nahi hua.');
      else {
        setMessage('Rider account verified successfully.');
        setInviteCode('');
        await loadRiderData();
      }
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy('');
    }
  };

  const toggleOnline = async () => {
    if (busy || !profile) return;
    setBusy('online'); setMessage('');
    try {
      if (!profile.online_status) {
        const permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') throw new Error('Go Online karne ke liye location permission allow karo.');
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.BestForNavigation });
        await uploadRiderLocation(activeSession, pos.coords);
        try {
          const bg = await Location.requestBackgroundPermissionsAsync();
          if (bg.status === 'granted' && !(await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))) {
            await Location.startLocationUpdatesAsync(LOCATION_TASK, {
              accuracy: Location.Accuracy.BestForNavigation,
              timeInterval: 30000,
              distanceInterval: 25,
              pausesUpdatesAutomatically: false,
              showsBackgroundLocationIndicator: true,
              foregroundService: {
                notificationTitle: 'NearKart Rider is online',
                notificationBody: 'Your live location is used to send nearby delivery requests.',
                notificationColor: C.cyan,
              },
            });
          }
        } catch (_) {
          setGpsStatus('Background GPS permission not enabled; foreground GPS will work while app is open.');
        }
      } else {
        try {
          if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)) await Location.stopLocationUpdatesAsync(LOCATION_TASK);
        } catch (_) {}
      }
      await rpc('rider_set_online_status', { p_online: !profile.online_status });
      await loadRiderData();
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy('');
    }
  };

  const respondRequest = async (requestId, decision) => {
    if (busy) return;
    setBusy(String(requestId)); setMessage('');
    try {
      await rpc('rider_respond_delivery_request', { p_request_id: requestId, p_decision: decision });
      await loadRiderData(true);
      setMessage(decision === 'accept' ? 'Delivery request accepted.' : 'Request rejected. Next eligible rider will be notified.');
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy('');
    }
  };

  const pickup = async orderId => {
    if (busy) return;
    setBusy(orderId); setMessage('');
    try {
      await rpc('rider_mark_picked_up', { p_order_id: orderId });
      await loadRiderData(true);
      setMessage('Pickup confirmed.');
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy('');
    }
  };

  const verifyDelivery = async orderId => {
    const code = String(otpValues[orderId] || '').replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) { setMessage('Buyer ka 6-digit delivery OTP enter karo.'); return; }
    if (busy) return;
    setBusy(orderId); setMessage('');
    try {
      const result = await rpc('rider_verify_delivery_otp', { p_order_id: orderId, p_otp: code });
      const value = Array.isArray(result) ? result[0] : result;
      if (value?.success !== true) throw new Error(value?.message || 'Delivery OTP verification failed.');
      setOtpValues(prev => ({ ...prev, [orderId]: '' }));
      await loadRiderData(true);
      setMessage('Delivery OTP verified. Order delivered successfully.');
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy('');
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    await loadRiderData(true);
  };

  if (loading && !session) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color={C.cyan} /><Text style={styles.muted}>NearKart Rider loading…</Text></SafeAreaView>;
  }

  if (!session) {
    return (
      <SafeAreaView style={styles.safe}>
        <StatusBar barStyle="light-content" backgroundColor={C.bg} />
        <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView contentContainerStyle={styles.authPage} keyboardShouldPersistTaps="handled">
            <View style={styles.logo}><Text style={styles.logoIcon}>🛵</Text></View>
            <Text style={styles.brand}>NearKart <Text style={{ color: C.cyan }}>Rider</Text></Text>
            <Text style={styles.subtitle}>Deliver nearby. Earn locally.</Text>
            <Card style={styles.authCard}>
              <Text style={styles.heading}>{authMode === 'login' ? 'Rider Login' : 'Create Rider Account'}</Text>
              <Text style={styles.muted}>Rider account Buyer/Seller app se separate rahega.</Text>
              {authMode === 'signup' && <>
                <Field label="Full name (same as seller invitation)" value={signupName} onChangeText={setSignupName} autoCapitalize="words" />
                <Field label="Phone number (same as seller invitation)" value={signupPhone} onChangeText={setSignupPhone} keyboardType="phone-pad" maxLength={15} />
                <Field label="Vehicle type" value={vehicleType} onChangeText={setVehicleType} autoCapitalize="words" />
                <Field label="Vehicle number (optional)" value={vehicleNumber} onChangeText={setVehicleNumber} autoCapitalize="characters" />
              </>}
              <Field label="Email address" value={email} onChangeText={setEmail} keyboardType="email-address" />
              <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry />
              <Text style={styles.message}>{authMessage}</Text>
              <Button title={authBusy ? 'Please wait…' : authMode === 'login' ? 'Login' : 'Create account'} onPress={authenticate} disabled={authBusy} />
              <Button title={authMode === 'login' ? 'New rider? Create account' : 'Already registered? Login'} kind="ghost" onPress={() => { setAuthMode(authMode === 'login' ? 'signup' : 'login'); setAuthMessage(''); }} />
            </Card>
            <Text style={styles.footer}>Seller invitation and verified rider profile are required before accepting deliveries.</Text>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  if (loading && !profile) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color={C.cyan} /><Text style={styles.muted}>Rider profile loading…</Text></SafeAreaView>;
  }

  if (!profile?.registered) {
    return (
      <SafeAreaView style={styles.safe}>
        <StatusBar barStyle="light-content" backgroundColor={C.bg} />
        <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
          <Header title="Rider Verification" subtitle={session.user?.email || 'Seller invitation required'} onLogout={logout} />
          <Card>
            <Text style={styles.heading}>Activate your rider account</Text>
            <Text style={styles.muted}>Seller invitation ke same name aur phone signup ke waqt save hue hain. Ab seller ka 4-digit code enter karo. Code 5 minutes valid hota hai; attempt limit server par enforce hoti hai.</Text>
            <Field label="Seller's 4-digit code" value={inviteCode} onChangeText={v => setInviteCode(v.replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" maxLength={4} />
            {!!message && <Text style={styles.message}>{message}</Text>}
            <Button title={busy === 'activate' ? 'Verifying…' : 'Verify & Activate'} onPress={activateRider} disabled={!!busy} />
          </Card>
          <Text style={styles.footer}>Email confirmation must be completed before seller verification.</Text>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" backgroundColor={C.bg} />
      <ScrollView
        contentContainerStyle={styles.page}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.cyan} />}
        keyboardShouldPersistTaps="handled"
      >
        <Header title="Rider Dashboard" subtitle={(profile.name || 'NearKart Rider') + ' · ' + (profile.rider_code || '')} onLogout={logout} />
        <Card>
          <View style={styles.rowBetween}>
            <View style={styles.flex}>
              <Text style={styles.heading}>Welcome, {profile.name || 'Rider'}</Text>
              <Text style={styles.muted}>{profile.phone || ''} · {profile.rider_code || 'Rider ID'}</Text>
              <Text style={styles.muted}>Verified by: {(profile.shops || []).map(item => item.shop_name).join(', ') || 'Shop verification complete'}</Text>
            </View>
            <View style={[styles.pill, { backgroundColor: profile.online_status ? '#0b594a' : '#59441e' }]}>
              <Text style={styles.pillText}>{profile.online_status ? 'ONLINE' : 'OFFLINE'}</Text>
            </View>
          </View>
          <Text style={styles.gps}>{gpsStatus}</Text>
          <Button title={busy === 'online' ? 'Updating…' : profile.online_status ? 'Go Offline' : 'Go Online'} kind={profile.online_status ? 'danger' : 'primary'} onPress={toggleOnline} disabled={!!busy} />
          <View style={styles.stats}>
            <Stat label="Completed" value={profile.total_deliveries || 0} />
            <Stat label="Rating" value={Number(profile.rating_count || 0) ? Number(profile.rating || 0).toFixed(1) + ' ★' : 'New'} />
            <Stat label="Active jobs" value={deliveries.filter(item => item.status !== 'delivered').length + '/2'} />
          </View>
        </Card>

        {!!message && <Text style={styles.message}>{message}</Text>}

        <Card>
          <Text style={styles.heading}>My earnings</Text>
          <Text style={styles.totalEarnings}>₹{Number(earnings?.total_earned || 0).toFixed(0)}</Text>
          <View style={styles.stats}>
            <Stat label="Today" value={'₹' + Number(earnings?.today_earned || 0).toFixed(0)} />
            <Stat label="This week" value={'₹' + Number(earnings?.week_earned || 0).toFixed(0)} />
            <Stat label="This month" value={'₹' + Number(earnings?.month_earned || 0).toFixed(0)} />
          </View>
          <Text style={styles.muted}>100% delivery charge share · No NearKart commission</Text>
        </Card>

        <Section title="New delivery requests" count={requests.length} />
        {requests.length === 0 ? <Empty text={profile.online_status ? 'No new requests right now. Keep GPS enabled.' : 'Go online to receive nearby delivery requests.'} /> : requests.map(item => (
          <Card key={String(item.request_id)}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Order {item.order_id}</Text>
              <Text style={styles.timer}>Offer expires {item.expires_at ? new Date(item.expires_at).toLocaleTimeString() : 'soon'}</Text>
            </View>
            <Text style={styles.bodyText}>{item.shop_name || 'Shop'} · {item.shop_address || item.shop_area || 'Pickup address unavailable'}</Text>
            <Text style={styles.bodyText}>Deliver to: {item.customer_name || 'Customer'} · {item.customer_address || item.delivery_area || 'Address unavailable'}</Text>
            <Text style={styles.earnings}>Earning ₹{Number(item.earnings || item.delivery_charge || 0).toFixed(0)}</Text>
            <View style={styles.actions}>
              <RouteLink pickupLat={item.shop_latitude} pickupLon={item.shop_longitude} dropLat={item.buyer_latitude} dropLon={item.buyer_longitude} />
            </View>
            <View style={styles.actions}>
              <View style={styles.flex}><Button title={busy === String(item.request_id) ? 'Please wait…' : 'Accept'} onPress={() => respondRequest(item.request_id, 'accept')} disabled={!!busy} /></View>
              <View style={styles.flex}><Button title="Reject" kind="danger" onPress={() => respondRequest(item.request_id, 'reject')} disabled={!!busy} /></View>
            </View>
          </Card>
        ))}

        <Section title="My deliveries" count={deliveries.length} />
        {deliveries.length === 0 ? <Empty text="No assigned delivery yet. New accepted orders will appear here." /> : deliveries.map(order => (
          <Card key={String(order.order_id)}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Order {order.order_id}</Text>
              <View style={styles.pill}><Text style={styles.pillText}>{String(order.status || 'assigned').replace(/_/g, ' ').toUpperCase()}</Text></View>
            </View>
            <Text style={styles.bodyText}>Pickup: {order.shop_name || 'Shop'} · {order.shop_address || order.shop_area || 'Address unavailable'}</Text>
            <Text style={styles.bodyText}>Drop: {order.customer_name || 'Customer'} · {order.customer_address || order.delivery_area || 'Address unavailable'}</Text>
            <Text style={styles.earnings}>Earning ₹{Number(order.earnings || order.delivery_fee || order.delivery_charge || 0).toFixed(0)}</Text>
            <View style={styles.actions}>
              <RouteLink pickupLat={order.shop_latitude} pickupLon={order.shop_longitude} dropLat={order.buyer_latitude} dropLon={order.buyer_longitude} />
            </View>
            {['accepted', 'preparing'].includes(order.status) && (
              <Button title={busy === order.order_id ? 'Please wait…' : 'Confirm parcel pickup'} onPress={() => pickup(order.order_id)} disabled={!!busy} />
            )}
            {order.status === 'out_for_delivery' && (
              <View style={{ marginTop: 12 }}>
                <Field label="Buyer 6-digit delivery OTP" value={otpValues[order.order_id] || ''} onChangeText={value => setOtpValues(prev => ({ ...prev, [order.order_id]: value.replace(/\D/g, '').slice(0, 6) }))} keyboardType="number-pad" maxLength={6} />
                <Button title={busy === order.order_id ? 'Verifying…' : 'Verify OTP · Mark delivered'} onPress={() => verifyDelivery(order.order_id)} disabled={!!busy} />
              </View>
            )}
          </Card>
        ))}
        <Text style={styles.footer}>NearKart Rider · Securely connected to the existing NearKart order backend.</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

function Header({ title, subtitle, onLogout }) {
  return (
    <View style={styles.header}>
      <View style={styles.flex}>
        <Text style={styles.headerTitle}>{title}</Text>
        <Text style={styles.muted}>{subtitle}</Text>
      </View>
      <Pressable onPress={onLogout} style={styles.logout}><Text style={styles.logoutText}>Logout</Text></Pressable>
    </View>
  );
}

function Section({ title, count }) {
  return <View style={styles.section}><Text style={styles.sectionTitle}>{title}</Text><Text style={styles.count}>{count}</Text></View>;
}

function Empty({ text }) {
  return <Card style={styles.empty}><Text style={styles.muted}>{text}</Text></Card>;
}

function Stat({ label, value }) {
  return <View style={styles.stat}><Text style={styles.statValue}>{String(value)}</Text><Text style={styles.statLabel}>{label}</Text></View>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  safe: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', gap: 12 },
  authPage: { flexGrow: 1, justifyContent: 'center', padding: 20, paddingBottom: 36 },
  page: { padding: 16, paddingBottom: 42, gap: 14 },
  logo: { width: 76, height: 76, borderRadius: 25, backgroundColor: C.panel2, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: 14, borderWidth: 1, borderColor: C.line },
  logoIcon: { fontSize: 38 },
  brand: { color: C.text, fontSize: 30, fontWeight: '900', textAlign: 'center' },
  subtitle: { color: C.muted, textAlign: 'center', marginTop: 5, marginBottom: 24 },
  authCard: { marginTop: 2 },
  card: { backgroundColor: C.panel, borderColor: C.line, borderWidth: 1, borderRadius: 19, padding: 16, gap: 10 },
  heading: { color: C.text, fontSize: 19, fontWeight: '900' },
  cardTitle: { color: C.text, fontSize: 16, fontWeight: '900', flex: 1 },
  muted: { color: C.muted, fontSize: 13, lineHeight: 19 },
  bodyText: { color: '#dbe8f5', fontSize: 13, lineHeight: 19 },
  fieldWrap: { gap: 6, marginTop: 6 },
  fieldLabel: { color: '#c4d6e8', fontSize: 12, fontWeight: '800' },
  input: { minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: '#355675', backgroundColor: '#0b203a', color: C.text, paddingHorizontal: 13, fontSize: 15 },
  button: { backgroundColor: C.green, minHeight: 47, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14, marginTop: 4 },
  buttonDanger: { backgroundColor: '#a93650' },
  buttonGhost: { backgroundColor: '#173c5e', borderWidth: 1, borderColor: '#3a6283' },
  buttonSmall: { minHeight: 38, paddingHorizontal: 10, flex: 1 },
  buttonText: { color: '#062d25', fontWeight: '900', fontSize: 14 },
  buttonGhostText: { color: '#d8e9f7' },
  disabled: { opacity: 0.5 },
  message: { color: C.amber, fontSize: 13, lineHeight: 19, marginVertical: 4 },
  footer: { color: '#829ab3', textAlign: 'center', fontSize: 11, lineHeight: 17, marginTop: 8 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 2 },
  headerTitle: { color: C.text, fontSize: 23, fontWeight: '900' },
  logout: { borderWidth: 1, borderColor: C.line, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 11 },
  logoutText: { color: '#ffd4dc', fontWeight: '800', fontSize: 12 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pill: { backgroundColor: '#214566', borderRadius: 30, paddingHorizontal: 10, paddingVertical: 6 },
  pillText: { color: '#e7f5ff', fontSize: 10, fontWeight: '900', letterSpacing: 0.4 },
  gps: { color: C.cyan, fontSize: 12, marginTop: 1 },
  stats: { flexDirection: 'row', gap: 8, marginTop: 6 },
  stat: { flex: 1, backgroundColor: '#0b203a', borderRadius: 12, padding: 10, alignItems: 'center' },
  statValue: { color: C.text, fontSize: 17, fontWeight: '900' },
  statLabel: { color: C.muted, fontSize: 10, marginTop: 3 },
  section: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 },
  sectionTitle: { color: C.text, fontSize: 18, fontWeight: '900' },
  count: { color: C.cyan, fontWeight: '900', fontSize: 13 },
  timer: { color: C.amber, fontSize: 11, fontWeight: '800' },
  earnings: { color: C.green, fontSize: 15, fontWeight: '900', marginTop: 2 },
  totalEarnings: { color: C.green, fontSize: 29, fontWeight: '900', marginTop: 1 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  empty: { paddingVertical: 18, alignItems: 'center' },
});
