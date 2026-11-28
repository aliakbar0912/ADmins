import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.js";

const secret = new TextEncoder().encode(config.JWT_SECRET);

export interface AccessClaims {
  sub: string; // user id
  device: string; // device id
  sid: string; // session id
  role: string;
}

export const ACCESS_TTL_SEC = 15 * 60;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function signAccessToken(claims: AccessClaims): Promise<string> {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setIssuer("maus-ai")
    .setExpirationTime(`${ACCESS_TTL_SEC}s`)
    .sign(secret);
}

export async function verifyAccessToken(token: string): Promise<AccessClaims | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: "maus-ai" });
    if (typeof payload.sub !== "string" || typeof payload.sid !== "string" || typeof payload.device !== "string") return null;
    return {
      sub: payload.sub,
      device: payload.device,
      sid: payload.sid,
      role: typeof payload.role === "string" ? payload.role : "owner",
    };
  } catch {
    return null;
  }
}
