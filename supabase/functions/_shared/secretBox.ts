const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function secretMaterial(): string {
  return (Deno.env.get("MESSAGING_SECRETS_KEY") || Deno.env.get("PHONE_OTP_PEPPER") || "").trim();
}

async function aesKey(): Promise<CryptoKey> {
  const material = secretMaterial();
  if (!material) {
    throw new Error("Set MESSAGING_SECRETS_KEY (or PHONE_OTP_PEPPER) in Edge Function secrets.");
  }
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(material));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function canEncryptSecrets(): boolean {
  return Boolean(secretMaterial());
}

export function hintForSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

export async function encryptSecret(plain: string): Promise<string> {
  const key = await aesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plain));
  return `${bytesToB64(iv)}.${bytesToB64(new Uint8Array(cipher))}`;
}

export async function decryptSecret(packed: string | null | undefined): Promise<string | null> {
  if (!packed || !packed.includes(".")) return null;
  const [ivB64, dataB64] = packed.split(".");
  if (!ivB64 || !dataB64) return null;
  const key = await aesKey();
  const iv = b64ToBytes(ivB64);
  const data = b64ToBytes(dataB64);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(plain);
}
