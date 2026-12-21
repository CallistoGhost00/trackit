// ┌──────────────────────────────────────────────────────────────┐
// │  PASTE YOUR TWO SUPABASE VALUES HERE (see the setup guide).  │
// └──────────────────────────────────────────────────────────────┘
export const CONFIG = {
  // Supabase → your project → Connect (or Project Settings → Data API) → Project URL
  supabaseUrl: "https://csbitbxmzarjxxtrmced.supabase.co",

  // Supabase → Project Settings → API Keys → Publishable key (starts with sb_publishable_)
  // This key is meant to be inside apps. Your data is protected by the sign-in.
  supabaseKey: "sb_publishable_q91Jv1m9lLCFXvpXKt_xQQ_Lx-S1eKY_",

  // Leave these as they are.
  imageBucket: "receipts",
  readerFunction: "read-receipt",
  mailFunction: "outlook",
};
