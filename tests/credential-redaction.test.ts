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

  it("hides a secret that an invisible direction mark runs through", () => {
    const token = "gh" + "p_" + mixed(36);
    const marked = `${token.slice(0, 9)}\u200e${token.slice(9)}`;
    expect(sanitizeForDisplay(marked)).toBe("[secret hidden]");
    expect(sanitizeAnsiForDisplay(marked)).toBe("[secret hidden]");
  });
});

const MARK = "[secret hidden]";
const begin = (kind: string) => `-----BEGIN ${kind}-----`;
const end = (kind: string) => `-----END ${kind}-----`;
const RSA = "RSA PRIVATE KEY";
const PGP = "PGP PRIVATE KEY BLOCK";
const LINE = "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg0123456789abc";
const CUT = `${begin(RSA)}\n${LINE}`;
const basic = (value: string) => `Authorization: Basic ${value}`;
const AWS_NAME = "AWS_SECRET_ACCESS_KEY=";
const GL = "glp" + "at-";
const YA = "ya" + "29.";
const SG = "S" + "G.";

type Case = readonly [name: string, input: string, expected: string];

// Every input named in the blind reviews of the JND-150 v2 benchmark (task C1).
const REVIEWED: ReadonlyArray<Case> = [
  ["cut PGP key with armor headers", `${begin(PGP)}\nVersion: GnuPG v2\n\nlQOYBF2abc${mixed(54)}\nlQOYBF2def${mixed(54)}`, MARK],
  ["short last key line before other output", `${CUT}\nMIIEowIBAAKCAQEA\n$ echo done`, `${MARK}\n$ echo done`],
  ["word after a cut key and a blank line", `${CUT}\n\ndone`, `${MARK}\n\ndone`],
  ["commit hash after a cut key", `${CUT}\n\n9f86d081884c7d659a2feaa0c55ad015a3bf4f1b is the commit hash`, `${MARK}\n\n9f86d081884c7d659a2feaa0c55ad015a3bf4f1b is the commit hash`],
  ["path after a cut key", `${CUT}\n/Users/jake/projects/app/packages/server is the directory`, `${MARK}\n/Users/jake/projects/app/packages/server is the directory`],
  ["log line between a cut and a whole key", `${CUT}\nNormal log output\n${CUT}\n${end(RSA)}`, `${MARK}\nNormal log output\n${MARK}`],
  ["Basic root:", basic("cm9vdDo="), basic(MARK)],
  ["Basic api:", basic("YXBpOg=="), basic(MARK)],
  ["Basic a:b", basic("YTpi"), basic(MARK)],
  ["Google ya29.c. token", `${YA}c.b0AXv0zT1234567890abcdef1234567890`, MARK],
  ["padded AWS secret (1)", `${AWS_NAME}dGhpcyBpcyBhIHRlc3Qgc2VjcmV0IGtleSB2YWw=`, AWS_NAME + MARK],
  ["shortest GitLab token ending in -", `${GL}1234567890123456789-`, MARK],
  ["longer GitLab token ending in -", `${GL}12345678901234567890-`, MARK],
  ["word on the line after a Basic header", "Authorization: Basic\nConfigurationDetails", "Authorization: Basic\nConfigurationDetails"],
  ["prose after Basic", basic("authentication is deprecated"), basic("authentication is deprecated")],
  ["Google ya29.c. token (2)", `${YA}c.b0AXv0zTN1234567890abcdefghij`, MARK],
  ["Google ya29.m. token", `${YA}m.${mixed(30)}`, MARK],
  ["program path after a blank line", `${CUT}\n\n/usr/local/bin/python3 foo.py`, `${MARK}\n\n/usr/local/bin/python3 foo.py`],
  ["long word after a blank line", `${CUT}\n\nAcknowledgements`, `${MARK}\n\nAcknowledgements`],
  ["text after a PGP checksum", `${begin(PGP)}\n\n${mixed(64)}\n=Ab12\nBUILD2026SUCCESSFUL`, `${MARK}\nBUILD2026SUCCESSFUL`],
  ["END of another key type after a log line", `${begin("OPENSSH PRIVATE KEY")}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAE\nBuild passed! 42 tests green.\n${end(RSA)}`, `${MARK}\nBuild passed! 42 tests green.\n${end(RSA)}`],
  ["backslashes in a PGP comment", `${begin(PGP)}\nComment: C:\\Users\\alice\n\nlQOYBGX1234BCAC8v9z12345678901234567890`, MARK],
  ["word-like last line before a quote", `{"key": "${CUT}\nAbcd"}`, `{"key": "${MARK}"}`],
  ["Basic HTTP prose", basic("HTTP authentication"), basic("HTTP authentication")],
  ["Basic base64-encoded prose", basic("base64-encoded"), basic("base64-encoded")],
  ["padded AWS secret (2)", `${AWS_NAME}MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODk=`, AWS_NAME + MARK],
  ["SendGrid key after a partial one", `${SG}${"a".repeat(20)}-${SG}${"b".repeat(22)}.${"c".repeat(43)}`, `${SG}${"a".repeat(20)}-${MARK}`],
  ["GitLab token of letters ending in -", `${GL}abcdefghijklmnopqrs-`, MARK],
  ["padded Bearer token", "Bearer abcdefghijklmnopqrstuvw=", `Bearer ${MARK}`],
  ["Basic with an empty user", basic("OnNlY3JldDEy"), basic(MARK)],
  ["Basic with an accented user", basic("am9zw6k6cGFz"), basic(MARK)],
  ["END of a PGP key after a cut RSA key", `${CUT}\nDeploy succeeded.\nFooter: ${end(PGP)}`, `${MARK}\nDeploy succeeded.\nFooter: ${end(PGP)}`],
  ["padded AWS secret (3)", `${AWS_NAME}YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM=`, AWS_NAME + MARK],
  ["path at the very end", `${CUT}\nsrc/components/Button`, `${MARK}\nsrc/components/Button`],
  ["commit hash at the very end", `${CUT}\na1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4`, `${MARK}\na1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4`],
  ["cut PGP key in a - diff", `-${begin(PGP)}\n-\n-lQOYBFx${mixed(57)}\n-${mixed(64)}`, `-${MARK}`],
  ["cut PGP key with headers in a + diff", `+${begin(PGP)}\n+Version: GnuPG v2\n+\n+lQOYBFx${mixed(57)}`, `+${MARK}`],
  ["END of another type after a blank line", `${CUT}\n\nNote: PGP keys end with ${end(PGP)}`, `${MARK}\n\nNote: PGP keys end with ${end(PGP)}`],
  ["setting name that starts like a Stripe key", "sk_" + "test_integrationTests_enabled", "sk_" + "test_integrationTests_enabled"],
  ["padded AWS secret (4)", `${AWS_NAME}YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTI=`, AWS_NAME + MARK],
  ["Basic with an empty user that reads as a word", basic("Omtwampv"), basic(MARK)],
];

