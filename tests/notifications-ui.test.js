// Tests for the `notifications` domain (spec 005-notifications).
// T13: push registration (AC1, E11; plan D2, D5, D10, R9).
// Later tasks (T14-T16) add tests to this file: the mocks below are shared and
// reset in afterEach, so tests only change state through the helpers.
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';

const ROOT = join(import.meta.dir, '..');

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// ---------------------------------------------------------------------------
// react-native
// ---------------------------------------------------------------------------
const platform = { OS: 'android', select: (options) => options.android ?? options.default };
// Alert.alert is a mock so T16 can press the confirm button of a logout confirmation, if any.
const alertMock = { alert: mock(() => {}) };
const linking = { openSettings: mock(async () => {}), openURL: mock(async () => {}) };
mock.module('react-native', () => ({
  Platform: platform,
  Linking: linking,
  Alert: alertMock,
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  StyleSheet: { create: (styles) => styles, hairlineWidth: 1 },
  View: ({ children }) => createElement('div', null, children),
  Text: ({ children }) => createElement('span', null, children),
  Pressable: ({ children, onPress, disabled, accessibilityLabel }) =>
    createElement('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
  TouchableOpacity: ({ children, onPress, disabled, accessibilityLabel }) =>
    createElement('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
  ActivityIndicator: () => createElement('span', null, 'loading'),
  FlatList: ({ data = [], renderItem }) => createElement('div', null, data.map((item, index) => renderItem({ item, index }))),
  ScrollView: ({ children }) => createElement('div', null, children),
  Switch: ({ value, onValueChange }) =>
    createElement('input', { type: 'checkbox', checked: !!value, onChange: (event) => onValueChange?.(event.target.checked) }),
  // T22: useInbox loads the chat and forum barrels (plan D9), whose components and screens import
  // these. Simple stubs so every module loads; none of the notifications tests depend on them.
  TextInput: ({ value, placeholder }) => createElement('input', { value: value ?? '', placeholder, readOnly: true }),
  Image: () => null,
  Modal: ({ visible, children }) => (visible ? createElement('div', null, children) : null),
  KeyboardAvoidingView: ({ children }) => createElement('div', null, children),
  RefreshControl: () => null,
  Share: { share: mock(async () => ({ action: 'dismissedAction' })) },
  Dimensions: {
    get: () => ({ width: 400, height: 800, scale: 1, fontScale: 1 }),
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: { dismiss: () => {}, addListener: () => ({ remove: () => {} }) },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 400, height: 800, scale: 1, fontScale: 1 }),
}));
mock.module('@expo/vector-icons', () => ({ Ionicons: () => null, MaterialIcons: () => null }));
mock.module('react-native-svg', () => ({ default: () => null, Path: () => null }));
// One shared router object so tests can read navigation from `router` and `useRouter()` alike (T15).
const routerMock = { push: mock(), replace: mock(), navigate: mock(), back: mock() };
mock.module('expo-router', () => ({
  router: routerMock,
  useRouter: () => routerMock,
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({}),
  Link: ({ children }) => children,
}));

// ---------------------------------------------------------------------------
// expo-notifications / expo-device / expo-constants
// ---------------------------------------------------------------------------
const AndroidImportance = { UNKNOWN: 0, UNSPECIFIED: 1, NONE: 2, MIN: 3, LOW: 4, DEFAULT: 5, HIGH: 6, MAX: 7 };
const calls = []; // ordered log of side-effecting calls across modules
const perm = (status, canAskAgain) => ({ status, granted: status === 'granted', canAskAgain, expires: 'never' });
const notifications = {
  AndroidImportance,
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  getPermissionsAsync: mock(async () => perm('undetermined', true)),
  requestPermissionsAsync: mock(async () => perm('granted', true)),
  getExpoPushTokenAsync: mock(async () => {
    calls.push('getExpoPushTokenAsync');
    return { type: 'expo', data: 'ExponentPushToken[device-1]' };
  }),
  setNotificationChannelAsync: mock(async (id) => {
    calls.push(`setNotificationChannelAsync:${id}`);
    return null;
  }),
  deleteNotificationChannelAsync: mock(async (id) => {
    calls.push(`deleteNotificationChannelAsync:${id}`);
  }),
  getNotificationChannelsAsync: mock(async () => []),
  setNotificationHandler: mock(),
  addNotificationReceivedListener: mock(() => ({ remove: () => {} })),
  addNotificationResponseReceivedListener: mock(() => ({ remove: () => {} })),
  useLastNotificationResponse: mock(() => undefined),
  clearLastNotificationResponseAsync: mock(async () => {}),
  getLastNotificationResponseAsync: mock(async () => null),
  dismissNotificationAsync: mock(async () => {}),
  setBadgeCountAsync: mock(async () => true),
};
mock.module('expo-notifications', () => ({ ...notifications, default: notifications }));

const device = { isDevice: true };
mock.module('expo-device', () => ({
  get isDevice() { return device.isDevice; },
  default: device,
}));

const PROJECT_ID = 'test-project-id';
const constants = {
  expoConfig: { extra: { eas: { projectId: PROJECT_ID } } },
  easConfig: { projectId: PROJECT_ID },
};
mock.module('expo-constants', () => ({ default: constants, ...constants }));

// ---------------------------------------------------------------------------
// firebase
// ---------------------------------------------------------------------------
const db = { __db: true };
mock.module('../src/services/firebase.ts', () => ({ db, auth: { currentUser: null }, app: {} }));
const arrayUnion = mock((...values) => ({ __op: 'arrayUnion', values }));
const arrayRemove = mock((...values) => ({ __op: 'arrayRemove', values }));
const doc = mock((_db, ...segments) => ({ __ref: segments.join('/') }));
const collection = mock((_db, ...segments) => ({ __collection: segments.join('/') }));
const updateDoc = mock(async () => {
  calls.push('updateDoc');
});
const setDoc = mock(async () => {
  calls.push('setDoc');
});
const firestore = {
  arrayUnion,
  arrayRemove,
  doc,
  collection,
  // Used by forum.service (D13 collection-group queries); without it the real service fails to load.
  collectionGroup: mock((_db, id) => ({ __collectionGroup: id })),
  updateDoc,
  setDoc,
  getDoc: mock(async () => ({ exists: () => false, data: () => undefined })),
  getDocs: mock(async () => ({ docs: [], empty: true, size: 0 })),
  onSnapshot: mock(() => () => {}),
  query: mock((...args) => ({ __query: args })),
  where: mock((...args) => ({ __where: args })),
  orderBy: mock((...args) => ({ __orderBy: args })),
  limit: mock((n) => ({ __limit: n })),
  increment: mock((n) => ({ __op: 'increment', n })),
  serverTimestamp: mock(() => ({ __op: 'serverTimestamp' })),
  deleteDoc: mock(async () => {}),
  deleteField: mock(() => ({ __op: 'deleteField' })),
  FieldPath: class FieldPath {
    constructor(...segments) {
      this.segments = segments;
    }
    static documentId() {
      return { __fieldPath: '__name__' };
    }
  },
  documentId: mock(() => ({ __fieldPath: '__name__' })),
  runTransaction: mock(async () => {}),
  startAfter: mock((...args) => ({ __startAfter: args })),
  getFirestore: mock(() => db),
  writeBatch: mock(() => ({ set: mock(), update: mock(), delete: mock(), commit: mock(async () => {}) })),
  Timestamp: { now: () => ({ toDate: () => new Date() }), fromDate: (d) => ({ toDate: () => d }) },
};
mock.module('firebase/firestore', () => firestore);

// ---------------------------------------------------------------------------
// auth domain
// ---------------------------------------------------------------------------
const authState = { user: { id: 'alice' } };
// `logout` is logged into `calls` so T16 can check it runs after the token removal.
const authLogout = mock(async () => {
  calls.push('logout');
});
mock.module('../src/domains/auth/index.ts', () => ({
  useAuth: () => ({ ...authState, logout: authLogout, isLoading: false, loading: false, isAuthenticated: !!authState.user }),
}));

// ---------------------------------------------------------------------------
// Modules under test (paths from plan.md "Files" and "Signatures")
// ---------------------------------------------------------------------------
// Loaded with a captured error so a missing module fails each test with its own reason.
let loadError = null;
const serviceModule = await import('../src/domains/notifications/services/push-registration.service.ts').catch((error) => {
  loadError = error;
  return {};
});
const hookModule = await import('../src/domains/notifications/hooks/use-push-registration.ts').catch((error) => {
  loadError ??= error;
  return {};
});
const service = new Proxy(serviceModule, {
  get(target, key) {
    if (!(key in target)) throw loadError ?? new Error(`push-registration.service does not export ${String(key)}`);
    return target[key];
  },
});
function usePushRegistration() {
  if (!hookModule.usePushRegistration) throw loadError ?? new Error('use-push-registration does not export usePushRegistration');
  return hookModule.usePushRegistration();
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------
let root;
let container;
async function render(element) {
  if (!root) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => root.render(element));
}
const settle = async (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

function setPermissions(status, canAskAgain) {
  notifications.getPermissionsAsync.mockImplementation(async () => perm(status, canAskAgain));
}
function setRequestResult(status, canAskAgain) {
  notifications.requestPermissionsAsync.mockImplementation(async () => perm(status, canAskAgain));
}
function HookHost() {
  usePushRegistration();
  return null;
}
async function mountRegistration() {
  if (!hookModule.usePushRegistration) throw loadError ?? new Error('use-push-registration does not export usePushRegistration');
  await render(createElement(HookHost));
  await settle();
}
function tokenWrites() {
  // Any write (updateDoc or setDoc) whose payload holds an arrayUnion for expo_push_tokens.
  return [...updateDoc.mock.calls, ...setDoc.mock.calls].filter(([, data]) => data?.expo_push_tokens?.__op === 'arrayUnion');
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  calls.length = 0;
  platform.OS = 'android';
  device.isDevice = true;
  authState.user = { id: 'alice' };
  for (const fn of Object.values(notifications)) if (typeof fn?.mockClear === 'function') fn.mockClear();
  for (const fn of Object.values(firestore)) if (typeof fn?.mockClear === 'function') fn.mockClear();
  linking.openSettings.mockClear();
  setPermissions('undetermined', true);
  setRequestResult('granted', true);
});

// ===========================================================================
// T13 - AC1, E11
// ===========================================================================
describe('T13 getPermissionState (AC1, E11, D10)', () => {
  test('maps a granted permission to "granted"', async () => {
    setPermissions('granted', true);
    expect(await service.getPermissionState()).toBe('granted');
  });

  test('maps a permission never asked to "undetermined"', async () => {
    setPermissions('undetermined', true);
    expect(await service.getPermissionState()).toBe('undetermined');
  });

  test('maps a denied permission that can still be asked to "denied-can-ask"', async () => {
    setPermissions('denied', true);
    expect(await service.getPermissionState()).toBe('denied-can-ask');
  });

  test('maps a denied permission that cannot be asked again to "blocked" (E11: turned off in Android settings)', async () => {
    setPermissions('denied', false);
    expect(await service.getPermissionState()).toBe('blocked');
  });
});

describe('T13 ensureChannels (D5, R9)', () => {
  test('creates the "chat" channel named "Conversas" with HIGH importance', async () => {
    await service.ensureChannels();
    const call = notifications.setNotificationChannelAsync.mock.calls.find(([id]) => id === 'chat');
    expect(call).toBeDefined();
    expect(call[1]).toMatchObject({ name: 'Conversas', importance: AndroidImportance.HIGH });
  });

  test('creates the "forum" channel named "Fórum" with HIGH importance', async () => {
    await service.ensureChannels();
    const call = notifications.setNotificationChannelAsync.mock.calls.find(([id]) => id === 'forum');
    expect(call).toBeDefined();
    expect(call[1]).toMatchObject({ name: 'Fórum', importance: AndroidImportance.HIGH });
  });

  test('deletes the teammate\'s "default" channel and creates no other channel', async () => {
    await service.ensureChannels();
    expect(notifications.deleteNotificationChannelAsync).toHaveBeenCalledWith('default');
    const ids = notifications.setNotificationChannelAsync.mock.calls.map(([id]) => id).sort();
    expect(ids).toEqual(['chat', 'forum']);
  });
});

describe('T13 requestPermission (D10)', () => {
  test('asks the system for the notification permission', async () => {
    setPermissions('undetermined', true);
    await service.requestPermission();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  });
});

describe('T13 registerDevice (AC1, D2)', () => {
  test('with permission granted, saves the Expo token with arrayUnion into users/{uid}.expo_push_tokens', async () => {
    setPermissions('granted', true);
    await service.registerDevice('alice');
    expect(notifications.getExpoPushTokenAsync).toHaveBeenCalledWith(expect.objectContaining({ projectId: PROJECT_ID }));
    expect(arrayUnion).toHaveBeenCalledWith('ExponentPushToken[device-1]');
    const writes = tokenWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
    expect(writes[0][1].expo_push_tokens.values).toEqual(['ExponentPushToken[device-1]']);
  });
});

describe('T13 usePushRegistration on login / cold start (AC1, E11, D10)', () => {
  test('permission undetermined: requests it once and, once granted, saves the token with arrayUnion', async () => {
    setPermissions('undetermined', true);
    setRequestResult('granted', true);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(arrayUnion).toHaveBeenCalledWith('ExponentPushToken[device-1]');
    const writes = tokenWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
  });

  test('permission denied but can ask again: requests it', async () => {
    setPermissions('denied', true);
    setRequestResult('granted', true);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(tokenWrites()).toHaveLength(1);
  });

  test('permission already granted: does not request, saves the token with arrayUnion', async () => {
    setPermissions('granted', true);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(arrayUnion).toHaveBeenCalledWith('ExponentPushToken[device-1]');
    const writes = tokenWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
  });

  test('permission blocked (denied, cannot ask again): does not request and saves no token (E11)', async () => {
    setPermissions('denied', false);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(tokenWrites()).toHaveLength(0);
  });

  test('user denies the prompt: no token is fetched or saved', async () => {
    setPermissions('undetermined', true);
    setRequestResult('denied', true);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(tokenWrites()).toHaveLength(0);
  });

  test('creates the "chat" and "forum" channels and deletes "default" before fetching the token', async () => {
    setPermissions('granted', true);
    await mountRegistration();
    const tokenAt = calls.indexOf('getExpoPushTokenAsync');
    expect(tokenAt).toBeGreaterThan(-1);
    for (const entry of ['setNotificationChannelAsync:chat', 'setNotificationChannelAsync:forum', 'deleteNotificationChannelAsync:default']) {
      const at = calls.indexOf(entry);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(tokenAt);
    }
  });

  test('no signed-in user: nothing is requested or saved', async () => {
    authState.user = null;
    setPermissions('undetermined', true);
    await mountRegistration();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(tokenWrites()).toHaveLength(0);
  });
});

describe('T13 domain boundaries (done-when)', () => {
  test('the notifications barrel exports usePushRegistration', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.usePushRegistration).toBe('function');
  });

  test('the logged layout mounts usePushRegistration from "@/domains/notifications"', () => {
    const layout = readFileSync(join(ROOT, 'src/app/(logged)/_layout.tsx'), 'utf8');
    expect(layout).toMatch(/from\s+['"]@\/domains\/notifications['"]/);
    expect(layout).toContain('usePushRegistration');
    expect(layout).not.toContain('usePushNotifications');
  });

  test('src/domains/profile no longer contains push registration code', () => {
    expect(existsSync(join(ROOT, 'src/domains/profile/hooks/use-push-notifications.ts'))).toBe(false);
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|js|jsx)$/.test(name)) files.push(path);
      }
    };
    walk(join(ROOT, 'src/domains/profile'));
    const offenders = files.filter((file) => {
      const source = readFileSync(file, 'utf8');
      return /from\s+['"]expo-notifications['"]/.test(source) || source.includes('expo_push_tokens') || source.includes('usePushNotifications');
    });
    expect(offenders.map((file) => file.slice(ROOT.length + 1))).toEqual([]);
  });
});

