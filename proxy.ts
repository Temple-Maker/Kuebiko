// Optional shared-secret gate. Set APP_TOKEN before you expose the app (tunnel, deploy):
// open /?token=<APP_TOKEN> once and a cookie keeps you in. Webhooks stay open; they verify signatures.
import { NextResponse, type NextRequest } from "next/server";

export function proxy(req: NextRequest) {
  const token = process.env.APP_TOKEN;
  const path = req.nextUrl.pathname;
  if (
    path.startsWith("/watch/") ||
    path === "/portal" ||
    path === "/clinic" ||
    path.startsWith("/replay/") ||
    !token ||
    path.startsWith("/api/photon/") ||
    path.startsWith("/api/primitive/")
  )
    return NextResponse.next();
  if (req.nextUrl.searchParams.get("token") === token) {
    const res = new NextResponse(null, {
      status: 303,
      headers: {
        location: new URL("/", process.env.APP_URL || req.url).href,
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
    res.cookies.set("app_token", token, {
      httpOnly: true,
      sameSite: "lax",
      secure:
        process.env.APP_URL?.startsWith("https://") ||
        req.headers.get("x-forwarded-proto") === "https" ||
        req.nextUrl.protocol === "https:",
    });
    return res;
  }
  if (req.cookies.get("app_token")?.value === token) return NextResponse.next();
  return new NextResponse("Unauthorized. Open /?token=<APP_TOKEN> once.", {
    status: 401,
  });
}

export const config = { matcher: ["/((?!_next/|favicon.ico).*)"] };
