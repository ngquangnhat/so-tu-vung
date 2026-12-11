// Firebase web config comes from Vercel env vars (these values are public by design; access is enforced by Firestore rules).
export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';

function readTrimmedEnv(rawValue: unknown): string | undefined {
  if (typeof rawValue !== 'string') return undefined;
  const trimmedValue = rawValue.trim();
  return trimmedValue.length > 0 ? trimmedValue : undefined;
}

export const firebaseConfig = {
  apiKey: readTrimmedEnv(import.meta.env.VITE_FIREBASE_API_KEY),
  authDomain: readTrimmedEnv(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN),
  projectId: readTrimmedEnv(import.meta.env.VITE_FIREBASE_PROJECT_ID),
  appId: readTrimmedEnv(import.meta.env.VITE_FIREBASE_APP_ID),
};

// Standard database with the usual ID "(default)". Set VITE_FIREBASE_DATABASE_ID only if you use a named database.
export const firestoreDatabaseId =
  readTrimmedEnv(import.meta.env.VITE_FIREBASE_DATABASE_ID) ?? DEFAULT_FIRESTORE_DATABASE_ID;

export const isSyncConfigured = Boolean(
  firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId,
);