// ===========================================================================
// T14 - E14, E11: blocked-permission banner at login and app start (plan D10)
// ===========================================================================
// Assumptions (not pinned by plan.md "Signatures"):
// - `PermissionBlockedBanner` takes the permission state as a prop; the tests pass it
//   as both `state` and `permissionState` so either name works.
// - `usePushRegistration()` returns the state either directly or as `{ permissionState }`.
// - The close control is the banner's only other pressable (any button that is not
//   "Abrir configurações").
let bannerLoadError = null;
const bannerModule = await import('../src/domains/notifications/components/permission-blocked-banner.tsx').catch((error) => {
  bannerLoadError = error;
  return {};
});
function Banner(props) {
  const Component = bannerModule.PermissionBlockedBanner;
  if (!Component) throw bannerLoadError ?? new Error('permission-blocked-banner does not export PermissionBlockedBanner');
  return createElement(Component, props);
}
const BLOCKED_TEXT = 'As notificações estão bloqueadas no Android.';
const OPEN_SETTINGS = 'Abrir configurações';
const buttons = () => [...container.querySelectorAll('button')];
const openSettingsButton = () => buttons().find((button) => button.textContent.includes(OPEN_SETTINGS));
const closeButton = () => buttons().find((button) => !button.textContent.includes(OPEN_SETTINGS));
async function click(element) {
  await act(async () => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
}
function stateFromHook(result) {
  return typeof result === 'string' ? result : result?.permissionState;
}
function BannerHost() {
  if (!hookModule.usePushRegistration) throw loadError ?? new Error('use-push-registration does not export usePushRegistration');
  const state = stateFromHook(hookModule.usePushRegistration());
  return createElement(Banner, { state, permissionState: state });
}
async function mountBannerHost() {
  if (!bannerModule.PermissionBlockedBanner) throw bannerLoadError ?? new Error('PermissionBlockedBanner missing');
  await render(createElement(BannerHost));
  await settle();
}

describe('T14 PermissionBlockedBanner (E14, D10)', () => {
  test('state "blocked": shows the blocked text and "Abrir configurações"', async () => {
    await render(createElement(Banner, { state: 'blocked', permissionState: 'blocked' }));
    expect(container.textContent).toContain(BLOCKED_TEXT);
    expect(openSettingsButton()).toBeDefined();
  });

  test('"Abrir configurações" calls Linking.openSettings', async () => {
    await render(createElement(Banner, { state: 'blocked', permissionState: 'blocked' }));
    const button = openSettingsButton();
    expect(button).toBeDefined();
    await click(button);
    expect(linking.openSettings).toHaveBeenCalledTimes(1);
  });

  test('the close button hides the banner', async () => {
    await render(createElement(Banner, { state: 'blocked', permissionState: 'blocked' }));
    expect(container.textContent).toContain(BLOCKED_TEXT);
    const close = closeButton();
    expect(close).toBeDefined();
    await click(close);
    expect(container.textContent).not.toContain(BLOCKED_TEXT);
    expect(container.textContent).not.toContain(OPEN_SETTINGS);
  });

  for (const state of ['granted', 'undetermined', 'denied-can-ask']) {
    test(`state "${state}": renders nothing`, async () => {
      if (!bannerModule.PermissionBlockedBanner) throw bannerLoadError ?? new Error('PermissionBlockedBanner missing');
      await render(createElement(Banner, { state, permissionState: state }));
      expect(container.textContent).toBe('');
    });
  }
});

describe('T14 usePushRegistration exposes the permission state for the banner (E14, E11, D10)', () => {
  test('permission blocked at start: the hook reports "blocked" and the banner is shown', async () => {
    setPermissions('denied', false);
    await mountBannerHost();
    expect(container.textContent).toContain(BLOCKED_TEXT);
    expect(openSettingsButton()).toBeDefined();
  });

  test('permission turned off in Android settings after allowing (E11): banner shown, no token saved', async () => {
    setPermissions('denied', false);
    await mountBannerHost();
    expect(container.textContent).toContain(BLOCKED_TEXT);
    expect(tokenWrites()).toHaveLength(0);
  });

  test('closing hides the banner until the hook runs again (next app start)', async () => {
    setPermissions('denied', false);
    await mountBannerHost();
    const close = closeButton();
    expect(close).toBeDefined();
    await click(close);
    expect(container.textContent).not.toContain(BLOCKED_TEXT);
    // Simulate the next app start: unmount and mount again so the hook runs again.
    await act(async () => root.unmount());
    root = null;
    await mountBannerHost();
    expect(container.textContent).toContain(BLOCKED_TEXT);
  });

  test('permission granted: no banner', async () => {
    setPermissions('granted', true);
    await mountBannerHost();
    expect(container.textContent).not.toContain(BLOCKED_TEXT);
  });

  test('prompt denied but can ask again: no banner', async () => {
    setPermissions('undetermined', true);
    setRequestResult('denied', true);
    await mountBannerHost();
    expect(container.textContent).not.toContain(BLOCKED_TEXT);
  });
});

describe('T14 wiring (done-when)', () => {
  test('the notifications barrel exports PermissionBlockedBanner', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.PermissionBlockedBanner).toBe('function');
  });

  test('the components barrel exports PermissionBlockedBanner', async () => {
    const components = await import('../src/domains/notifications/components/index.ts');
    expect(typeof components.PermissionBlockedBanner).toBe('function');
  });

  test('the logged layout renders PermissionBlockedBanner from "@/domains/notifications"', () => {
    const layout = readFileSync(join(ROOT, 'src/app/(logged)/_layout.tsx'), 'utf8');
    expect(layout).toMatch(/import\s*\{[^}]*PermissionBlockedBanner[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/);
    expect(layout).toContain('<PermissionBlockedBanner');
  });
});

// ===========================================================================
// T15 - AC14, AC15, AC18, E7: tap routing and foreground suppression (plan D9, D11)
// ===========================================================================
// Assumptions (not pinned by plan.md "Signatures"):
// - Navigation goes through expo-router's `router` / `useRouter()` with `push`, `navigate`
//   or `replace`, given either an href string ('/chat/bob?name=...') or an object
//   `{ pathname: '/chat/[userId]', params }`. Both are normalised to a resolved path + params.
// - The notification handler is installed with `setNotificationHandler({ handleNotification })`,
//   either when use-notification-routing.ts is imported or when `useNotificationRouting()` mounts;
//   the test takes the most recent one from either moment.
// - `handleNotification` receives an expo-notifications `Notification`
//   (`{ request: { content: { data } } }`) and may be sync or async.
// - A response is `{ notification, actionIdentifier: DEFAULT_ACTION_IDENTIFIER }`.
// - The new hook is exported from the notifications barrel, which the logged layout imports.
let activeScreenLoadError = null;
const activeScreenModule = await import('../src/shared/utils/active-screen.ts').catch((error) => {
  activeScreenLoadError = error;
  return {};
});
const handlerCallsBeforeRouting = notifications.setNotificationHandler.mock.calls.length;
let routingLoadError = null;
const routingModule = await import('../src/domains/notifications/hooks/use-notification-routing.ts').catch((error) => {
  routingLoadError = error;
  return {};
});
// Handler installed at import time, captured before afterEach clears the mock.
const importTimeHandlerCall = notifications.setNotificationHandler.mock.calls.slice(handlerCallsBeforeRouting).at(-1);

function activeScreen() {
  if (!activeScreenModule.setActiveScreen || !activeScreenModule.getActiveScreen) {
    throw activeScreenLoadError ?? new Error('active-screen does not export setActiveScreen/getActiveScreen');
  }
  return activeScreenModule;
}
function RoutingHost() {
  routingModule.useNotificationRouting();
  return null;
}
async function mountRouting() {
  if (!routingModule.useNotificationRouting) throw routingLoadError ?? new Error('use-notification-routing does not export useNotificationRouting');
  await render(createElement(RoutingHost));
  await settle();
}
const asNotification = (data) => ({
  date: Date.now(),
  request: { identifier: 'n-1', content: { title: 't', body: 'b', data }, trigger: null },
});
const asResponse = (data) => ({
  notification: asNotification(data),
  actionIdentifier: notifications.DEFAULT_ACTION_IDENTIFIER,
});
function setLastResponse(response) {
  notifications.useLastNotificationResponse.mockImplementation(() => response);
}
function navigations() {
  return ['push', 'navigate', 'replace'].flatMap((method) => routerMock[method].mock.calls.map(([href]) => normalizeHref(href)));
}
function normalizeHref(href) {
  if (typeof href === 'string') {
    const url = new URL(href, 'app://local');
    return { path: url.pathname, params: Object.fromEntries(url.searchParams) };
  }
  const params = { ...(href?.params ?? {}) };
  const path = String(href?.pathname ?? '').replace(/\[([^\]]+)\]/g, (_, key) => String(params[key]));
  return { path, params };
}
async function getHandler() {
  await mountRouting();
  const call = notifications.setNotificationHandler.mock.calls.at(-1) ?? importTimeHandlerCall;
  if (!call) throw new Error('setNotificationHandler was never called by use-notification-routing');
  return call[0];
}
async function decide(data) {
  const handler = await getHandler();
  return await handler.handleNotification(asNotification(data));
}
const SHOWN = { shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false };
function expectAllHidden(behavior) {
  const keys = Object.keys(behavior).filter((key) => key.startsWith('should'));
  for (const key of ['shouldShowBanner', 'shouldShowList', 'shouldPlaySound', 'shouldSetBadge']) expect(keys).toContain(key);
  for (const key of keys) expect(behavior[key]).toBe(false);
}

const directData = {
  type: 'chat',
  chatId: 'chat-alice-bob',
  chatType: 'direct',
  userId: 'bob',
  name: 'Bob Silva',
  avatarUrl: 'https://example.com/bob.png',
};
const groupData = {
  type: 'chat',
  chatId: 'group-1',
  chatType: 'group',
  userId: 'bob',
  name: 'Bob Silva',
  avatarUrl: 'https://example.com/bob.png',
};
const forumData = { type: 'forum', topicId: 'topic-1', messageId: 'msg-1' };

describe('T15 active screen store (D9)', () => {
  afterEach(() => {
    activeScreenModule.setActiveScreen?.(null);
  });

  test('getActiveScreen returns what setActiveScreen stored for a chat', () => {
    const store = activeScreen();
    store.setActiveScreen({ type: 'chat', chatId: 'chat-alice-bob' });
    expect(store.getActiveScreen()).toEqual({ type: 'chat', chatId: 'chat-alice-bob' });
  });

  test('getActiveScreen returns what setActiveScreen stored for a topic', () => {
    const store = activeScreen();
    store.setActiveScreen({ type: 'forum', topicId: 'topic-1' });
    expect(store.getActiveScreen()).toEqual({ type: 'forum', topicId: 'topic-1' });
  });

  test('setActiveScreen(null) clears it', () => {
    const store = activeScreen();
    store.setActiveScreen({ type: 'chat', chatId: 'chat-alice-bob' });
    store.setActiveScreen(null);
    expect(store.getActiveScreen()).toBeNull();
  });

  test('the shared utils barrel re-exports setActiveScreen and getActiveScreen', async () => {
    const utils = await import('../src/shared/utils/index.ts');
    expect(typeof utils.setActiveScreen).toBe('function');
    expect(typeof utils.getActiveScreen).toBe('function');
  });
});

