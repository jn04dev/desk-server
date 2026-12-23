import { describe, expect, it } from "vitest";
import { hideCredentials, sanitizeAnsiForDisplay, sanitizeForDisplay } from "../packages/server/src/privacy.js";

// Built from parts, so secret scanners do not mistake these made-up values for real ones.
const mixed = (n: number) => "Ab3dEf6hIj".repeat(20).slice(0, n);
const upper = (n: number) => "ABCDEFGHIJKLMNOP2345".repeat(5).slice(0, n);
const pem = (kind: string, end = true) =>
  [`-----BEGIN ${kind}-----`, mixed(64), mixed(64), mixed(31) + "=", ...(end ? [`-----END ${kind}-----`] : [])].join("\n");

const HIDDEN: ReadonlyArray<readonly [string, string]> = [
  ["AWS access key", "AKIA" + upper(16)],
  ["AWS temporary access key", "ASIA" + upper(16)],
  ["JWT", `eyJ${mixed(20)}.eyJ${mixed(40)}.${mixed(43)}`],
  ["Stripe secret key", "sk_" + "live_" + mixed(24)],
  ["Stripe restricted key", "rk_" + "live_" + mixed(24)],
  ["GitLab token", "glpat-" + mixed(20)],
  ["npm token", "npm_" + mixed(36)],
  ["Google OAuth token", "ya29." + mixed(60)],
  ["Slack app token", "xapp-1-" + upper(11) + "-1234567890123-" + mixed(40)],
  ["Hugging Face token", "hf_" + mixed(34)],
  ["Linear key", "lin_api_" + mixed(40)],
  ["SendGrid key", `SG.${mixed(22)}.${mixed(43)}`],
];

describe("credential redaction", () => {
  it.each(HIDDEN)("hides a %s in the Feed and the terminal", (_name, secret) => {
    expect(sanitizeForDisplay(`before ${secret} after`)).toBe("before [secret hidden] after");
    expect(sanitizeAnsiForDisplay(`before \u001b[32m${secret}\u001b[0m after`)).toBe(
      "before \u001b[32m[secret hidden]\u001b[0m after"
    );
  });

  it("hides an AWS secret key and keeps its name", () => {
    const value = mixed(38) + "/+";
    expect(hideCredentials(`export AWS_SECRET_ACCESS_KEY=${value}`)).toBe("export AWS_SECRET_ACCESS_KEY=[secret hidden]");
    expect(hideCredentials(`aws_secret_access_key = ${value}\nregion = eu-west-1`)).toBe(
      "aws_secret_access_key = [secret hidden]\nregion = eu-west-1"
    );
    expect(hideCredentials(`{"SecretAccessKey": "${value}"}`)).toBe('{"SecretAccessKey": "[secret hidden]"}');
  });

  it("hides HTTP Basic credentials and keeps the header", () => {
    expect(hideCredentials(`Authorization: Basic ${mixed(30)}==`)).toBe("Authorization: Basic [secret hidden]");
  });

  it.each(["RSA PRIVATE KEY", "OPENSSH PRIVATE KEY", "PRIVATE KEY", "PGP PRIVATE KEY BLOCK"])("hides a whole %s", (kind) => {
    expect(hideCredentials(`cat key\n${pem(kind)}\ndone`)).toBe("cat key\n[secret hidden]\ndone");
  });

  it("hides a private key whose end is missing, and nothing after it", () => {
    expect(hideCredentials(`$ head -4 key\n${pem("OPENSSH PRIVATE KEY", false)}\nThe key looks fine.`)).toBe(
      "$ head -4 key\n[secret hidden]\nThe key looks fine."
    );
    expect(hideCredentials(pem("RSA PRIVATE KEY", false))).toBe("[secret hidden]");
    // The last line can be cut anywhere.
    expect(hideCredentials(pem("RSA PRIVATE KEY", false).slice(0, -25))).toBe("[secret hidden]");
  });

  it("hides a secret that colour codes run through, and keeps the codes", () => {
    const [red, blue, reset] = ["\u001b[31m", "\u001b[1;34m", "\u001b[0m"];
    const token = "gh" + "p_" + mixed(36);
    expect(sanitizeAnsiForDisplay(`${red}${token.slice(0, 9)}${blue}${token.slice(9)}${reset} ok`)).toBe(
      `${red}[secret hidden]${blue}${reset} ok`
    );
    expect(sanitizeAnsiForDisplay(`Authorization: Bearer ${red}${mixed(40)}${reset}`)).toBe(
      `Authorization: Bearer ${red}[secret hidden]${reset}`
    );
    const key = pem("RSA PRIVATE KEY").split("\n").map((line) => `${blue}${line}${reset}`).join("\n");
    const shown = sanitizeAnsiForDisplay(`a\n${key}\nb ${token} c ${token}`);
    expect(shown.replaceAll(blue, "").replaceAll(reset, "")).toBe("a\n[secret hidden]\nb [secret hidden] c [secret hidden]");
    expect(shown.split(blue).length).toBe(key.split(blue).length);
    const plain = `${red}no secret${reset} here`;
    expect(sanitizeAnsiForDisplay(plain)).toBe(plain);
  });

  it("leaves ordinary text alone", () => {
    const text = [
      "Basic authentication internationalization notes",
      "npm_config_registry and hf_transfer are settings, sk_live_ is a prefix",
      "AWS_SECRET_ACCESS_KEY must be set; aws_secret_access_key: ${{ secrets.AWS_KEY }}",
      "The file starts with -----BEGIN PRIVATE KEY----- and then the key.",
      "-----BEGIN PUBLIC KEY-----\n" + mixed(64) + "\n-----END PUBLIC KEY-----",
      "commit 9f0d4243e8a1b7c6d5e4f3a2b1c0d9e8f7a6b5c4 on packages/server/src/privacy.ts",
    ].join("\n");
    expect(hideCredentials(text).replace("[secret hidden]", "-----BEGIN PRIVATE KEY-----")).toBe(text);
  });
});
