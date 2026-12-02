import { initializeApp } from 'firebase/app'
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, signOut, onAuthStateChanged, setPersistence, browserLocalPersistence } from 'firebase/auth'
import { getFirestore } from 'firebase/firestore'

export { onAuthStateChanged, getRedirectResult }

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

// Initialize Firebase immediately at the module level
const app = initializeApp(firebaseConfig)
export const auth = getAuth(app)

// Set local persistence immediately to keep user logged in across updates
setPersistence(auth, browserLocalPersistence).catch(err => {
  console.warn('Firebase persistence setup notice:', err);
});

// Disable bulky IndexedDB persistent cache completely! It causes split-brain on PC vs Mobile.
// We instead let App.jsx handle offline storage natively via standard localStorage.
export const db = getFirestore(app)

export function initializeFirebase() {
  // Already initialized above, but we keep this for App.jsx compatibility
  console.log('Firebase services initialized.')
}

export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider()
  provider.setCustomParameters({ prompt: 'select_account' })

  // Trigger popup directly inside user gesture
  const result = await signInWithPopup(auth, provider)
  return result.user
}

export async function signOutGoogle() {
  try {
    await signOut(auth)
  } catch (e) {
    console.error('Sign-out error:', e)
  }
}