describe('T15 tap routing (AC14, AC18, E7, D11)', () => {
  afterEach(() => {
    for (const fn of Object.values(routerMock)) fn.mockClear();
    notifications.useLastNotificationResponse.mockImplementation(() => undefined);
  });

  test('direct chat tap opens /chat/[userId] with userId, name and avatarUrl (AC14)', async () => {
    setLastResponse(asResponse(directData));
    await mountRouting();
    const navs = navigations();
    expect(navs).toHaveLength(1);
    expect(navs[0].path).toBe('/chat/bob');
    expect(navs[0].params).toMatchObject({ name: 'Bob Silva', avatarUrl: 'https://example.com/bob.png' });
  });

  test('group chat tap opens the chat list /chat, not the author\'s direct chat (AC18)', async () => {
    setLastResponse(asResponse(groupData));
    await mountRouting();
    const navs = navigations();
    expect(navs).toHaveLength(1);
    expect(navs[0].path).toBe('/chat');
  });

  test('forum tap opens /forum/[topicId] (AC14)', async () => {
    setLastResponse(asResponse(forumData));
    await mountRouting();
    const navs = navigations();
    expect(navs).toHaveLength(1);
    expect(navs[0].path).toBe('/forum/topic-1');
  });

  test('old payload with only userId opens /chat/[userId]', async () => {
    setLastResponse(asResponse({ userId: 'bob' }));
    await mountRouting();
    const navs = navigations();
    expect(navs).toHaveLength(1);
    expect(navs[0].path).toBe('/chat/bob');
  });

  test('the handled response is cleared with clearLastNotificationResponseAsync', async () => {
    setLastResponse(asResponse(forumData));
    await mountRouting();
    expect(notifications.clearLastNotificationResponseAsync).toHaveBeenCalledTimes(1);
  });

  test('the response is cleared after navigating, for a direct chat tap too', async () => {
    setLastResponse(asResponse(directData));
    await mountRouting();
    expect(navigations()).toHaveLength(1);
    expect(notifications.clearLastNotificationResponseAsync).toHaveBeenCalled();
  });

  test('no pending response: no navigation and nothing cleared', async () => {
    setLastResponse(undefined);
    await mountRouting();
    expect(navigations()).toHaveLength(0);
    expect(notifications.clearLastNotificationResponseAsync).not.toHaveBeenCalled();
  });

  test('a topic that no longer exists still opens /forum/[topicId], so that screen shows its not-found state (E7)', async () => {
    // getDoc is mocked to report "does not exist"; routing must not depend on it.
    setLastResponse(asResponse({ type: 'forum', topicId: 'deleted-topic', messageId: 'msg-9' }));
    await mountRouting();
    const navs = navigations();
    expect(navs).toHaveLength(1);
    expect(navs[0].path).toBe('/forum/deleted-topic');
  });

  test('a payload with no usable target does not crash the logged layout (E7)', async () => {
    setLastResponse(asResponse({}));
    await mountRouting();
    expect(navigations()).toHaveLength(0);
  });
});

describe('T15 foreground suppression for the open screen (AC15, D11)', () => {
  afterEach(() => {
    activeScreenModule.setActiveScreen?.(null);
    notifications.useLastNotificationResponse.mockImplementation(() => undefined);
  });

  test('viewing the same direct conversation: every should* is false', async () => {
    activeScreen().setActiveScreen({ type: 'chat', chatId: 'chat-alice-bob' });
    expectAllHidden(await decide(directData));
  });

  test('viewing a different conversation: shown with the teammate\'s values', async () => {
    activeScreen().setActiveScreen({ type: 'chat', chatId: 'chat-alice-carol' });
    expect(await decide(directData)).toMatchObject(SHOWN);
  });

  test('viewing the same topic: every should* is false', async () => {
    activeScreen().setActiveScreen({ type: 'forum', topicId: 'topic-1' });
    expectAllHidden(await decide(forumData));
  });

  test('viewing a different topic: shown with the teammate\'s values', async () => {
    activeScreen().setActiveScreen({ type: 'forum', topicId: 'topic-2' });
    expect(await decide(forumData)).toMatchObject(SHOWN);
  });

  test('viewing a topic while a chat message arrives: shown', async () => {
    activeScreen().setActiveScreen({ type: 'forum', topicId: 'topic-1' });
    expect(await decide(directData)).toMatchObject(SHOWN);
  });

  test('viewing a chat while a forum reply arrives: shown', async () => {
    activeScreen().setActiveScreen({ type: 'chat', chatId: 'chat-alice-bob' });
    expect(await decide(forumData)).toMatchObject(SHOWN);
  });

  test('no screen open: shown with the teammate\'s values', async () => {
    activeScreen().setActiveScreen(null);
    expect(await decide(directData)).toMatchObject(SHOWN);
  });

  test('after leaving the conversation (cleared to null), its messages are shown again', async () => {
    activeScreen().setActiveScreen({ type: 'chat', chatId: 'chat-alice-bob' });
    activeScreen().setActiveScreen(null);
    expect(await decide(directData)).toMatchObject(SHOWN);
  });
});

describe('T15 wiring (done-when)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');

  test('the notifications barrel exports useNotificationRouting', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.useNotificationRouting).toBe('function');
  });

  test('the logged layout calls useNotificationRouting from "@/domains/notifications"', () => {
    const layout = read('src/app/(logged)/_layout.tsx');
    expect(layout).toMatch(/import\s*\{[^}]*useNotificationRouting[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/);
    expect(layout).toMatch(/useNotificationRouting\(\s*\)/);
  });

  test('tap routing and the handler moved out of use-push-registration.ts', () => {
    const source = read('src/domains/notifications/hooks/use-push-registration.ts');
    expect(source).not.toContain('useLastNotificationResponse');
    expect(source).not.toContain('setNotificationHandler');
  });

  for (const [file, type] of [
    ['src/domains/chat/screens/chat-screen.tsx', 'chat'],
    ['src/domains/forum/screens/topic-detail-screen.tsx', 'forum'],
  ]) {
    test(`${file} sets the active ${type} screen on focus and clears it on blur (AC15, D9)`, () => {
      const source = read(file);
      expect(source).toMatch(/import\s*\{[^}]*setActiveScreen[^}]*\}\s*from\s+['"]@\/shared\/utils(\/active-screen)?['"]/);
      expect(source).toContain('useFocusEffect');
      expect(source).toMatch(new RegExp(`setActiveScreen\\(\\s*\\{[^}]*type:\\s*['"]${type}['"]`));
      expect(source).toMatch(/setActiveScreen\(\s*null\s*\)/);
    });
  }
});

// ===========================================================================
// T16 - AC2 (client side), E9: remove this device's token on logout (plan D2, D9)
// ===========================================================================
// Assumptions (not pinned by spec.md / plan.md):
// - `unregisterDevice(userId)` writes with `updateDoc(doc(db, 'users', userId), { expo_push_tokens: arrayRemove(token) })`
//   (brief), using the token from `getExpoPushTokenAsync`; the permission is granted in these tests.
// - `ProfileScreen` is exported from profile-screen.tsx (named or default) and needs no props.
// - The logout control is a pressable whose text or accessibilityLabel matches /sair|logout/i.
// - If logout asks for confirmation with `Alert.alert`, the test presses the button with
//   style 'destructive' (or, failing that, the last button).
// - The user id passed to `unregisterDevice` is `useAuth().user.id` (as in T13).
const DEVICE_TOKEN = 'ExponentPushToken[device-1]';
const SECOND_DEVICE_TOKEN = 'ExponentPushToken[device-2]';
const originalUpdateDoc = updateDoc.getMockImplementation();
const originalGetToken = notifications.getExpoPushTokenAsync.getMockImplementation();

// Third-party UI modules the profile screen renders; stubbed so the screen loads under happy-dom.
mock.module('expo-image', () => ({ Image: () => null, default: () => null }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  SafeAreaView: ({ children }) => createElement('div', null, children),
  SafeAreaProvider: ({ children }) => children,
}));
// Profile hooks unrelated to logout (avatar upload, unread badge); stubbed so their native
// dependencies do not load. Logout behavior is what T16 checks.
mock.module('../src/domains/profile/hooks/use-avatar-picker.ts', () => ({
  useAvatarPicker: () => ({ errorMessage: null, isUploading: false, pickAvatar: () => {} }),
}));
// T22: the profile badge now reads `useInbox()` from the notifications domain, whose chat items come
// from the chat domain's `useUserChats()`. That hook is stubbed with a fake live list (empty by
// default, so the profile screen shows no unread chats unless a T22 test fills it), and
// `markChatAsRead` is a spy that calls through to the real chat service by default.
const userChatsFeed = { items: [], isLoading: false, listeners: new Set() };
function emitUserChats(items) {
  userChatsFeed.items = items;
  for (const listener of userChatsFeed.listeners) listener();
}
function subscribeUserChats(listener) {
  userChatsFeed.listeners.add(listener);
  return () => userChatsFeed.listeners.delete(listener);
}
const useUserChatsMock = mock(() => {
  const items = useSyncExternalStore(subscribeUserChats, () => userChatsFeed.items);
  return { items, isLoading: userChatsFeed.isLoading, error: null, refresh: async () => {}, reload: async () => {} };
});
const realUserChatsModule = await import('../src/domains/chat/hooks/use-user-chats.ts').catch(() => ({}));
mock.module('../src/domains/chat/hooks/use-user-chats.ts', () => ({ ...realUserChatsModule, useUserChats: useUserChatsMock }));
let realChatService = {};
let realChatServiceError = null;
try {
  realChatService = await import('../src/domains/chat/services/chat.service.ts');
} catch (error) {
  realChatServiceError = error;
}
const callThroughChat = (name) => (...args) => {
  if (typeof realChatService[name] !== 'function') throw realChatServiceError ?? new Error(`chat.service does not export ${name}`);
  return realChatService[name](...args);
};
const markChatAsReadMock = mock(callThroughChat('markChatAsRead'));
mock.module('../src/domains/chat/services/chat.service.ts', () => ({ ...realChatService, markChatAsRead: markChatAsReadMock }));
let profileLoadError = null;
const profileModule = await import('../src/domains/profile/screens/profile-screen.tsx').catch((error) => {
  profileLoadError = error;
  return {};
});

function tokenRemovals() {
  return [...updateDoc.mock.calls, ...setDoc.mock.calls].filter(([, data]) => data?.expo_push_tokens?.__op === 'arrayRemove');
}
function overwritesOfTokens() {
  // Any write that would replace the whole token list (and so drop other devices' tokens).
  return [...updateDoc.mock.calls, ...setDoc.mock.calls].filter(([, data]) => Array.isArray(data?.expo_push_tokens));
}
async function mountProfile() {
  const Screen = profileModule.ProfileScreen ?? profileModule.default;
  if (!Screen) throw profileLoadError ?? new Error('profile-screen does not export ProfileScreen');
  await render(createElement(Screen));
  await settle();
}
function logoutButton() {
  return [...container.querySelectorAll('button')].find((button) =>
    /sair|logout/i.test(`${button.textContent} ${button.getAttribute('aria-label') ?? ''}`),
  );
}
async function pressLogout() {
  const button = logoutButton();
  if (!button) throw new Error('no logout button (text or accessibilityLabel matching /sair|logout/i) on the profile screen');
  await click(button);
  const alertCall = alertMock.alert.mock.calls.at(-1);
  if (alertCall) {
    const options = alertCall[2] ?? [];
    const confirm = options.find((option) => option?.style === 'destructive') ?? options.at(-1);
    await act(async () => {
      await confirm?.onPress?.();
    });
  }
  await settle(50);
}

describe('T16 unregisterDevice (AC2 client side, E9, D2)', () => {
  afterEach(() => {
    updateDoc.mockImplementation(originalUpdateDoc);
    notifications.getExpoPushTokenAsync.mockImplementation(originalGetToken);
  });

  test("removes only this device's Expo token with arrayRemove from users/{uid}.expo_push_tokens", async () => {
    setPermissions('granted', true);
    await service.unregisterDevice('alice');
    expect(notifications.getExpoPushTokenAsync).toHaveBeenCalled();
    expect(arrayRemove).toHaveBeenCalledWith(DEVICE_TOKEN);
    const removals = tokenRemovals();
    expect(removals).toHaveLength(1);
    expect(removals[0][0]).toEqual({ __ref: 'users/alice' });
    expect(removals[0][1].expo_push_tokens.values).toEqual([DEVICE_TOKEN]);
  });

  test('never overwrites the token list and adds nothing, so other devices keep their tokens (E9)', async () => {
    setPermissions('granted', true);
    await service.unregisterDevice('alice');
    expect(overwritesOfTokens()).toHaveLength(0);
    expect(tokenWrites()).toHaveLength(0);
  });

  test('on a second device, removes that device\'s token only (E9)', async () => {
    setPermissions('granted', true);
    notifications.getExpoPushTokenAsync.mockImplementation(async () => {
      calls.push('getExpoPushTokenAsync');
      return { type: 'expo', data: SECOND_DEVICE_TOKEN };
    });
    await service.unregisterDevice('alice');
    const removals = tokenRemovals();
    expect(removals).toHaveLength(1);
    expect(removals[0][1].expo_push_tokens.values).toEqual([SECOND_DEVICE_TOKEN]);
    expect(arrayRemove).not.toHaveBeenCalledWith(DEVICE_TOKEN);
  });

  test('the notifications barrel exports unregisterDevice', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.unregisterDevice).toBe('function');
  });
});

