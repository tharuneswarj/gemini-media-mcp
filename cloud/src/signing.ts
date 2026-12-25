/** HMAC signatures for file links and the library's sign-in cookie. */
const encoder = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 32) throw new Error("SIGNING_KEY is missing or shorter than 32 characters.");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** `purpose` keeps a signature made for one use from being accepted for another. */
export async function sign(secret: string, purpose: string, value: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(`${purpose}\n${value}`));
  return Buffer.from(mac).toString("base64url");
}

export async function verify(secret: string, purpose: string, value: string, signature: string): Promise<boolean> {
  return crypto.subtle.verify("HMAC", await hmacKey(secret), Buffer.from(signature, "base64url"), encoder.encode(`${purpose}\n${value}`));
}