const GITLAB = ["glpat", "gloas", "gldt", "glrt", "glrtr", "glft", "glsoat", "glcbt", "glptt", "glagent", "glimt", "glffct"];
const JSON_KEY = JSON.stringify({ private_key: `${CUT}\n${mixed(64)}\n${mixed(30)}==\n` });

const HARDENED: ReadonlyArray<Case> = [
  ...GITLAB.flatMap((name): Case[] => [
    [`GitLab ${name} token`, `t=${name}-${mixed(20)} x`, `t=${MARK} x`],
    [`GitLab ${name} token ending in _`, `${name}-${mixed(19)}_`, MARK],
  ]),
  ["routable GitLab token", `${GL}${mixed(40)}.01.0a1b2c3d4 x`, `${MARK} x`],
  ["Google token before a full stop", `Use ${YA}c.${mixed(12)}-_${mixed(12)}. Then go.`, `Use ${MARK}. Then go.`],
  ["Google refresh token", `1//0${mixed(60)}`, MARK],
  ["JWT behind a dotted name", `session.eyJ${mixed(20)}.eyJ${mixed(30)}.${mixed(43)}`, `session.${MARK}`],
  ["web URL", "https://jake:hunter2@example.com/a", `https://jake:${MARK}@example.com/a`],
  ["URL with an empty user", "https://:secret@host", `https://:${MARK}@host`],
  ["URL with a short user and password", "ftp://a:b@c", `ftp://a:${MARK}@c`],
  ["URL with a percent-encoded user", "amqp://jos%C3%A9:p%40ss@host:5672/v", `amqp://jos%C3%A9:${MARK}@host:5672/v`],
  ["URL with an accented user", "https://josé:contraseña@host", `https://josé:${MARK}@host`],
  ["URL with an e-mail address as user", "smtp://me@x.com:secret@mail.x.com", `smtp://me@x.com:${MARK}@mail.x.com`],
  ["URL password with a raw @", "postgres://u:p@ss@db/x", `postgres://u:${MARK}@db/x`],
  ["URL password with a raw # and /", "postgres://u:p#s/s@db/x", `postgres://u:${MARK}@db/x`],
  ["URL credentials before a query", "https://u:pw@host?next=a@b#c@d", `https://u:${MARK}@host?next=a@b#c@d`],
  ["cut encrypted key", `${begin(RSA)}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${LINE}\n${LINE}\nok then`, `${MARK}\nok then`],
  ["cut encrypted key in a + diff", `+${begin(RSA)}\n+Proc-Type: 4,ENCRYPTED\n+DEK-Info: AES-128-CBC,01\n+\n+${LINE}\n context line`, `+${MARK}\n context line`],
  ["whole key in a diff", `@@ -1 +1 @@\n${pem(RSA).split("\n").map((l) => `-${l}`).join("\n")}\n+x`, `@@ -1 +1 @@\n-${MARK}\n+x`],
  ["changed lines inside a cut key", ` ${begin(RSA)}\n-${LINE}\n+${mixed(64)}\n ${LINE}`, ` ${MARK}`],
  ["cut key with line numbers", `  9\t${begin(RSA)}\n 10\t${LINE}\n 11\t${mixed(64)}\n 12\tok`, `  9\t${MARK}\n 12\tok`],
  ["cut key behind a log prefix", `app_1 | ${begin(RSA)}\napp_1 | ${LINE}\napp_1 | ready now`, `app_1 | ${MARK}\napp_1 | ready now`],
  ["cut key with Windows line ends", `${begin(RSA)}\r\n${LINE}\r\n${mixed(20)}\r\nok`, `${MARK}\r\nok`],
  ["cut key wrapped by a narrow terminal", `${begin(RSA)}\n${LINE.slice(0, 40)}\n${LINE.slice(40)}\n${LINE.slice(0, 40)}\n${LINE.slice(40)}\nok`, `${MARK}\nok`],
  ["whole key in JSON", JSON.stringify({ k: pem(RSA) }), `{"k":"${MARK}"}`],
  ["cut key in JSON", JSON_KEY, `{"private_key":"${MARK}\\n"}`],
  ["cut key flattened to one line", `${CUT}\n${mixed(64)}\n${mixed(20)}`.replaceAll("\n", " ") + " ok", `${MARK} ok`],
  ["key without its BEGIN line whose first line starts with +", `+${LINE.slice(1)}\n${LINE}\n${end(RSA)}`, MARK],
  ["short last line after a key line that starts with +", `${CUT}\n+${LINE.slice(1)}\nAb3dEf6\nok`, `${MARK}\nok`],
  ["double-spaced cut key", `${CUT}\n\n${mixed(64)}\n\n${mixed(20)}\n\nAll done`, `${MARK}\n\nAll done`],
  ["cut key with doubled carriage returns", `${CUT}\r\r\n${mixed(64)}\r\r\nAll done`, `${MARK}\r\r\nAll done`],
  ["word-like line directly after a cut key header", `${begin(RSA)}\npassword\nready`, `${MARK}\nready`],
  ["word-like last key line", `${CUT}\npassword\nready`, `${MARK}\nready`],
  ["word-like last line of a key without its BEGIN line", `${LINE}\npassword\n${end(RSA)}`, MARK],
  ["last line only of a key without its BEGIN line", `$ tail -2 key\n${mixed(22)}==\n${end(RSA)}`, `$ tail -2 key\n${MARK}`],
  ["END directly behind the last line of a key without its BEGIN line", `x y\n${LINE}\n${mixed(10)}==${end(RSA)}`, `x y\n${MARK}`],
  ["URL password with digits before #", "https://u:12#ab@host", `https://u:${MARK}@host`],
  ["database password with digits before /", "postgres://u:12/ab@db/x", `postgres://u:${MARK}@db/x`],
  ["short last line and checksum of a PGP key without its BEGIN line", `x y\n${LINE}\nAb3dEf6g==\n=Ab12\n${end(PGP)}`, `x y\n${MARK}`],
  ["flattened key without its BEGIN line", `$ tail: ${LINE} ${LINE} ${mixed(10)}== ${end(RSA)} ok`, `$ tail: ${MARK} ok`],
  ["one long key line directly in front of END", `$ tail -c 500 key\n${mixed(200)}${mixed(200)}${end(RSA)}`, `$ tail -c 500 key\n${MARK}`],
  ["long key behind a label", `key: ${mixed(200)}${mixed(200)} ${end(RSA)}`, `key: ${MARK}`],
  ...[50, 61, 62, 63].flatMap((columns): Case[] => {
    const wrap = (line: string) => `${line.slice(0, columns)}\n${line.slice(columns)}`;
    const body = [LINE, LINE, mixed(64), LINE].map(wrap).join("\n");
    return [
      [`key wrapped at ${columns} columns without its BEGIN line`, `x y\n${body}\n${end(RSA)}`, `x y\n${MARK}`],
      [`cut key wrapped at ${columns} columns`, `${begin(RSA)}\n${body}\n${mixed(30)}\nx y`, `${MARK}\nx y`],
    ];
  }),
  ["line-numbered key directly in front of END", ` 9\t$ x\n10\t${LINE}\n11\t${LINE}${end(RSA)}`, ` 9\t$ x\n10\t${MARK}`],
  ["database URL credentials before a query", "postgres://u:pw@db:5432?email=a@b.com", `postgres://u:${MARK}@db:5432?email=a@b.com`],
  ["database password like a port, then /", "postgres://u:1234/ab@db/x", `postgres://u:${MARK}@db/x`],
  ["database password like a port, then ?", "postgres://u:1234?ab@db/x", `postgres://u:${MARK}@db/x`],
  ["database password like a port, then ;", "postgres://app.prod:1234;ab@db/x", `postgres://app.prod:${MARK}@db/x`],
  ["database password behind a dotted user, then ?", "postgres://app.prod:7?x@db/x", `postgres://app.prod:${MARK}@db/x`],
  ["database password with a raw @ and ?", "postgres://u:p@s?s@db/x", `postgres://u:${MARK}@db/x`],
  ["database password after a dotted user, then #", "postgres://a.b:2024#x@db/x", `postgres://a.b:${MARK}@db/x`],
  ["database password after a dotted user, then &", "postgres://a.b:2024&x@db/x", `postgres://a.b:${MARK}@db/x`],
  ["database password with digits before a quote", "mysql://u:1234'x@db/x", `mysql://u:${MARK}@db/x`],
  ["short Basic credentials in Latin-1", basic(Buffer.from("jos\u00e9:pas1", "latin1").toString("base64").replace("=", "")), basic(MARK)],
  ["short key fragment before other characters", `${begin(RSA)}\nMIIEowIBAAKCAQEA!`, `${MARK}!`],
  ["JSON key with a space after BEGIN", `"${begin(RSA)} \\n${LINE}\\n${LINE}"`, `"${MARK}"`],
  ["JSON key without its BEGIN line", JSON.stringify({ tail: `${LINE}\n${LINE}\n${end(RSA)}` }), `{"tail":"${MARK}"}`],
  ["database password with raw quotes", "postgres://u:a\"b`c@db/x", `postgres://u:${MARK}@db/x`],
  ["database password with a raw @ and #", "postgres://u:p@s#s@db/x", `postgres://u:${MARK}@db/x`],
  ["cut first line of a key without its BEGIN line", `$ tail key\nAb3d\n${LINE}\n${end(RSA)}`, `$ tail key\n${MARK}`],
  ["database password with # and :", "postgres://u:a#b:c@db/x", `postgres://u:${MARK}@db/x`],
  ["database password with digits before #", "mysql://u:12#ab@db/x", `mysql://u:${MARK}@db/x`],
  ["database password behind a dotted user", "postgres://app.prod:12;ab@db/x", `postgres://app.prod:${MARK}@db/x`],
  ["database password behind an empty user", "redis://:p?w@db", `redis://:${MARK}@db`],
  ["key without its BEGIN line", `$ tail key\n${mixed(64)}\n${mixed(64)}\n${mixed(10)}==\n${end(RSA)}\nok`, `$ tail key\n${MARK}\nok`],
];