describe('T16 logout from the profile screen (AC2 client side, E9, D9)', () => {
  afterEach(() => {
    updateDoc.mockImplementation(originalUpdateDoc);
    notifications.getExpoPushTokenAsync.mockImplementation(originalGetToken);
    authLogout.mockClear();
    alertMock.alert.mockClear();
  });

  test("logout removes this device's token (arrayRemove on users/{uid}) before calling logout()", async () => {
    setPermissions('granted', true);
    await mountProfile();
    await pressLogout();
    const removals = tokenRemovals();
    expect(removals).toHaveLength(1);
    expect(removals[0][0]).toEqual({ __ref: 'users/alice' });
    expect(removals[0][1].expo_push_tokens.values).toEqual([DEVICE_TOKEN]);
    expect(authLogout).toHaveBeenCalledTimes(1);
    const removedAt = calls.indexOf('updateDoc');
    expect(removedAt).toBeGreaterThan(-1);
    expect(removedAt).toBeLessThan(calls.indexOf('logout'));
  });

  test('logout leaves the other devices\' tokens: no overwrite of expo_push_tokens (E9)', async () => {
    setPermissions('granted', true);
    await mountProfile();
    await pressLogout();
    expect(overwritesOfTokens()).toHaveLength(0);
    expect(arrayRemove.mock.calls.flat()).toEqual([DEVICE_TOKEN]);
  });

  test('logout() waits until unregisterDevice has finished', async () => {
    setPermissions('granted', true);
    let finishRemoval;
    updateDoc.mockImplementation(
      (_ref, data) =>
        new Promise((resolve) => {
          finishRemoval = () => {
            calls.push('updateDoc');
            resolve();
          };
          if (data?.expo_push_tokens?.__op !== 'arrayRemove') finishRemoval();
        }),
    );
    await mountProfile();
    await pressLogout();
    expect(tokenRemovals()).toHaveLength(1);
    expect(authLogout).not.toHaveBeenCalled();
    await act(async () => finishRemoval());
    await settle(50);
    expect(authLogout).toHaveBeenCalledTimes(1);
  });

  test('a failing token removal (Firestore error) still logs out (D9)', async () => {
    setPermissions('granted', true);
    updateDoc.mockImplementation(async (_ref, data) => {
      if (data?.expo_push_tokens?.__op === 'arrayRemove') throw new Error('offline');
    });
    await mountProfile();
    await pressLogout();
    expect(tokenRemovals()).toHaveLength(1);
    expect(authLogout).toHaveBeenCalledTimes(1);
  });

  test('a failing token fetch still logs out (D9)', async () => {
    setPermissions('granted', true);
    notifications.getExpoPushTokenAsync.mockImplementation(async () => {
      throw new Error('no network');
    });
    await mountProfile();
    await pressLogout();
    expect(authLogout).toHaveBeenCalledTimes(1);
  });

  test('profile-screen.tsx imports unregisterDevice from "@/domains/notifications" (D9)', () => {
    const source = readFileSync(join(ROOT, 'src/domains/profile/screens/profile-screen.tsx'), 'utf8');
    // Booleans, so a failure does not print the whole file.
    expect(/import\s*\{[^}]*unregisterDevice[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/.test(source)).toBe(true);
    expect(/await\s+unregisterDevice\(/.test(source)).toBe(true);
  });
});

// ===========================================================================
// T18 - AC3, AC7 (toggle), AC12 (toggle): notification settings screen (plan D2, A4)
// ===========================================================================
// Assumptions (not pinned by plan.md "Signatures"):
// - The screen is exported as `NotificationSettingsScreen` (named or default) from
//   notification-settings-screen.tsx and from the notifications barrel; it needs no props.
// - Settings are read from `users/{uid}` (uid = `useAuth().user.id`) with `getDoc` or `onSnapshot`
//   on `doc(db, 'users', uid)`; the tests answer both with the same profile document.
// - Each toggle is a react-native `Switch` (checkbox in the mock); its label is a `Text`
//   whose whole text is "Conversas" or "Fórum", and the label and its Switch share a
//   container that holds no other Switch.
// - A change writes only the changed key to `users/{uid}`: either `updateDoc` with a dotted
//   path (`{ 'notification_settings.chat': false }`) or `setDoc(..., { notification_settings: { chat: false } }, { merge: true })`.
//   Writing the whole `notification_settings` map or a non-merge `setDoc` counts as an overwrite.
// - The permission state comes from `getPermissionState()` (expo-notifications mock):
//   denied + cannot ask again = 'blocked'.
// - The profile menu entry navigates with expo-router `router` / `useRouter()` (`push`, `navigate`
//   or `replace`) to `/notification-settings`.
const CHAT_LABEL = 'Conversas';
const FORUM_LABEL = 'Fórum';
const SETTINGS_ROUTE = '/notification-settings';
const SETTINGS_MENU_LABEL = 'Configurar notificações';
const originalGetDoc = firestore.getDoc.getMockImplementation();
const originalOnSnapshot = firestore.onSnapshot.getMockImplementation();

let settingsScreenLoadError = null;
const settingsScreenModule = await import('../src/domains/notifications/screens/notification-settings-screen.tsx').catch((error) => {
  settingsScreenLoadError = error;
  return {};
});

// The `users/alice` document as stored in Firestore; `undefined` = document missing.
let aliceProfile;
function userSnapshot(ref) {
  const data = ref?.__ref === 'users/alice' ? aliceProfile : undefined;
  return {
    id: String(ref?.__ref ?? '').split('/').at(-1),
    ref,
    exists: () => data !== undefined,
    data: () => data,
    get: (field) => String(field).split('.').reduce((value, key) => value?.[key], data),
  };
}
function serveProfile(profile) {
  aliceProfile = profile;
  firestore.getDoc.mockImplementation(async (ref) => userSnapshot(ref));
  firestore.onSnapshot.mockImplementation((ref, ...rest) => {
    const next = rest.find((arg) => typeof arg === 'function') ?? rest.find((arg) => typeof arg?.next === 'function')?.next;
    const timer = setTimeout(() => next?.(userSnapshot(ref)), 0);
    return () => clearTimeout(timer);
  });
}
async function mountSettingsScreen() {
  const Screen = settingsScreenModule.NotificationSettingsScreen ?? settingsScreenModule.default;
  if (!Screen) throw settingsScreenLoadError ?? new Error('notification-settings-screen does not export NotificationSettingsScreen');
  await render(createElement(Screen));
  await settle(50);
}
function toggleFor(label) {
  const labels = [...container.querySelectorAll('*')].filter(
    (element) => element.children.length === 0 && element.textContent.trim() === label,
  );
  if (labels.length === 0) throw new Error(`no element with the text "${label}" on the settings screen`);
  for (const element of labels) {
    for (let node = element.parentElement; node && node !== container.parentElement; node = node.parentElement) {
      const switches = node.querySelectorAll('input[type="checkbox"]');
      if (switches.length === 1) return switches[0];
      if (switches.length > 1) break;
    }
  }
  throw new Error(`no Switch found next to "${label}"`);
}
// Every write to users/alice that touches notification_settings, normalised to the keys it sets.
function settingsWrites() {
  const writes = [];
  for (const [ref, data] of updateDoc.mock.calls) {
    if (!data || typeof data !== 'object') continue;
    const fields = {};
    let overwrite = false;
    let touches = false;
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith('notification_settings.')) {
        touches = true;
        fields[key.slice('notification_settings.'.length)] = value;
      } else if (key === 'notification_settings') {
        touches = true;
        overwrite = true;
        Object.assign(fields, value);
      }
    }
    if (touches) writes.push({ method: 'updateDoc', ref, fields, overwrite });
  }
  for (const [ref, data, options] of setDoc.mock.calls) {
    if (!data?.notification_settings) continue;
    writes.push({ method: 'setDoc', ref, fields: { ...data.notification_settings }, overwrite: options?.merge !== true });
  }
  return writes;
}
function expectSingleWrite(fields) {
  const writes = settingsWrites();
  expect(writes).toHaveLength(1);
  expect(writes[0].ref).toEqual({ __ref: 'users/alice' });
  expect(writes[0].overwrite).toBe(false);
  expect(writes[0].fields).toEqual(fields);
}

describe('T18 notification settings toggles (AC7, AC12, A4, D2)', () => {
  afterEach(() => {
    aliceProfile = undefined;
    firestore.getDoc.mockImplementation(originalGetDoc);
    firestore.onSnapshot.mockImplementation(originalOnSnapshot);
    updateDoc.mockImplementation(originalUpdateDoc);
  });

  test('shows the toggles "Conversas" and "Fórum"', async () => {
    serveProfile({ notification_settings: { chat: true, forum: true } });
    await mountSettingsScreen();
    expect(toggleFor(CHAT_LABEL)).toBeDefined();
    expect(toggleFor(FORUM_LABEL)).toBeDefined();
  });

  test('profile without notification_settings: both toggles are on (A4)', async () => {
    serveProfile({ expo_push_tokens: [] });
    await mountSettingsScreen();
    expect(toggleFor(CHAT_LABEL).checked).toBe(true);
    expect(toggleFor(FORUM_LABEL).checked).toBe(true);
  });

  test('notification_settings with a missing key: that toggle is on (A4)', async () => {
    serveProfile({ notification_settings: { forum: false } });
    await mountSettingsScreen();
    expect(toggleFor(CHAT_LABEL).checked).toBe(true);
    expect(toggleFor(FORUM_LABEL).checked).toBe(false);
  });

  test('reads chat == false: "Conversas" is off and "Fórum" is on (AC7)', async () => {
    serveProfile({ notification_settings: { chat: false, forum: true } });
    await mountSettingsScreen();
    expect(toggleFor(CHAT_LABEL).checked).toBe(false);
    expect(toggleFor(FORUM_LABEL).checked).toBe(true);
  });

  test('reads forum == false: "Fórum" is off and "Conversas" is on (AC12)', async () => {
    serveProfile({ notification_settings: { chat: true, forum: false } });
    await mountSettingsScreen();
    expect(toggleFor(CHAT_LABEL).checked).toBe(true);
    expect(toggleFor(FORUM_LABEL).checked).toBe(false);
  });

  test('turning "Conversas" off writes only notification_settings.chat = false to users/{uid} (AC7)', async () => {
    serveProfile({ notification_settings: { chat: true, forum: true } });
    await mountSettingsScreen();
    await click(toggleFor(CHAT_LABEL));
    await settle();
    expectSingleWrite({ chat: false });
  });

  test('turning "Fórum" off writes only notification_settings.forum = false to users/{uid} (AC12)', async () => {
    serveProfile({ notification_settings: { chat: true, forum: true } });
    await mountSettingsScreen();
    await click(toggleFor(FORUM_LABEL));
    await settle();
    expectSingleWrite({ forum: false });
  });

  test('turning "Conversas" back on writes only notification_settings.chat = true and leaves forum = false alone', async () => {
    serveProfile({ notification_settings: { chat: false, forum: false } });
    await mountSettingsScreen();
    await click(toggleFor(CHAT_LABEL));
    await settle();
    expectSingleWrite({ chat: true });
  });

  test('turning "Fórum" off on a profile without notification_settings writes only the forum key (A4)', async () => {
    serveProfile({});
    await mountSettingsScreen();
    await click(toggleFor(FORUM_LABEL));
    await settle();
    expectSingleWrite({ forum: false });
  });

  test('opening the screen writes nothing', async () => {
    serveProfile({});
    await mountSettingsScreen();
    expect(settingsWrites()).toHaveLength(0);
  });
});

describe('T18 notification settings permission state (AC3, E11)', () => {
  afterEach(() => {
    aliceProfile = undefined;
    firestore.getDoc.mockImplementation(originalGetDoc);
    firestore.onSnapshot.mockImplementation(originalOnSnapshot);
  });

  test('permission blocked: shows the blocked text and "Abrir configurações" (AC3)', async () => {
    serveProfile({});
    setPermissions('denied', false);
    await mountSettingsScreen();
    expect(container.textContent).toContain(BLOCKED_TEXT);
    expect(openSettingsButton()).toBeDefined();
  });

  test('permission blocked: "Abrir configurações" calls Linking.openSettings (AC3)', async () => {
    serveProfile({});
    setPermissions('denied', false);
    await mountSettingsScreen();
    const button = openSettingsButton();
    expect(button).toBeDefined();
    await click(button);
    expect(linking.openSettings).toHaveBeenCalledTimes(1);
  });

  test('permission granted: no blocked text and no "Abrir configurações"', async () => {
    serveProfile({});
    setPermissions('granted', true);
    await mountSettingsScreen();
    expect(container.textContent).not.toContain(BLOCKED_TEXT);
    expect(openSettingsButton()).toBeUndefined();
  });
});

describe('T18 wiring (done-when)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');

  afterEach(() => {
    for (const fn of Object.values(routerMock)) fn.mockClear();
  });

  test('the notifications barrel exports NotificationSettingsScreen', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.NotificationSettingsScreen).toBe('function');
  });

  test('src/app/(logged)/notification-settings.tsx only mounts NotificationSettingsScreen from "@/domains/notifications"', () => {
    const path = 'src/app/(logged)/notification-settings.tsx';
    expect(existsSync(join(ROOT, path))).toBe(true);
    const source = read(path);
    expect(/import\s*\{[^}]*NotificationSettingsScreen[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/.test(source)).toBe(true);
    expect(source).toContain('<NotificationSettingsScreen');
    // Thin route (AGENTS.md): no Firestore, hooks or Switches in the route file.
    expect(/firebase|useState|useEffect|Switch/.test(source)).toBe(false);
  });

  test('the profile menu has "Configurar notificações" that navigates to /notification-settings', async () => {
    await mountProfile();
    const entry = [...container.querySelectorAll('button')].find((button) =>
      `${button.textContent} ${button.getAttribute('aria-label') ?? ''}`.includes(SETTINGS_MENU_LABEL),
    );
    expect(entry).toBeDefined();
    await click(entry);
    const paths = navigations().map((nav) => nav.path);
    expect(paths).toEqual([SETTINGS_ROUTE]);
  });
});

// ===========================================================================
// T19 - AC6 (UI): mute one chat (plan D2, "Signatures", "Pinned observables")
// ===========================================================================
// Assumptions (not pinned by spec.md / plan.md):
// - `setChatMuted(userId, chatId, muted)` writes with
//   `updateDoc(doc(db, 'users', userId), { muted_chat_ids: arrayUnion(chatId) | arrayRemove(chatId) })` (brief).
// - `subscribeToMutedChats(userId, cb)` listens to `users/{userId}` with `onSnapshot` and calls `cb`
//   with `muted_chat_ids` (missing field or missing document = []), and returns an unsubscribe function.
// - `useChatMute(chatId)` takes the uid from `useAuth().user.id` (mocked as 'alice') and gets its
//   state from `subscribeToMutedChats`; `toggleMute()` calls `setChatMuted(uid, chatId, !isMuted)`.
// - Rendering the real ChatScreen pulls in its whole dependency tree, so the header action is checked
//   through `useChatMute` in a small host that renders the plan's labels, plus a source check of
//   chat-screen.tsx (as the T15 wiring tests do).
const MUTE_LABEL = 'Silenciar conversa';
const UNMUTE_LABEL = 'Reativar notificações';
const MUTED_CHAT = 'chat-alice-bob';

