import { NextRequest } from "next/server";
import { readArtifact } from "@/lib/artifacts/storage";

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const token = process.env.APP_TOKEN;
  const { cookies, nextUrl } = new NextRequest(request);
  if (!token?.trim() || cookies.get("app_token")?.value !== token)
    return new Response(null, { status: 401, headers });

  const file = nextUrl.searchParams.size === 0 ? readArtifact((await params).id) : undefined;
  if (!file) return new Response(null, { status: 404, headers });
  const name = file.kind === "brief" ? "brief.pdf" : "one-page.pdf";
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      ...headers,
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="' + name + '"',
    },
  });
}