const UNTOUCHED: ReadonlyArray<string> = [
  "GET http://localhost:8080/path?mail=a@b.com and https://example.com:443?x=a@b https://example.com:443#a@b",
  '{"url":"http://localhost:3000","mail":"a@b.com"} [\'http://localhost:3000\',\'a@b.com\']',
  '{"cache":"redis://localhost:6379","mail":"a@b.com"}',
  "http://api:3000/users/@me http://localhost:5173/@vite/client redis://cache:6379/0 http://10.0.0.1:80/a@b",
  "postgres://localhost:5432/mydb?email=a@b.com postgres://db.internal:5432?mail=a@b.com ['http://api:3000','a@b.com']",
  "http://api:3000?email=a@b.com postgres://db:5432?sslmode=require&user=a@b.com redis://localhost:6379#a@b.com",
  "https://x.com/login?next=http://localhost:3000&email=a@b.com http://db.internal:5432,ops@example.com",
  '{"db":"mongodb+srv://cluster0.abc.mongodb.net","mail":"a@b.com"} {"cache":"redis://localhost","mail":"a@b.com"}',
  "postgres://db.internal?tag=env:prod&mail=a@b.com",
  "Authorization: Basic internationalization setup",
  '{"db":"postgres://localhost:5432?sslmode=require","user":"alice@example.com"}',
  JSON.stringify(JSON.stringify({ cache: "redis://localhost:6379", mail: "a@b.com" })),
  "docker://alpine:3.19@sha256:abcdef git+ssh://git@github.com:org/repo.git@v1.2 ssh://git@github.com/org/repo",
  "file:///Users/jake/a:b/c.ts packages/server/src/privacy.ts:24:7 https://example.com/@scope/pkg@1.2.3",
  "ya29.txt glpat-short gldt- css task-list-item-with-a-long-kebab-case-name MSG.someIdentifierHere.other",
  "Authorization: Basic Only for tests; Authorization: Basic credentials/configuration; Basic auth",
  `commit 9f0d4243e8a1b7c6d5e4f3a2b1c0d9e8f7a6b5c4\n${end(RSA)}\n12:04:11 INFO ready`,
];