let chatServiceLoadError = null;
const chatServiceModule = await import('../src/domains/chat/services/chat.service.ts').catch((error) => {
  chatServiceLoadError = error;
  return {};
});
let chatMuteLoadError = null;
const chatMuteModule = await import('../src/domains/chat/hooks/use-chat-mute.ts').catch((error) => {
  chatMuteLoadError = error;
  return {};
});
const chatService = new Proxy(chatServiceModule, {
  get(target, key) {
    if (!(key in target)) throw chatServiceLoadError ?? new Error(`chat.service does not export ${String(key)}`);
    return target[key];
  },
});

function mutedWrites() {
  return [...updateDoc.mock.calls, ...setDoc.mock.calls].filter(([, data]) => data && 'muted_chat_ids' in data);
}

let lastMute;
function ChatMuteHost({ chatId }) {
  lastMute = chatMuteModule.useChatMute(chatId);
  return createElement(
    'button',
    { onClick: () => lastMute.toggleMute() },
    lastMute.isMuted ? UNMUTE_LABEL : MUTE_LABEL,
  );
}
async function mountChatMute(chatId = MUTED_CHAT) {
  if (!chatMuteModule.useChatMute) throw chatMuteLoadError ?? new Error('use-chat-mute does not export useChatMute');
  await render(createElement(ChatMuteHost, { chatId }));
  await settle(50);
}

describe('T19 setChatMuted (AC6, D2)', () => {
  test('muting adds the chat ID to users/{uid}.muted_chat_ids with arrayUnion', async () => {
    await chatService.setChatMuted('alice', MUTED_CHAT, true);
    const writes = mutedWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
    expect(writes[0][1].muted_chat_ids).toEqual({ __op: 'arrayUnion', values: [MUTED_CHAT] });
  });

  test('unmuting removes the chat ID from users/{uid}.muted_chat_ids with arrayRemove', async () => {
    await chatService.setChatMuted('alice', MUTED_CHAT, false);
    const writes = mutedWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
    expect(writes[0][1].muted_chat_ids).toEqual({ __op: 'arrayRemove', values: [MUTED_CHAT] });
  });

  test('never overwrites the whole muted list', async () => {
    await chatService.setChatMuted('alice', MUTED_CHAT, true);
    await chatService.setChatMuted('alice', MUTED_CHAT, false);
    expect(mutedWrites().filter(([, data]) => Array.isArray(data.muted_chat_ids))).toHaveLength(0);
  });
});

describe('T19 subscribeToMutedChats (AC6, D2)', () => {
  afterEach(() => {
    aliceProfile = undefined;
    firestore.getDoc.mockImplementation(originalGetDoc);
    firestore.onSnapshot.mockImplementation(originalOnSnapshot);
  });

  test('delivers users/{uid}.muted_chat_ids live', async () => {
    serveProfile({ muted_chat_ids: [MUTED_CHAT, 'group-1'] });
    const received = [];
    const unsubscribe = chatService.subscribeToMutedChats('alice', (ids) => received.push(ids));
    await settle();
    expect(firestore.onSnapshot).toHaveBeenCalled();
    expect(firestore.onSnapshot.mock.calls.some(([ref]) => ref?.__ref === 'users/alice')).toBe(true);
    expect(received.at(-1)).toEqual([MUTED_CHAT, 'group-1']);
    expect(typeof unsubscribe).toBe('function');
    unsubscribe();
  });

  test('a profile without muted_chat_ids delivers []', async () => {
    serveProfile({});
    const received = [];
    const unsubscribe = chatService.subscribeToMutedChats('alice', (ids) => received.push(ids));
    await settle();
    expect(received.at(-1)).toEqual([]);
    unsubscribe?.();
  });
});

describe('T19 chat header mute action through useChatMute (AC6, plan "Pinned observables")', () => {
  afterEach(() => {
    aliceProfile = undefined;
    lastMute = undefined;
    firestore.getDoc.mockImplementation(originalGetDoc);
    firestore.onSnapshot.mockImplementation(originalOnSnapshot);
  });

  test(`chat not in muted_chat_ids: isMuted is false and the action reads "${MUTE_LABEL}"`, async () => {
    serveProfile({ muted_chat_ids: ['other-chat'] });
    await mountChatMute();
    expect(lastMute.isMuted).toBe(false);
    expect(container.textContent).toBe(MUTE_LABEL);
  });

  test(`profile without muted_chat_ids: the action reads "${MUTE_LABEL}"`, async () => {
    serveProfile({});
    await mountChatMute();
    expect(lastMute.isMuted).toBe(false);
    expect(container.textContent).toBe(MUTE_LABEL);
  });

  test(`chat in muted_chat_ids: isMuted is true and the action reads "${UNMUTE_LABEL}"`, async () => {
    serveProfile({ muted_chat_ids: [MUTED_CHAT] });
    await mountChatMute();
    expect(lastMute.isMuted).toBe(true);
    expect(container.textContent).toBe(UNMUTE_LABEL);
  });

  test('pressing the action on an unmuted chat adds it with arrayUnion to users/alice', async () => {
    serveProfile({ muted_chat_ids: [] });
    await mountChatMute();
    await click(container.querySelector('button'));
    await settle();
    const writes = mutedWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
    expect(writes[0][1].muted_chat_ids).toEqual({ __op: 'arrayUnion', values: [MUTED_CHAT] });
  });

  test('pressing the action on a muted chat removes it with arrayRemove from users/alice', async () => {
    serveProfile({ muted_chat_ids: [MUTED_CHAT] });
    await mountChatMute();
    await click(container.querySelector('button'));
    await settle();
    const writes = mutedWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toEqual({ __ref: 'users/alice' });
    expect(writes[0][1].muted_chat_ids).toEqual({ __op: 'arrayRemove', values: [MUTED_CHAT] });
  });

  test('mounting writes nothing', async () => {
    serveProfile({ muted_chat_ids: [MUTED_CHAT] });
    await mountChatMute();
    expect(mutedWrites()).toHaveLength(0);
  });
});

describe('T19 wiring (done-when)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');

  test('the chat hooks barrel exports useChatMute', async () => {
    const hooks = await import('../src/domains/chat/hooks/index.ts');
    expect(typeof hooks.useChatMute).toBe('function');
  });

  test('chat-screen.tsx uses useChatMute and shows both labels on a header action that calls toggleMute', () => {
    const source = read('src/domains/chat/screens/chat-screen.tsx');
    expect(source).toMatch(/useChatMute\(/);
    expect(source).toContain(MUTE_LABEL);
    expect(source).toContain(UNMUTE_LABEL);
    expect(source).toContain('toggleMute');
    expect(source).toContain('isMuted');
  });
});

// ===========================================================================
// T20 - AC8 (UI), AC9 (button), A6
// ===========================================================================
// - `useTopicFollow(topicId, topicTitle)` reads the follow state from `subscribeToTopicFollow(topicId, uid, cb)`
//   and `toggleFollow()` calls `followTopic(topicId, uid, topicTitle)` or `unfollowTopic(topicId, uid)`.
// - `FollowButton({ topicId, topicTitle })` reads "Seguir" / "Seguindo" (plan "Pinned observables").
// - The forum service is mocked: the four follow functions are spies that call through to the real
//   module by default, so later tests that use the real service are not affected.
// - Rendering the real TopicDetailScreen pulls in a large tree, so the screen wiring (FollowButton and
//   markTopicSeen on open, A6 / D3) is a source check of topic-detail-screen.tsx, as the T15 wiring tests do.
const FOLLOW_LABEL = 'Seguir';
const FOLLOWING_LABEL = 'Seguindo';
const FOLLOW_TOPIC_ID = 'topic-1';
const FOLLOW_TOPIC_TITLE = 'Topic title';

let realForumService = {};
let realForumServiceError = null;
try {
  realForumService = await import('../src/domains/forum/services/forum.service.ts');
} catch (error) {
  realForumServiceError = error;
}
const callThrough = (name) => (...args) => {
  if (typeof realForumService[name] !== 'function') {
    throw realForumServiceError ?? new Error(`forum.service does not export ${name}`);
  }
  return realForumService[name](...args);
};
const forumFollowMocks = {
  followTopic: mock(callThrough('followTopic')),
  unfollowTopic: mock(callThrough('unfollowTopic')),
  markTopicSeen: mock(callThrough('markTopicSeen')),
  subscribeToTopicFollow: mock(callThrough('subscribeToTopicFollow')),
};
mock.module('../src/domains/forum/services/forum.service.ts', () => ({ ...realForumService, ...forumFollowMocks }));

let topicFollowLoadError = null;
const topicFollowModule = await import('../src/domains/forum/hooks/use-topic-follow.ts').catch((error) => {
  topicFollowLoadError = error;
  return {};
});
let followButtonLoadError = null;
const followButtonModule = await import('../src/domains/forum/components/follow-button.tsx').catch((error) => {
  followButtonLoadError = error;
  return {};
});

// Fake live follow document: subscribers get the current value and every later change.
const followFeed = { value: null, listeners: new Set(), unsubscribes: 0 };
function emitFollow(value) {
  followFeed.value = value;
  for (const listener of followFeed.listeners) listener(value);
}
const followOf = (topicId = FOLLOW_TOPIC_ID, topicTitle = FOLLOW_TOPIC_TITLE) => ({
  topicId,
  topicTitle,
  followedAt: new Date('2026-11-01T10:00:00Z'),
  unreadReplies: 0,
  lastReplyAt: null,
  lastReplyAuthorName: null,
});
function useFakeFollowBackend(initial) {
  // Reset here, not only in the describe afterEach: the top-level afterEach unmounts the
  // previous test's root after that reset and bumps the counter via its unsubscribe.
  followFeed.listeners.clear();
  followFeed.unsubscribes = 0;
  followFeed.value = initial;
  forumFollowMocks.subscribeToTopicFollow.mockImplementation((_topicId, _userId, cb) => {
    followFeed.listeners.add(cb);
    cb(followFeed.value);
    return () => {
      followFeed.unsubscribes += 1;
      followFeed.listeners.delete(cb);
    };
  });
  forumFollowMocks.followTopic.mockImplementation(async (topicId, _userId, topicTitle) => {
    await Promise.resolve();
    // No nested act: the caller's act (click / toggleFollow) and settle() flush this.
    emitFollow(followOf(topicId, topicTitle));
  });
  forumFollowMocks.unfollowTopic.mockImplementation(async () => {
    await Promise.resolve();
    emitFollow(null);
  });
  forumFollowMocks.markTopicSeen.mockImplementation(async () => {});
}

let lastTopicFollow;
function TopicFollowHost({ topicId, topicTitle }) {
  lastTopicFollow = topicFollowModule.useTopicFollow(topicId, topicTitle);
  return null;
}
async function mountTopicFollow(topicId = FOLLOW_TOPIC_ID, topicTitle = FOLLOW_TOPIC_TITLE) {
  if (!topicFollowModule.useTopicFollow) throw topicFollowLoadError ?? new Error('use-topic-follow does not export useTopicFollow');
  await render(createElement(TopicFollowHost, { topicId, topicTitle }));
  await settle();
}
async function mountFollowButton(topicId = FOLLOW_TOPIC_ID, topicTitle = FOLLOW_TOPIC_TITLE) {
  if (!followButtonModule.FollowButton) throw followButtonLoadError ?? new Error('follow-button does not export FollowButton');
  await render(createElement(followButtonModule.FollowButton, { topicId, topicTitle }));
  await settle();
}
const followButton = () => container.querySelector('button');
const followText = () => container.textContent.trim();

function resetForumFollowMocks() {
  lastTopicFollow = undefined;
  followFeed.value = null;
  followFeed.listeners.clear();
  followFeed.unsubscribes = 0;
  for (const [name, fn] of Object.entries(forumFollowMocks)) {
    fn.mockClear();
    fn.mockImplementation(callThrough(name));
  }
}

describe('T20 useTopicFollow (AC8 UI, AC9, plan "Signatures")', () => {
  afterEach(resetForumFollowMocks);

  test('subscribes with subscribeToTopicFollow(topicId, uid of the logged user, cb)', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    expect(forumFollowMocks.subscribeToTopicFollow).toHaveBeenCalled();
    const [topicId, userId, cb] = forumFollowMocks.subscribeToTopicFollow.mock.calls[0];
    expect(topicId).toBe(FOLLOW_TOPIC_ID);
    expect(userId).toBe('alice');
    expect(typeof cb).toBe('function');
  });

  test('isFollowing is false when subscribeToTopicFollow delivers null', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    expect(lastTopicFollow.isFollowing).toBe(false);
  });

  test('isFollowing is true when subscribeToTopicFollow delivers a TopicFollow (AC8: author auto-follow shows as following)', async () => {
    useFakeFollowBackend(followOf());
    await mountTopicFollow();
    expect(lastTopicFollow.isFollowing).toBe(true);
  });

  test('isFollowing follows live changes from the subscription', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    expect(lastTopicFollow.isFollowing).toBe(false);
    await act(async () => emitFollow(followOf()));
    expect(lastTopicFollow.isFollowing).toBe(true);
    await act(async () => emitFollow(null));
    expect(lastTopicFollow.isFollowing).toBe(false);
  });

  test('toggleFollow when not following calls followTopic(topicId, uid, topicTitle) only', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    await act(async () => lastTopicFollow.toggleFollow());
    await settle();
    expect(forumFollowMocks.followTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.followTopic.mock.calls[0]).toEqual([FOLLOW_TOPIC_ID, 'alice', FOLLOW_TOPIC_TITLE]);
    expect(forumFollowMocks.unfollowTopic).not.toHaveBeenCalled();
  });

  test('toggleFollow when following calls unfollowTopic(topicId, uid) only', async () => {
    useFakeFollowBackend(followOf());
    await mountTopicFollow();
    await act(async () => lastTopicFollow.toggleFollow());
    await settle();
    expect(forumFollowMocks.unfollowTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.unfollowTopic.mock.calls[0]).toEqual([FOLLOW_TOPIC_ID, 'alice']);
    expect(forumFollowMocks.followTopic).not.toHaveBeenCalled();
  });

  test('toggleFollow returns a promise', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    let result;
    await act(async () => {
      result = lastTopicFollow.toggleFollow();
      await result;
    });
    expect(result).toBeInstanceOf(Promise);
  });

  test('unsubscribes on unmount', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    expect(followFeed.unsubscribes).toBe(0);
    await act(async () => root.unmount());
    root = null;
    expect(followFeed.unsubscribes).toBeGreaterThanOrEqual(1);
  });

  test('mounting does not follow or unfollow', async () => {
    useFakeFollowBackend(null);
    await mountTopicFollow();
    expect(forumFollowMocks.followTopic).not.toHaveBeenCalled();
    expect(forumFollowMocks.unfollowTopic).not.toHaveBeenCalled();
  });
});

