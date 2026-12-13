import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { config } from "@/lib/config";

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const empty = { name: "", email: "", phone: "", preferences: "" };
const profile = z.strictObject({
  name: z
    .string()
    .trim()
    .max(120)
    .regex(/^[\p{L}\p{M} .’'‐‑-]+$/u)
    .regex(/\p{L}/u),
  email: z.string().trim().max(254).pipe(z.email()),
  phone: z
    .string()
    .trim()
    .max(32)
    .regex(/^\+?[\d ().-]*$/)
    .refine((v) => !v || /^\d{7,15}$/.test(v.replace(/\D/g, "")))
    .default(""),
  preferences: z
    .string()
    .trim()
    .max(500)
    .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v.replace(/[\r\n]/g, "")))
    .default(""),
});
const clear = z.strictObject({ clear: z.literal(true) });
const file = () => path.join(config.dataDir, "preferences.json");
const error = (status: number) => new Response(null, { status, headers });

function signedIn(request: Request) {
  const token = process.env.APP_TOKEN;
  // The app proxy is optional for demos. Preferences always require its cookie.
  const { cookies } = new NextRequest(request.url, { headers: request.headers });
  return !!token?.trim() && cookies.get("app_token")?.value === token;
}

export function GET(request: Request) {
  if (!signedIn(request)) return error(401);
  try {
    const data = JSON.parse(fs.readFileSync(file(), "utf8"));
    return Response.json(profile.parse(data), { headers });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return Response.json(empty, { headers });
    return error(500);
  }
}

export async function POST(request: Request) {
  if (!signedIn(request)) return error(401);
  // Next may see a loopback URL behind the app's public HTTPS proxy.
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const app = URL.parse(config.appUrl);
  if (
    !origin ||
    (site && site !== "same-origin") ||
    !app ||
    !/^https?:$/.test(app.protocol) ||
    origin !== app.origin
  )
    return error(403);
  const mime = request.headers.get("content-type")?.split(";")[0].trim();
  if (mime?.toLowerCase() !== "application/json") return error(415);
  if (Number(request.headers.get("content-length")) > 8192) return error(413);

  const body: unknown = await request.json().catch(() => null);
  try {
    if (clear.safeParse(body).success) {
      fs.rmSync(file(), { force: true });
      return Response.json(empty, { headers });
    }
    const result = profile.safeParse(body);
    if (!result.success)
      return Response.json(
        { field: result.error.issues[0]?.path[0] },
        { status: 400, headers },
      );
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const temp = file() + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(result.data), {
        mode: 0o600,
        flag: "wx",
      });
      fs.renameSync(temp, file());
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return Response.json(result.data, { headers });
  } catch {
    return error(500);
  }
}
