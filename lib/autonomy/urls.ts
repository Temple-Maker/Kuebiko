import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const reservedName =
  /(?:^|\.)(?:local|localdomain6?|localnet|lan|intranet|internal|home|corp|private|bogon|test|invalid|example|onion|arpa|alt|i2p|localtest\.me|lvh\.me|local\.gd|nip\.io|sslip\.io|xip\.io|traefik\.me)$/;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const sensitiveKey =
  /(?:authorization|bearer|token|apikey|accesskey|secret|password|passwd|passcode|passphrase|credential|signature|session|cookie|privatekey|csrf|xsrf|oauth|samlresponse|nonce|accesscode|verificationcode|authcode|authkey|magiclink)|^(?:auth|jwt|otp|ticket|key|sig|code|pwd|pass|sid|pin|state)$/;

function sensitiveDestination(url: URL) {
  // Inspect the decoded fields without replacing the canonical URL. Also
  // catch encoded names inside nested query strings and path parameters.
  let fields = url.pathname + url.search;
  for (let i = 0; i < 3 && fields.includes("%"); i++) {
    fields = decodeURIComponent(fields);
    if (!/%[a-f\d]{2}/i.test(fields)) break;
  }
  fields = fields.normalize("NFKC");
  if (
    /%[a-f\d]{2}|[#\\\p{Cc}\p{Cf}]|(?:^|[?&=;])[+ ]*(?:https?:|data:|file:|javascript:|\/\/)/iu.test(
      fields,
    ) ||
    /\b(?:bearer|basic)[+ ]+\S|(?:^|[=/+&?])(?:eyJ[\w-]+\.[\w-]+\.|sk[-_]|pho_sk_|prim_|whsec_|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16})/i.test(
      fields,
    )
  )
    return true;
  return fields.split(/[/?&;]/).some((part) => {
    const key = part
      .split("=", 1)[0]
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return sensitiveKey.test(key);
  });
}

/** Syntactic check only. Resolve again immediately before launching a browser. */
export function safeWebUrl(raw: string): string | undefined {
  if (
    typeof raw !== "string" ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?]|$)/i.test(raw) ||
    /[\s\\#<>"\p{Cc}\p{Cf}]/u.test(raw)
  )
    return;
  try {
    const url = new URL(raw);
    const host = url.hostname;
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      host.length > 253 ||
      isIP(host) ||
      !/\.[a-z]{2,63}$/.test(host) ||
      !host.split(".").every((name) => label.test(name)) ||
      host.replace(/[.-]/g, "").includes("localhost") ||
      reservedName.test(host) ||
      sensitiveDestination(url)
    )
      return;
    return url.href;
  } catch {
    return;
  }
}

// Exclude non-unicast and special-use networks. For IPv6 allow only global
// unicast, excluding protocol assignments, documentation and transition ranges.
const special = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3ffe::/16",
  "3fff::/20",
]) {
  const [ip, bits] = cidr.split("/");
  special.addSubnet(ip, Number(bits), ip.includes(":") ? "ipv6" : "ipv4");
}
const unicast6 = new BlockList();
unicast6.addSubnet("2000::", 3, "ipv6");

function publicAddress({
  address,
  family,
}: {
  address: string;
  family: number;
}) {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) return !special.check(address, "ipv4");
  return (
    family === 6 &&
    unicast6.check(address, "ipv6") &&
    !special.check(address, "ipv6")
  );
}

/** Preflight only. Redirects and DNS changes still need browser-side controls. */
export async function resolvePublicUrl(
  raw: string,
): Promise<string | undefined> {
  const url = safeWebUrl(raw);
  if (!url) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answers = await Promise.race([
      lookup(new URL(url).hostname, { all: true, verbatim: true }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2500);
      }),
    ]);
    if (answers?.length && answers.every(publicAddress)) return url;
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
