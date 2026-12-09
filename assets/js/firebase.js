import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import { getDatabase, connectDatabaseEmulator } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";

/*
 * Isi konfigurasi dari Firebase Console > Project settings > Your apps.
 * Jangan memasukkan service account/private key ke file HTML.
 */
const productionConfig = {
  apiKey: "AIzaSyA2b5b4bFrRJvQGxLvvZJ3xOy2QXtydWck",
  authDomain: "keuangan-rt-ppp.firebaseapp.com",
  databaseURL: "https://keuangan-rt-ppp-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "keuangan-rt-ppp",
  storageBucket: "keuangan-rt-ppp.firebasestorage.app",
  messagingSenderId: "54221199892",
  appId: "1:54221199892:web:cc5b4496bc6df0dd246501"
};

// Emulator hanya aktif jika diminta secara eksplisit melalui ?emulator=1.
// Dalam mode ini project ID dan database URL diganti ke project demo agar
// aplikasi tidak pernah mengirim operasi uji ke Firebase produksi.
export const emulatorMode = typeof window !== "undefined"
  && new URLSearchParams(window.location.search).get("emulator") === "1";

export const firebaseConfig = emulatorMode ? {
  ...productionConfig,
  authDomain: "demo-keuangan-rt-ppp.firebaseapp.com",
  databaseURL: "https://demo-keuangan-rt-ppp-default-rtdb.firebaseio.com",
  projectId: "demo-keuangan-rt-ppp"
} : productionConfig;

export const firebaseConfigured = !Object.values(firebaseConfig).some(v => String(v).startsWith("ISI_"));
export let app = null, auth = null, db = null;

if (firebaseConfigured) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getDatabase(app);

  if (emulatorMode) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectDatabaseEmulator(db, "127.0.0.1", 9000);
  }
}
