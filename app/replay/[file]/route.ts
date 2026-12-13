// Serve the same public evidence as Pages while a tunnel is running.
// These three files never consult private records or run a chore.
import { readFile } from "node:fs/promises";
import path from "node:path";

const types = new Map([
  ["index.html", "text/html"],
  ["replay.js", "text/javascript"],
  ["replay.css", "text/css"],
]);
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ file: string }> },
) {
  const { file } = await params;
  const type = types.get(file);
  if (!type) return new Response(null, { status: 404 });
  const contents = await readFile(
    path.join(process.cwd(), "docs", file),
    "utf8",
  );
  return new Response(contents, {
    headers: {
      "content-type": type + "; charset=utf-8",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; connect-src https://raw.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}
