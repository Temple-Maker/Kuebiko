import { NextRequest } from "next/server";
import { calendarFile } from "@/lib/personal/calendar";

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function GET(request: Request) {
  // The app proxy is optional for local demos. Calendar downloads always
  // require its authenticated session, including on direct route calls.
  const token = process.env.APP_TOKEN;
  const { cookies, nextUrl } = new NextRequest(request);
  if (!token?.trim() || cookies.get("app_token")?.value !== token)
    return new Response(null, { status: 401, headers });

  const params = nextUrl.searchParams;
  const id = params.get("event");
  const file =
    params.size === 1 && id && /^[A-Za-z0-9_-]{43}$/.test(id)
      ? calendarFile(id)
      : undefined;
  if (!file) return new Response(null, { status: 404, headers });

  return new Response(file, {
    headers: {
      ...headers,
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'attachment; filename="appointment.ics"',
    },
  });
}
