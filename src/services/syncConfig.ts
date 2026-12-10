// Firebase web config comes from Vercel env vars (these values are public by design; access is enforced by Firestore rules).
export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
};

// Standard database with the usual ID "(default)". Set VITE_FIREBASE_DATABASE_ID only if you use a named database.
export const firestoreDatabaseId = (import.meta.env.VITE_FIREBASE_DATABASE_ID as string | undefined) || '(default)';

export const isSyncConfigured = Boolean(firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId);
