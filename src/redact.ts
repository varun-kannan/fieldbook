/** Secret redaction.
 *
 *  Runs before anything touches disk. The value dies, the fact of the
 *  change survives, so an entry still reads as a record of what happened.
 *
 *  Entropy scoring only ever raises a warning. Shannon entropy over any
 *  20-character string flags every git SHA, every base64 asset and every
 *  URL in ordinary prose. A redactor that mangles prose gets switched
 *  off, and then nothing is redacted at all. */

export type Pattern = { name: string; re: RegExp };

export const PATTERNS: Pattern[] = [
  { name: "aws-key", re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { name: "aws-secret", re: /\baws_secret_access_key\s*[=:]\s*['"]?([A-Za-z0-9/+=]{40})['"]?/gi },
  { name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{22,}\b/g },
  { name: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { name: "azure-token", re: /\b(?:azd|ado|azure)[_-]pat[_-][A-Za-z0-9_-]{20,}\b/gi },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "openai-key", re: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "google-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: "private-key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----(?:[^-]|-(?!----(?:BEGIN|END) ))*-----END [^-]*-----/g },
  { name: "connection-string", re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|rediss):\/\/[^\s:@/]+:[^\s:@/]+@[^\s"'`]+/gi },
  { name: "basic-auth-url", re: /\bhttps?:\/\/[^\s:@/]+:[^\s:@/]+@[^\s"'`]+/gi },
  { name: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "npmrc-token", re: /(:_authToken\s*=\s*)[^\s#]{8,}/gi },
  { name: "docker-auth", re: /(\"auth\"\s*:\s*\")[A-Za-z0-9+/=]{12,}(\")/gi },
  { name: "generic-secret", re: /\b(api[_-]?key|client[_-]?secret|access[_-]?token|password)\b\s*[=:]\s*["']?([A-Za-z0-9_+\/-]{20,}={0,2})["']?/gi },
  { name: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}\b/gi },
  { name: "authorization", re: /\b(Authorization)\s*[=:]\s*['"]?([^\s'"#,}]{12,})['"]?/gi },
  { name: "pem-certificate-key", re: /-----BEGIN ENCRYPTED PRIVATE KEY-----(?:[^-]|-(?!----(?:BEGIN|END) ))*-----END ENCRYPTED PRIVATE KEY-----/g },
  { name: "env-assignment", re: /\b([A-Z0-9_]+)\s*[=:]\s*['"]?([^\s'"#,}]{8,})['"]?/g },
];

export type RedactResult = { text: string; hits: string[]; suspicious: string[] };

const SECRET_NAME = /SECRET|PASSWORD|PASSWD|TOKEN|APIKEY|API_KEY|PRIVATE_KEY|ACCESS_KEY/;

// A keyed pattern matches whatever follows `Password:` or `TOKEN=`, and
// hand-written notes say things like "Password: hashed-with-argon2id".
// A value counts as prose when it is one plain word, or a run of words
// joined by - or _ where each word is letters with at most a short digit
// run inside (argon2id, 15). A UUID or hex segment is not a word.
const WORD = /^(?:[A-Za-z]+[0-9]{0,3}[A-Za-z]*|[0-9]{1,4})$/;
function proseValue(value: string, singleWordIsProse: boolean): boolean {
  if (singleWordIsProse && /^[A-Za-z]+$/.test(value)) return true;
  const words = value.split(/[-_]/);
  return words.length >= 3 && words.every((word) => WORD.test(word));
}

export function redact(input: string, opts: { entropyWarning?: boolean } = {}): RedactResult {
  let text = input;
  const hits: string[] = [];

  for (const { name, re } of PATTERNS) {
    text = text.replace(re, (match, ...groups) => {
      if (name === "env-assignment" && !SECRET_NAME.test(String(groups[0]))) return match;
      if (["env-assignment", "authorization", "generic-secret"].includes(name) && proseValue(String(groups[1] ?? ""), name !== "authorization")) return match;
      if (["basic-auth-url", "connection-string"].includes(name)) {
        const password = /:\/\/[^\s:@/]+:([^\s:@/]+)@/.exec(match)?.[1] ?? "";
        if (!/[0-9]/.test(password)) return match;
      }
      hits.push(name);
      // For keyed assignments keep the key so the entry still reads.
      if (name === "env-assignment" || name === "authorization" || name === "generic-secret") {
        const key = groups[0] as string;
        const label = name === "env-assignment" ? "env" : name;
        return `${key}=[REDACTED:${label}]`;
      }
      if (name === "npmrc-token") return `${groups[0]}[REDACTED:npmrc-token]`;
      if (name === "docker-auth") return `${groups[0]}[REDACTED:docker-auth]${groups[1]}`;
      if (name === "aws-secret") return `aws_secret_access_key=[REDACTED:aws-secret]`;
      return `[REDACTED:${name}]`;
    });
  }

  const suspicious = opts.entropyWarning === false ? [] : sniff(text);
  return { text, hits: [...new Set(hits)], suspicious };
}

/** Shannon entropy per character. Returned as a warning only. */
export function entropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const BORING = /^(?:[0-9a-f]{7,40}|sha256:[0-9a-f]+)$/i;

/** Candidate high-entropy strings worth a human glance. Deliberately
 *  conservative: anything that looks like a hash, a path, a URL or a
 *  word run is dropped before it is ever reported. */
export function sniff(text: string): string[] {
  const out = new Set<string>();
  for (const tok of text.match(/[A-Za-z0-9_\-+/=]{24,}/g) ?? []) {
    if (BORING.test(tok)) continue;
    if (/^[A-Za-z_-]+$/.test(tok)) continue;
    if (!/[0-9]/.test(tok) || !/[A-Za-z]/.test(tok)) continue;
    if (entropy(tok) > 4.2) out.add(tok.length > 48 ? `${tok.slice(0, 45)}...` : tok);
    if (out.size >= 8) break;
  }
  return [...out];
}