describe('T20 FollowButton (AC8 UI, AC9 button, plan "Pinned observables")', () => {
  afterEach(resetForumFollowMocks);

  test(`not following: the button reads "${FOLLOW_LABEL}"`, async () => {
    useFakeFollowBackend(null);
    await mountFollowButton();
    expect(followButton()).not.toBeNull();
    expect(followText()).toContain(FOLLOW_LABEL);
    expect(followText()).not.toContain(FOLLOWING_LABEL);
  });

  test(`following (e.g. the author after creating the topic, AC8): the button reads "${FOLLOWING_LABEL}"`, async () => {
    useFakeFollowBackend(followOf());
    await mountFollowButton();
    expect(followText()).toContain(FOLLOWING_LABEL);
    expect(followText()).not.toContain(FOLLOW_LABEL);
  });

  test('the state comes from subscribeToTopicFollow for the given topic and the logged user', async () => {
    useFakeFollowBackend(null);
    await mountFollowButton();
    expect(forumFollowMocks.subscribeToTopicFollow).toHaveBeenCalled();
    const [topicId, userId] = forumFollowMocks.subscribeToTopicFollow.mock.calls[0];
    expect(topicId).toBe(FOLLOW_TOPIC_ID);
    expect(userId).toBe('alice');
  });

  test(`pressing "${FOLLOW_LABEL}" calls followTopic(topicId, uid, topicTitle) and then shows "${FOLLOWING_LABEL}" (AC9)`, async () => {
    useFakeFollowBackend(null);
    await mountFollowButton();
    await click(followButton());
    await settle();
    expect(forumFollowMocks.followTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.followTopic.mock.calls[0]).toEqual([FOLLOW_TOPIC_ID, 'alice', FOLLOW_TOPIC_TITLE]);
    expect(forumFollowMocks.unfollowTopic).not.toHaveBeenCalled();
    expect(followText()).toContain(FOLLOWING_LABEL);
  });

  test(`pressing "${FOLLOWING_LABEL}" calls unfollowTopic(topicId, uid) and then shows "${FOLLOW_LABEL}" (AC9)`, async () => {
    useFakeFollowBackend(followOf());
    await mountFollowButton();
    await click(followButton());
    await settle();
    expect(forumFollowMocks.unfollowTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.unfollowTopic.mock.calls[0]).toEqual([FOLLOW_TOPIC_ID, 'alice']);
    expect(forumFollowMocks.followTopic).not.toHaveBeenCalled();
    expect(followText()).toContain(FOLLOW_LABEL);
    expect(followText()).not.toContain(FOLLOWING_LABEL);
  });

  test('follow then unfollow round trip (AC9)', async () => {
    useFakeFollowBackend(null);
    await mountFollowButton();
    await click(followButton());
    await settle();
    expect(followText()).toContain(FOLLOWING_LABEL);
    await click(followButton());
    await settle();
    expect(followText()).not.toContain(FOLLOWING_LABEL);
    expect(followText()).toContain(FOLLOW_LABEL);
    expect(forumFollowMocks.followTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.unfollowTopic).toHaveBeenCalledTimes(1);
  });
});

describe('T20 wiring (done-when, A6, D3)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');
  const screenPath = 'src/domains/forum/screens/topic-detail-screen.tsx';

  test('the forum hooks barrel re-exports useTopicFollow from use-topic-follow', () => {
    expect(existsSync(join(ROOT, 'src/domains/forum/hooks/use-topic-follow.ts'))).toBe(true);
    const barrel = read('src/domains/forum/hooks/index.ts');
    expect(barrel).toMatch(/use-topic-follow/);
    expect(barrel).toMatch(/useTopicFollow|export \*/);
  });

  test('the forum components barrel re-exports FollowButton from follow-button', () => {
    expect(existsSync(join(ROOT, 'src/domains/forum/components/follow-button.tsx'))).toBe(true);
    const barrel = read('src/domains/forum/components/index.ts');
    expect(barrel).toMatch(/follow-button/);
    expect(barrel).toMatch(/FollowButton|export \*/);
  });

  test('topic-detail-screen.tsx renders <FollowButton with the topic ID and title', () => {
    const source = read(screenPath);
    expect(source).toMatch(/<FollowButton\b/);
    const element = source.slice(source.indexOf('<FollowButton'), source.indexOf('<FollowButton') + 300);
    expect(element).toMatch(/topicId=/);
    expect(element).toMatch(/topicTitle=/);
  });

  test('topic-detail-screen.tsx calls markTopicSeen(topicId, userId) when the topic is opened (A6)', () => {
    const source = read(screenPath);
    expect(source).toMatch(/markTopicSeen\(\s*[^,()]+,\s*[^,()]+\s*\)/);
    // Called from an effect, not at render time.
    expect(source).toMatch(/useEffect|useFocusEffect/);
    const call = source.indexOf('markTopicSeen(');
    const before = source.slice(0, call);
    expect(Math.max(before.lastIndexOf('useEffect('), before.lastIndexOf('useFocusEffect('))).toBeGreaterThan(-1);
  });
});

// ===========================================================================
// T21 - AC9 (list), E6, A9: followed-topics screen (plan D13, "Signatures")
// ===========================================================================
// Assumptions (not pinned by spec.md / plan.md):
// - `useFollowedTopics()` (use-followed-topics.ts) returns `{ follows: TopicFollow[]; isLoading: boolean }`,
//   takes the uid from `useAuth().user.id` (mocked as 'alice'), gets the follows from
//   `subscribeToFollowedTopics(uid, cb)` and reads each topic with `getForumTopic(topicId)` (D13);
//   a topic with `isDeleted: true` or a missing topic (`null`) is dropped (E6). Both functions are
//   imported from forum.service.ts (the brief), so they are spied on like the T20 follow functions.
// - `isLoading` is true until the first list is ready and false after.
// - `FollowedTopicsScreen` (named or default export, no props) renders each follow's `topicTitle` as
//   the whole text of one element, inside a pressable row that navigates with expo-router
//   `router` / `useRouter()` to `/forum/[topicId]` (string or `{ pathname, params }`).
// - The unfollow control in a row is a pressable whose text or accessibilityLabel is "Seguindo"
//   (the pinned FollowButton copy) or matches /deixar de seguir|unfollow/i; it calls
//   `unfollowTopic(topicId, uid)`. No other copy for it is pinned by the plan.
// - Follows with `lastReplyAt: null` are not used in the sort test: their place is not specified.
// - The route file imports the screen from "@/domains/forum" or "@/domains/forum/screens".
const FOLLOWED_ROUTE = '/forum/following';
const FOLLOWED_MENU_LABEL = 'Tópicos seguidos';

const followedListMocks = {
  subscribeToFollowedTopics: mock(callThrough('subscribeToFollowedTopics')),
  getForumTopic: mock(callThrough('getForumTopic')),
};
mock.module('../src/domains/forum/services/forum.service.ts', () => ({
  ...realForumService,
  ...forumFollowMocks,
  ...followedListMocks,
}));

let followedHookLoadError = null;
const followedHookModule = await import('../src/domains/forum/hooks/use-followed-topics.ts').catch((error) => {
  followedHookLoadError = error;
  return {};
});
let followedScreenLoadError = null;
const followedScreenModule = await import('../src/domains/forum/screens/followed-topics-screen.tsx').catch((error) => {
  followedScreenLoadError = error;
  return {};
});

const followed = (topicId, topicTitle, lastReplyAt) => ({
  topicId,
  topicTitle,
  followedAt: new Date('2026-10-01T10:00:00Z'),
  unreadReplies: 0,
  lastReplyAt: lastReplyAt ? new Date(lastReplyAt) : null,
  lastReplyAuthorName: lastReplyAt ? 'Bob' : null,
});
const topicDoc = (id, title, isDeleted = false) => ({ id, title, isDeleted });

// Delivered out of order. The deleted topic has the newest reply, so it would be first if kept.
const OLD = followed('topic-old', 'Tópico antigo', '2026-11-01T10:00:00Z');
const NEW = followed('topic-new', 'Tópico novo', '2026-11-20T10:00:00Z');
const MID = followed('topic-mid', 'Tópico do meio', '2026-11-10T10:00:00Z');
const DELETED = followed('topic-deleted', 'Tópico apagado', '2026-11-25T10:00:00Z');
const MISSING = followed('topic-missing', 'Tópico sumido', '2026-11-22T10:00:00Z');
const FOLLOWED_INPUT = [OLD, DELETED, NEW, MISSING, MID];
const FOLLOWED_TOPICS = [
  topicDoc('topic-old', 'Tópico antigo'),
  topicDoc('topic-new', 'Tópico novo'),
  topicDoc('topic-mid', 'Tópico do meio'),
  topicDoc('topic-deleted', 'Tópico apagado', true),
];

// Fake live followed list: subscribers get the current list and every later change.
const followedFeed = { follows: [], listeners: new Set(), topicListeners: new Set(), unsubscribes: 0, topics: new Map() };
function emitFollowed(follows) {
  followedFeed.follows = follows;
  for (const listener of followedFeed.listeners) listener(follows);
  for (const { topicId, cb } of followedFeed.topicListeners) cb(follows.find((f) => f.topicId === topicId) ?? null);
}
function resetFollowedFeed() {
  followedFeed.follows = [];
  followedFeed.listeners.clear();
  followedFeed.topicListeners.clear();
  followedFeed.unsubscribes = 0;
  followedFeed.topics = new Map();
}
function useFakeFollowedBackend(follows, topics, { deliver = true } = {}) {
  // Reset at the start of each test (T20 lesson): the top-level afterEach unmounts after describe resets.
  resetFollowedFeed();
  for (const fn of [...Object.values(followedListMocks), ...Object.values(forumFollowMocks)]) fn.mockClear();
  for (const fn of Object.values(routerMock)) fn.mockClear();
  followedFeed.follows = follows;
  followedFeed.topics = new Map(topics.map((topic) => [topic.id, topic]));
  followedListMocks.subscribeToFollowedTopics.mockImplementation((_userId, cb) => {
    followedFeed.listeners.add(cb);
    if (deliver) cb(followedFeed.follows);
    return () => {
      followedFeed.unsubscribes += 1;
      followedFeed.listeners.delete(cb);
    };
  });
  followedListMocks.getForumTopic.mockImplementation(async (topicId) => followedFeed.topics.get(topicId) ?? null);
  // Rows may reuse FollowButton (T20), which reads subscribeToTopicFollow per topic.
  forumFollowMocks.subscribeToTopicFollow.mockImplementation((topicId, _userId, cb) => {
    const entry = { topicId, cb };
    followedFeed.topicListeners.add(entry);
    cb(followedFeed.follows.find((f) => f.topicId === topicId) ?? null);
    return () => followedFeed.topicListeners.delete(entry);
  });
  // No nested act: the caller's act (click) and settle() flush these.
  forumFollowMocks.unfollowTopic.mockImplementation(async (topicId) => {
    await Promise.resolve();
    emitFollowed(followedFeed.follows.filter((f) => f.topicId !== topicId));
  });
  forumFollowMocks.followTopic.mockImplementation(async () => {});
  forumFollowMocks.markTopicSeen.mockImplementation(async () => {});
}
function resetFollowedMocks() {
  resetFollowedFeed();
  for (const [name, fn] of Object.entries(followedListMocks)) {
    fn.mockClear();
    fn.mockImplementation(callThrough(name));
  }
  resetForumFollowMocks();
  for (const fn of Object.values(routerMock)) fn.mockClear();
}

let lastFollowedTopics;
function FollowedTopicsHost() {
  lastFollowedTopics = followedHookModule.useFollowedTopics();
  return null;
}
async function mountFollowedTopics() {
  if (!followedHookModule.useFollowedTopics) {
    throw followedHookLoadError ?? new Error('use-followed-topics does not export useFollowedTopics');
  }
  await render(createElement(FollowedTopicsHost));
  await settle(50);
}
async function mountFollowedScreen() {
  const Screen = followedScreenModule.FollowedTopicsScreen ?? followedScreenModule.default;
  if (!Screen) throw followedScreenLoadError ?? new Error('followed-topics-screen does not export FollowedTopicsScreen');
  await render(createElement(Screen));
  await settle(50);
}
const followedIds = () => (lastFollowedTopics?.follows ?? []).map((f) => f.topicId);
function titleElement(title) {
  return [...container.querySelectorAll('*')].find((el) => el.children.length === 0 && el.textContent.trim() === title) ?? null;
}
function openRowButton(title) {
  const element = titleElement(title);
  if (!element) throw new Error(`no element with the text "${title}" on the followed-topics screen`);
  const button = element.closest('button');
  if (!button) throw new Error(`the title "${title}" is not inside a pressable row`);
  return button;
}
const UNFOLLOW_PATTERN = /Seguindo|deixar de seguir|unfollow/i;
function unfollowButtonFor(title) {
  const element = titleElement(title);
  if (!element) throw new Error(`no element with the text "${title}" on the followed-topics screen`);
  const otherTitles = FOLLOWED_INPUT.map((f) => f.topicTitle).filter((t) => t !== title);
  for (let node = element.parentElement; node && node !== container.parentElement; node = node.parentElement) {
    if (otherTitles.some((t) => node.textContent.includes(t))) break; // left the row
    const match = [...node.querySelectorAll('button')].find(
      (button) =>
        !button.textContent.includes(title) &&
        UNFOLLOW_PATTERN.test(`${button.textContent} ${button.getAttribute('aria-label') ?? ''}`),
    );
    if (match) return match;
  }
  throw new Error(`no unfollow control ("Seguindo" or /deixar de seguir|unfollow/i) in the row of "${title}"`);
}