describe("credential redaction: reviewed and hardened cases", () => {
  it.each([...REVIEWED, ...HARDENED])("%s", (_name, input, expected) => {
    expect(hideCredentials(input)).toBe(expected);
    expect(sanitizeAnsiForDisplay(input)).toBe(expected);
    expect(hideCredentials(expected)).toBe(expected);
  });

  it("hides secrets next to colour codes", () => {
    const key = `${SG}${"b".repeat(22)}.${"c".repeat(43)}`;
    expect(sanitizeAnsiForDisplay(`${SG}${"a".repeat(20)}\u001b[32m${key}\u001b[0m`)).toBe(`${SG}${"a".repeat(20)}\u001b[32m${MARK}\u001b[0m`);
    expect(sanitizeAnsiForDisplay(`${AWS_NAME}${"1234567890".repeat(4)}\u001b[0mEXTRA`)).toBe(`${AWS_NAME}${MARK}\u001b[0m`);
  });

  it.each(UNTOUCHED)("leaves alone: %s", (text) => {
    expect(hideCredentials(text)).toBe(text);
  });

  it("leaves at most a few characters visible wherever a key is cut", () => {
    const whole = `${begin(RSA)}\nProc-Type: 4,ENCRYPTED\n\n${LINE}\n${mixed(64)}\n${LINE}\n`;
    for (let cut = whole.indexOf(LINE) + 1; cut < whole.length; cut++) {
      expect(hideCredentials(whole.slice(0, cut)).replace(MARK, "").trim().length).toBeLessThan(5);
    }
  });

  it("hides a last line of any length after a wrapped rest that reads as a word", () => {
    for (let length = 16; length < 64; length++) {
      expect(hideCredentials(`${CUT}\nabc\n${mixed(length)}\nx y`)).toBe(`${MARK}\nx y`);
    }
  });

  const N = 100_000;
  const fill = (part: string) => part.repeat(Math.ceil(N / part.length));
  it.each<readonly [string, string]>([
    ["spaces after a cut key header", begin(RSA) + " ".repeat(N) + "X"],
    ["spaces after a key line", `${CUT}${" ".repeat(N)}X`],
    ["blank lines after a cut key header", begin(RSA) + "\n".repeat(N) + "X"],
    ["spaces before a header value", `Authorization:${" ".repeat(N)}X Bearer${" ".repeat(N)}! secretaccesskey${" ".repeat(N)}X`],
    ["many BEGIN markers", fill(begin(RSA) + "\n")],
    ["many BEGIN markers on one line", fill(begin(RSA))],
    ["many END markers", fill(end(RSA) + "\n")],
    ["backslashes after a BEGIN marker", `${begin(RSA)}\\n${"\\".repeat(N)}!`],
    ["backslashes before an END marker", `${"\\".repeat(N)}!\\n${end(RSA)}`],
    ["database URL starts", fill("redis://a:b")],
    ["database URL starts with paths", fill("redis://a:b/")],
    ["long prefix before an END marker", `${"a b ".repeat(N / 8)}b\n${"a b ".repeat(N / 8)}${end(RSA)}`],
    ["wrapped lines before an END marker", `${fill(`${LINE}\nab\n`)}${end(RSA)}`],
    ["ports with paths", fill("a://b:80/")],
    ["question marks in a password", `redis://a:${fill("?b")}`],
    ["dashes", "-".repeat(N)],
    ["blank lines after a key line", `${CUT}${"\n".repeat(N)}X`],
    ["carriage returns after a key line", `${CUT}${"\r".repeat(N)}X`],
    ["one long key line", `${begin(RSA)}\n${"A".repeat(N)}!`],
    ["camel case", `${begin(RSA)}\n${fill("Aa")}!`],
    ["slashes", `${begin(RSA)}\n${fill("a/")}!`],
    ["digits", `${begin(RSA)}\n${"1".repeat(N)}!`],
    ["letters", "a".repeat(N)],
    ["word characters", fill("a-_")],
    ["JWT starts", fill("-eyJabcdefghijk")],
    ["JWT parts", fill("eyJabcdefghijk.")],
    ["Google starts", fill(`-${YA}`)],
    ["GitLab starts", fill(`${GL}-`)],
    ["SendGrid starts", fill(`-${SG}${"a".repeat(16)}`)],
    ["Stripe starts", fill("sk_" + "live_")],
    ["URL starts", fill("a://b:")],
    ["URL with a long password and no host", `a://b:${"c".repeat(N)} a://b:${fill("/c")}`],
    ["URL with a long dotted host", `a://${fill("b.")}`],
    ["Basic value", basic("a".repeat(N) + "!")],
    ["Bearer dots", `Bearer ${".".repeat(N)}`],
  ])("stays linear on 100,000 characters: %s", (_name, text) => {
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      hideCredentials(text);
      return performance.now() - start;
    });
    console.info(`redaction ${_name}: ${Math.min(...times).toFixed(2)} ms`);
    expect(Math.min(...times)).toBeLessThan(50);
  });
});