describe('T21 useFollowedTopics (AC9 list, A9, E6, D13)', () => {
  afterEach(resetFollowedMocks);

  test('subscribes with subscribeToFollowedTopics(uid of the logged user, cb)', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedListMocks.subscribeToFollowedTopics).toHaveBeenCalled();
    const [userId, cb] = followedListMocks.subscribeToFollowedTopics.mock.calls[0];
    expect(userId).toBe('alice');
    expect(typeof cb).toBe('function');
  });

  test('reads each followed topic by ID with getForumTopic (D13)', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedTopics();
    const read = new Set(followedListMocks.getForumTopic.mock.calls.map(([id]) => id));
    for (const follow of FOLLOWED_INPUT) expect(read.has(follow.topicId)).toBe(true);
  });

  test('sorts follows by lastReplyAt, most recent first (A9)', async () => {
    useFakeFollowedBackend([OLD, NEW, MID], FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedIds()).toEqual(['topic-new', 'topic-mid', 'topic-old']);
  });

  test('drops deleted and missing topics and keeps the rest sorted (E6, A9)', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedIds()).toEqual(['topic-new', 'topic-mid', 'topic-old']);
  });

  test('returns the TopicFollow objects from the subscription (topicTitle kept)', async () => {
    useFakeFollowedBackend([NEW], FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(lastFollowedTopics.follows).toHaveLength(1);
    expect(lastFollowedTopics.follows[0]).toMatchObject({ topicId: 'topic-new', topicTitle: 'Tópico novo' });
  });

  test('isLoading is true before the first list and false once it is ready', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS, { deliver: false });
    await mountFollowedTopics();
    expect(lastFollowedTopics.isLoading).toBe(true);
    await act(async () => emitFollowed(FOLLOWED_INPUT));
    await settle(50);
    expect(lastFollowedTopics.isLoading).toBe(false);
    expect(followedIds()).toEqual(['topic-new', 'topic-mid', 'topic-old']);
  });

  test('a topic leaves the list when its follow is removed (AC9 unfollow)', async () => {
    useFakeFollowedBackend([OLD, NEW, MID], FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedIds()).toContain('topic-mid');
    await act(async () => emitFollowed([OLD, NEW]));
    await settle(50);
    expect(followedIds()).toEqual(['topic-new', 'topic-old']);
  });

  test('a newly followed topic appears in the list (AC9 follow)', async () => {
    useFakeFollowedBackend([OLD], FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedIds()).toEqual(['topic-old']);
    await act(async () => emitFollowed([OLD, NEW]));
    await settle(50);
    expect(followedIds()).toEqual(['topic-new', 'topic-old']);
  });

  test('unsubscribes on unmount', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedTopics();
    expect(followedFeed.unsubscribes).toBe(0);
    await act(async () => root.unmount());
    root = null;
    expect(followedFeed.unsubscribes).toBeGreaterThanOrEqual(1);
  });
});

describe('T21 FollowedTopicsScreen (AC9 list, A9, E6)', () => {
  afterEach(resetFollowedMocks);

  test('lists the non-deleted followed topics by title, most recent reply first (A9, E6)', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedScreen();
    const text = container.textContent;
    const positions = [NEW, MID, OLD].map((f) => text.indexOf(f.topicTitle));
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text).not.toContain(DELETED.topicTitle);
    expect(text).not.toContain(MISSING.topicTitle);
  });

  test('pressing a topic opens /forum/[topicId]', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedScreen();
    await click(openRowButton(MID.topicTitle));
    const paths = navigations().map((nav) => nav.path);
    expect(paths).toEqual(['/forum/topic-mid']);
  });

  test('unfollowing from the list calls unfollowTopic(topicId, uid) and the topic disappears (AC9)', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedScreen();
    expect(container.textContent).toContain(MID.topicTitle);
    await click(unfollowButtonFor(MID.topicTitle));
    await settle(50);
    expect(forumFollowMocks.unfollowTopic).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.unfollowTopic.mock.calls[0]).toEqual(['topic-mid', 'alice']);
    expect(container.textContent).not.toContain(MID.topicTitle);
    expect(container.textContent).toContain(NEW.topicTitle);
    expect(container.textContent).toContain(OLD.topicTitle);
  });

  test('mounting does not follow or unfollow anything', async () => {
    useFakeFollowedBackend(FOLLOWED_INPUT, FOLLOWED_TOPICS);
    await mountFollowedScreen();
    expect(forumFollowMocks.unfollowTopic).not.toHaveBeenCalled();
    expect(forumFollowMocks.followTopic).not.toHaveBeenCalled();
  });
});

describe('T21 wiring (done-when)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');

  afterEach(resetFollowedMocks);

  test('the forum screens barrel re-exports FollowedTopicsScreen from followed-topics-screen', () => {
    expect(existsSync(join(ROOT, 'src/domains/forum/screens/followed-topics-screen.tsx'))).toBe(true);
    const barrel = read('src/domains/forum/screens/index.ts');
    expect(barrel).toMatch(/followed-topics-screen/);
    expect(barrel).toMatch(/FollowedTopicsScreen|export \*/);
  });

  test('src/app/(logged)/forum/following.tsx only mounts FollowedTopicsScreen from the forum domain', () => {
    const path = 'src/app/(logged)/forum/following.tsx';
    expect(existsSync(join(ROOT, path))).toBe(true);
    const source = read(path);
    expect(/import\s*\{[^}]*FollowedTopicsScreen[^}]*\}\s*from\s+['"]@\/domains\/forum(\/screens)?['"]/.test(source)).toBe(true);
    expect(source).toContain('<FollowedTopicsScreen');
    // Thin route (AGENTS.md): no Firestore, hooks or service calls in the route file.
    expect(/firebase|useState|useEffect|subscribeToFollowedTopics|getForumTopic|unfollowTopic/.test(source)).toBe(false);
  });

  test(`the profile menu has "${FOLLOWED_MENU_LABEL}" that navigates to ${FOLLOWED_ROUTE}`, async () => {
    for (const fn of Object.values(routerMock)) fn.mockClear();
    await mountProfile();
    const entry = [...container.querySelectorAll('button')].find((button) =>
      `${button.textContent} ${button.getAttribute('aria-label') ?? ''}`.includes(FOLLOWED_MENU_LABEL),
    );
    expect(entry).toBeDefined();
    await click(entry);
    const paths = navigations().map((nav) => nav.path);
    expect(paths).toEqual([FOLLOWED_ROUTE]);
  });
});

// ===========================================================================
// T22 - AC16, AC12 (inbox), E6, A7: real inbox from chat and forum items (plan D13, "Signatures")
// ===========================================================================
// Assumptions (not pinned by spec.md / plan.md):
// - `useInbox()` (src/domains/notifications/hooks/use-inbox.ts) takes the uid from `useAuth().user.id`
//   (mocked as 'alice'), reads chats from the chat domain's `useUserChats()` (stubbed above, next to
//   the profile stubs) and follows from `subscribeToUnreadFollowedTopics(uid, cb)`; each follow's topic
//   is read with `getForumTopic(topicId)` (as in T21), and a topic with `isDeleted: true` or a missing
//   topic (`null`) is dropped (E6).
// - The backend clears the unread state: after `markChatAsRead` the chat comes back from `useUserChats`
//   with `unreadCount: 0`; after `markTopicSeen` the follow leaves the `subscribeToUnreadFollowedTopics`
//   list. The fakes below do this; the hook may also remove the item optimistically.
// - `InboxItem.id` values are not pinned; items are identified by `kind` plus `chat.id` / `follow.topicId`.
// - `ChatSummary` fixtures use only the fields the brief lists; `contact` is `null` for the group chat.
// - `NotificationsScreen` (named or default export, no props) renders each item in its own container;
//   a chat row shows its unread count as a number in some element of the row (format not pinned).
// - Opening the topic row either calls `markTopicSeen('topic-1', uid)` or navigates to `/forum/topic-1`
//   (D11's forum route); the topic screen marks it seen on open (A6, T20).
// - The profile "Notificações" entry is the pressable whose text or accessibilityLabel contains
//   "Notificações" (capital N, so not "Configurar notificações"); the badge is an element inside it
//   whose text holds the count.
// - By default (outside T22 tests) `subscribeToUnreadFollowedTopics` delivers an empty list, so
//   profile-screen mounts in earlier tests do not depend on Firestore query snapshots.
const NEW_MESSAGE_LABEL = 'Nova mensagem';
const forumRowTitle = (topicTitle) => `Novas respostas em ${topicTitle}`;
const forumRowCount = (n) => `${n} nova(s) resposta(s)`;
const INBOX_MENU_LABEL = 'Notificações';

const emptyUnreadFollows = (_userId, cb) => {
  cb([]);
  return () => {};
};
const inboxForumMocks = {
  subscribeToUnreadFollowedTopics: mock(emptyUnreadFollows),
};
mock.module('../src/domains/forum/services/forum.service.ts', () => ({
  ...realForumService,
  ...forumFollowMocks,
  ...followedListMocks,
  ...inboxForumMocks,
}));

let inboxLoadError = null;
const inboxModule = await import('../src/domains/notifications/hooks/use-inbox.ts').catch((error) => {
  inboxLoadError = error;
  return {};
});
let inboxScreenLoadError = null;
const inboxScreenModule = await import('../src/domains/notifications/screens/notifications-screen.tsx').catch((error) => {
  inboxScreenLoadError = error;
  return {};
});

const chatSummary = (id, title, preview, lastMessageAt, unreadCount, contact = null) => ({
  id,
  title,
  avatarUrl: null,
  preview,
  lastMessageAt: new Date(lastMessageAt),
  unreadCount,
  contact,
});
const unreadFollow = (topicId, topicTitle, unreadReplies, lastReplyAt) => ({
  topicId,
  topicTitle,
  followedAt: new Date('2026-10-01T10:00:00Z'),
  unreadReplies,
  lastReplyAt: new Date(lastReplyAt),
  lastReplyAuthorName: 'Dani Lima',
});

// AC16's example: two unread chats (one direct, one group) and one followed topic with new replies.
// Activity times interleave the two kinds, so a merge that does not sort fails.
const CHAT_DIRECT = chatSummary('chat-alice-bob', 'Bob Silva', 'Oi, tudo bem?', '2026-11-20T10:00:00Z', 4, {
  id: 'bob',
  name: 'Bob Silva',
  avatarUrl: null,
});
const CHAT_GROUP = chatSummary('group-1', 'Grupo da turma', 'Reunião amanhã', '2026-11-22T10:00:00Z', 7);
// Read chat with the newest message: must not be listed (unreadCount == 0).
const CHAT_READ = chatSummary('chat-alice-carol', 'Carol Souza', 'Até logo', '2026-11-25T10:00:00Z', 0, {
  id: 'carol',
  name: 'Carol Souza',
  avatarUrl: null,
});
const FOLLOW_UNREAD = unreadFollow('topic-1', 'Tópico seguido', 3, '2026-11-21T10:00:00Z');
// E6: followed topics with new replies whose topic is deleted or gone; both newer than everything else.
const FOLLOW_DELETED = unreadFollow('topic-deleted', 'Tópico apagado', 2, '2026-11-26T10:00:00Z');
const FOLLOW_MISSING = unreadFollow('topic-missing', 'Tópico sumido', 1, '2026-11-24T10:00:00Z');
const INBOX_TOPICS = [topicDoc('topic-1', 'Tópico seguido'), topicDoc('topic-deleted', 'Tópico apagado', true)];
const EXPECTED_ORDER = ['chat:group-1', 'forum:topic-1', 'chat:chat-alice-bob'];

const unreadFeed = { follows: [], listeners: new Set() };
function emitUnreadFollows(follows) {
  unreadFeed.follows = follows;
  for (const listener of unreadFeed.listeners) listener(follows);
}

function useFakeInboxBackend({
  chats = [CHAT_DIRECT, CHAT_GROUP, CHAT_READ],
  follows = [FOLLOW_DELETED, FOLLOW_UNREAD, FOLLOW_MISSING],
  topics = INBOX_TOPICS,
} = {}) {
  // Reset at the start of each test: the top-level afterEach unmounts after describe-level resets.
  resetInbox();
  userChatsFeed.items = chats;
  unreadFeed.follows = follows;
  const topicMap = new Map(topics.map((topic) => [topic.id, topic]));
  inboxForumMocks.subscribeToUnreadFollowedTopics.mockImplementation((_userId, cb) => {
    unreadFeed.listeners.add(cb);
    cb(unreadFeed.follows);
    return () => unreadFeed.listeners.delete(cb);
  });
  followedListMocks.getForumTopic.mockImplementation(async (topicId) => topicMap.get(topicId) ?? null);
  // No nested act: the caller's act and settle() flush these.
  markChatAsReadMock.mockImplementation(async (chatId) => {
    await Promise.resolve();
    emitUserChats(userChatsFeed.items.map((chat) => (chat.id === chatId ? { ...chat, unreadCount: 0 } : chat)));
  });
  forumFollowMocks.markTopicSeen.mockImplementation(async (topicId) => {
    await Promise.resolve();
    emitUnreadFollows(unreadFeed.follows.filter((follow) => follow.topicId !== topicId));
  });
}
function resetInbox() {
  lastInbox = undefined;
  userChatsFeed.items = [];
  userChatsFeed.isLoading = false;
  userChatsFeed.listeners.clear();
  unreadFeed.follows = [];
  unreadFeed.listeners.clear();
  useUserChatsMock.mockClear();
  markChatAsReadMock.mockClear();
  markChatAsReadMock.mockImplementation(callThroughChat('markChatAsRead'));
  inboxForumMocks.subscribeToUnreadFollowedTopics.mockClear();
  inboxForumMocks.subscribeToUnreadFollowedTopics.mockImplementation(emptyUnreadFollows);
  aliceProfile = undefined;
  firestore.getDoc.mockImplementation(originalGetDoc);
  firestore.onSnapshot.mockImplementation(originalOnSnapshot);
  resetFollowedMocks();
}

let lastInbox;
function InboxHost() {
  lastInbox = inboxModule.useInbox();
  return null;
}
async function mountInbox() {
  if (!inboxModule.useInbox) throw inboxLoadError ?? new Error('use-inbox does not export useInbox');
  await render(createElement(InboxHost));
  await settle(50);
}
async function mountInboxScreen() {
  const Screen = inboxScreenModule.NotificationsScreen ?? inboxScreenModule.default;
  if (!Screen) throw inboxScreenLoadError ?? new Error('notifications-screen does not export NotificationsScreen');
  await render(createElement(Screen));
  await settle(50);
}
const itemKey = (item) => (item.kind === 'chat' ? `chat:${item.chat?.id}` : `forum:${item.follow?.topicId}`);
const inboxKeys = () => (lastInbox?.items ?? []).map(itemKey);
const findItem = (key) => (lastInbox?.items ?? []).find((item) => itemKey(item) === key);
async function inboxAction(fn) {
  await act(async () => {
    await fn();
  });
  await settle(50);
}

// Smallest container around `text` that holds no other item title: one inbox row.
const INBOX_TITLES = ['Bob Silva', 'Grupo da turma', 'Tópico seguido', 'Carol Souza', 'Tópico apagado', 'Tópico sumido'];
function rowOf(text) {
  // Match on the element's own text nodes: a title element may also hold a nested count element.
  const ownText = (el) => [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join('');
  const leaf = [...container.querySelectorAll('*')].find((el) => ownText(el).includes(text));
  if (!leaf) throw new Error(`no element with the text "${text}" on the notifications screen`);
  const others = INBOX_TITLES.filter((title) => !text.includes(title) && !title.includes(text));
  let row = leaf;
  for (let node = leaf.parentElement; node && node !== container; node = node.parentElement) {
    if (others.some((title) => node.textContent.includes(title))) break;
    row = node;
  }
  return row;
}
const hasNumber = (element, n) =>
  [...element.querySelectorAll('*'), element].some(
    (el) => el.children.length === 0 && new RegExp(`(^|\\D)${n}(\\D|$)`).test(el.textContent),
  );
function inboxMenuEntry() {
  return [...container.querySelectorAll('button')].find((button) =>
    `${button.textContent} ${button.getAttribute('aria-label') ?? ''}`.includes(INBOX_MENU_LABEL),
  );
}

describe('T22 useInbox (AC16, A7, E6, AC12, plan "Signatures")', () => {
  afterEach(resetInbox);

  test('AC16: two unread chats and one followed topic with new replies give exactly three items, newest activity first', async () => {
    useFakeInboxBackend();
    await mountInbox();
    expect(inboxKeys()).toEqual(EXPECTED_ORDER);
    expect(lastInbox.unreadCount).toBe(3);
    expect(lastInbox.unreadCount).toBe(lastInbox.items.length);
    expect(lastInbox.isLoading).toBe(false);
  });

  test('AC16: items carry their chat / follow and lastActivityAt = lastMessageAt / lastReplyAt', async () => {
    useFakeInboxBackend();
    await mountInbox();
    const direct = findItem('chat:chat-alice-bob');
    const group = findItem('chat:group-1');
    const topic = findItem('forum:topic-1');
    expect(direct.chat.unreadCount).toBe(4);
    expect(group.chat.unreadCount).toBe(7);
    expect(topic.follow.unreadReplies).toBe(3);
    expect(topic.follow.topicTitle).toBe('Tópico seguido');
    expect(new Date(direct.lastActivityAt).getTime()).toBe(CHAT_DIRECT.lastMessageAt.getTime());
    expect(new Date(group.lastActivityAt).getTime()).toBe(CHAT_GROUP.lastMessageAt.getTime());
    expect(new Date(topic.lastActivityAt).getTime()).toBe(FOLLOW_UNREAD.lastReplyAt.getTime());
    const ids = lastInbox.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
  });

  test('reads forum items with subscribeToUnreadFollowedTopics(uid of the logged user, cb)', async () => {
    useFakeInboxBackend();
    await mountInbox();
    expect(inboxForumMocks.subscribeToUnreadFollowedTopics).toHaveBeenCalled();
    expect(inboxForumMocks.subscribeToUnreadFollowedTopics.mock.calls[0][0]).toBe('alice');
    expect(useUserChatsMock).toHaveBeenCalled();
  });

  test('AC16, A6: opening a chat item marks it read with markChatAsRead(chatId, uid) and the count drops to 2', async () => {
    useFakeInboxBackend();
    await mountInbox();
    await inboxAction(() => lastInbox.markAsRead(findItem('chat:chat-alice-bob')));
    expect(markChatAsReadMock).toHaveBeenCalledTimes(1);
    expect(markChatAsReadMock.mock.calls[0]).toEqual(['chat-alice-bob', 'alice']);
    expect(forumFollowMocks.markTopicSeen).not.toHaveBeenCalled();
    expect(inboxKeys()).toEqual(['chat:group-1', 'forum:topic-1']);
    expect(lastInbox.unreadCount).toBe(2);
  });

  test('AC16, A6: opening a forum item marks it seen with markTopicSeen(topicId, uid) and the count drops to 2', async () => {
    useFakeInboxBackend();
    await mountInbox();
    await inboxAction(() => lastInbox.markAsRead(findItem('forum:topic-1')));
    expect(forumFollowMocks.markTopicSeen).toHaveBeenCalledTimes(1);
    expect(forumFollowMocks.markTopicSeen.mock.calls[0]).toEqual(['topic-1', 'alice']);
    expect(markChatAsReadMock).not.toHaveBeenCalled();
    expect(inboxKeys()).toEqual(['chat:group-1', 'chat:chat-alice-bob']);
    expect(lastInbox.unreadCount).toBe(2);
  });

  test('A7: markAllAsRead marks every listed chat read and every listed topic seen, and clears the inbox', async () => {
    useFakeInboxBackend();
    await mountInbox();
    await inboxAction(() => lastInbox.markAllAsRead());
    const chatCalls = markChatAsReadMock.mock.calls.map((call) => call.slice(0, 2));
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls).toEqual(expect.arrayContaining([['chat-alice-bob', 'alice'], ['group-1', 'alice']]));
    expect(forumFollowMocks.markTopicSeen.mock.calls.map((call) => call.slice(0, 2))).toEqual([['topic-1', 'alice']]);
    expect(lastInbox.items).toEqual([]);
    expect(lastInbox.unreadCount).toBe(0);
  });

  test('E6: followed topics that are deleted or missing are not listed', async () => {
    useFakeInboxBackend();
    await mountInbox();
    const forumIds = lastInbox.items.filter((item) => item.kind === 'forum').map((item) => item.follow.topicId);
    expect(forumIds).toEqual(['topic-1']);
    expect(lastInbox.unreadCount).toBe(3);
  });

  test('AC12: a followed topic with new replies is listed even with notification_settings.forum == false', async () => {
    useFakeInboxBackend();
    serveProfile({ notification_settings: { chat: true, forum: false } });
    await mountInbox();
    expect(inboxKeys()).toEqual(EXPECTED_ORDER);
    expect(lastInbox.unreadCount).toBe(3);
  });

  test('AC16: the list follows live unread state (a newly unread chat is added in order)', async () => {
    useFakeInboxBackend();
    await mountInbox();
    await act(async () => {
      emitUserChats(userChatsFeed.items.map((chat) => (chat.id === 'chat-alice-carol' ? { ...chat, unreadCount: 1 } : chat)));
    });
    await settle(50);
    expect(inboxKeys()).toEqual(['chat:chat-alice-carol', ...EXPECTED_ORDER]);
    expect(lastInbox.unreadCount).toBe(4);
  });
});

describe('T22 NotificationsScreen (AC16, plan "Pinned observables")', () => {
  afterEach(resetInbox);

  test('AC16: lists the two chats and the topic, newest activity first, with the pinned copy', async () => {
    useFakeInboxBackend();
    await mountInboxScreen();
    const text = container.textContent;
    expect(text).toContain(NEW_MESSAGE_LABEL);
    for (const value of ['Bob Silva', 'Oi, tudo bem?', 'Grupo da turma', 'Reunião amanhã']) expect(text).toContain(value);
    expect(text).toContain(forumRowTitle('Tópico seguido'));
    expect(text).toContain(forumRowCount(3));
    const group = text.indexOf('Grupo da turma');
    const topic = text.indexOf(forumRowTitle('Tópico seguido'));
    const direct = text.indexOf('Bob Silva');
    expect(group).toBeLessThan(topic);
    expect(topic).toBeLessThan(direct);
  });

  test('AC16, E6: read chats and deleted or missing topics are not shown', async () => {
    useFakeInboxBackend();
    await mountInboxScreen();
    const text = container.textContent;
    for (const value of ['Carol Souza', 'Até logo', 'Tópico apagado', 'Tópico sumido']) expect(text).not.toContain(value);
  });

  test('AC16: each chat row shows "Nova mensagem" and its unread count', async () => {
    useFakeInboxBackend();
    await mountInboxScreen();
    const directRow = rowOf('Bob Silva');
    const groupRow = rowOf('Grupo da turma');
    expect(directRow.textContent).toContain(NEW_MESSAGE_LABEL);
    expect(groupRow.textContent).toContain(NEW_MESSAGE_LABEL);
    expect(hasNumber(directRow, 4)).toBe(true);
    expect(hasNumber(groupRow, 7)).toBe(true);
  });

  test('AC16: opening the topic row marks it seen or opens /forum/topic-1', async () => {
    useFakeInboxBackend();
    for (const fn of Object.values(routerMock)) fn.mockClear();
    await mountInboxScreen();
    const button = rowOf(forumRowTitle('Tópico seguido')).closest('button') ?? rowOf(forumRowTitle('Tópico seguido')).querySelector('button');
    expect(button).not.toBeNull();
    await click(button);
    await settle(50);
    const seen = forumFollowMocks.markTopicSeen.mock.calls.some(([topicId, uid]) => topicId === 'topic-1' && uid === 'alice');
    const opened = navigations().some((nav) => nav.path === '/forum/topic-1');
    expect(seen || opened).toBe(true);
  });

  test('AC16: an item that becomes read leaves the list', async () => {
    useFakeInboxBackend();
    await mountInboxScreen();
    await act(async () => {
      emitUserChats(userChatsFeed.items.map((chat) => (chat.id === 'chat-alice-bob' ? { ...chat, unreadCount: 0 } : chat)));
    });
    await settle(50);
    const text = container.textContent;
    expect(text).not.toContain('Bob Silva');
    expect(text).toContain('Grupo da turma');
    expect(text).toContain(forumRowTitle('Tópico seguido'));
  });
});

describe('T22 profile badge from useInbox().unreadCount (AC16)', () => {
  afterEach(resetInbox);

  test('AC16: the "Notificações" entry shows 3 for two unread chats and one topic with new replies', async () => {
    useFakeInboxBackend();
    await mountProfile();
    // The count must come from the real inbox sources, not from fixed data that happens to give 3.
    expect(useUserChatsMock).toHaveBeenCalled();
    expect(inboxForumMocks.subscribeToUnreadFollowedTopics.mock.calls.some(([uid]) => uid === 'alice')).toBe(true);
    const entry = inboxMenuEntry();
    expect(entry).toBeDefined();
    expect(hasNumber(entry, 3)).toBe(true);
  });

  test('AC16: marking one item read lowers the badge to 2', async () => {
    useFakeInboxBackend();
    await mountProfile();
    await act(async () => {
      await markChatAsReadMock('chat-alice-bob', 'alice');
    });
    await settle(50);
    const entry = inboxMenuEntry();
    expect(hasNumber(entry, 2)).toBe(true);
    expect(hasNumber(entry, 3)).toBe(false);
  });

  test('the badge follows the real inbox: one unread chat and no topics shows 1', async () => {
    useFakeInboxBackend({ chats: [CHAT_GROUP, CHAT_READ], follows: [] });
    await mountProfile();
    const entry = inboxMenuEntry();
    expect(hasNumber(entry, 1)).toBe(true);
  });
});

describe('T22 wiring (done-when)', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');
  const sourceFiles = (dir) =>
    readdirSync(join(ROOT, dir)).flatMap((name) => {
      const path = join(dir, name);
      return statSync(join(ROOT, path)).isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
    });

  afterEach(resetInbox);

  test('the notifications barrel exports useInbox and NotificationsScreen', async () => {
    const barrel = await import('../src/domains/notifications/index.ts');
    expect(typeof barrel.useInbox).toBe('function');
    expect(typeof barrel.NotificationsScreen).toBe('function');
  });

  test('the mock inbox files are deleted from the profile domain', () => {
    for (const path of [
      'src/domains/profile/hooks/use-notifications.ts',
      'src/domains/profile/mocks/notifications.mock.ts',
      'src/domains/profile/screens/notifications-screen.tsx',
    ]) {
      expect(existsSync(join(ROOT, path))).toBe(false);
    }
  });

  test('no source file references the deleted mock inbox', () => {
    const offenders = sourceFiles('src').filter((path) =>
      /use-notifications['"]|notifications\.mock|useNotifications\b|profile\/screens\/notifications-screen/.test(read(path)),
    );
    expect(offenders).toEqual([]);
  });

  test('src/app/(logged)/notifications.tsx only mounts NotificationsScreen from @/domains/notifications', () => {
    const source = read('src/app/(logged)/notifications.tsx');
    expect(/import\s*\{[^}]*NotificationsScreen[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/.test(source)).toBe(true);
    expect(source).toContain('<NotificationsScreen');
    // Thin route (AGENTS.md).
    expect(/firebase|useState|useEffect|useInbox|@\/domains\/profile/.test(source)).toBe(false);
  });

  test('profile-screen.tsx reads the badge from useInbox imported from @/domains/notifications', () => {
    const source = read('src/domains/profile/screens/profile-screen.tsx');
    expect(/import\s*\{[^}]*useInbox[^}]*\}\s*from\s+['"]@\/domains\/notifications['"]/.test(source)).toBe(true);
    expect(source).toMatch(/useInbox\(\)/);
    expect(source).toMatch(/unreadCount/);
  });
});
