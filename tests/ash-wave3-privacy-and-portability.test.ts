import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFilePreviewService,
  extractReferencedHtmlAssets,
  isPrivatePath,
  loadConfig,
} from "@desk-v2/server";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("Wave 3 Private-by-Default & Second-User Portability (S4, S8, S9)", () => {
  it("S4 (Lean Denylist): defaults normal workspaces to local:false while keeping sealed personal/secret paths, symlink escapes, dangling symlinks, bidi chars, and custom privatePathPatterns private", async () => {
    const dir = makeTempDir("desk-v2-w3-s4-");
    const freshCfg = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(freshCfg.privacy?.shareableRoots).toEqual([]);
    expect(freshCfg.privacy?.previewRoots).toEqual([]);

    // Lean Denylist: normal workspaces & empty/non-existent paths default to local:false
    expect(isPrivatePath("/Users/dana/Code/my-app", freshCfg.privacy)).toBe(false);
    expect(isPrivatePath("/Users/dana/Vault/06 Work Projects/aurora-scout", freshCfg.privacy)).toBe(false);
    expect(isPrivatePath(null, freshCfg.privacy)).toBe(false);
    expect(isPrivatePath("", freshCfg.privacy)).toBe(false);

    // Built-in sealed boundaries (personal Health/Tax/comp + secrets/.env/keys) classify private
    const shareRoot = path.join(dir, "shareable-code");
    const appDir = path.join(shareRoot, "desk-v2");
    const vaultWorkDir = path.join(dir, "DemoVault", "06 Work Projects", "aurora");
    const healthDir = path.join(dir, "DemoVault", "08 Personal", "Health");
    const secretClientsDir = path.join(shareRoot, "secret-clients", "acme");
    const sshInsideShare = path.join(shareRoot, "app", ".ssh");
    const taxInsideShare = path.join(shareRoot, "app", "tax");
    const payrollInsideShare = path.join(shareRoot, "app", "payroll");
    const m365Dir = path.join(dir, ".m365-tokens");
    const envFile = path.join(appDir, ".env.production");
    const keyFile = path.join(appDir, "id_ed25519");
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(vaultWorkDir, { recursive: true });
    fs.mkdirSync(healthDir, { recursive: true });
    fs.mkdirSync(secretClientsDir, { recursive: true });
    fs.mkdirSync(sshInsideShare, { recursive: true });
    fs.mkdirSync(taxInsideShare, { recursive: true });
    fs.mkdirSync(payrollInsideShare, { recursive: true });
    fs.mkdirSync(m365Dir, { recursive: true });
    fs.writeFileSync(envFile, "SECRET=1");
    fs.writeFileSync(keyFile, "PRIVATE");

    const symlinkToHealth = path.join(shareRoot, "link-to-health");
    fs.symlinkSync(healthDir, symlinkToHealth);
    const danglingLink = path.join(shareRoot, "dangling-link");
    fs.symlinkSync(path.join(dir, "missing-target"), danglingLink);

    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        privacy: {
          shareableRoots: [shareRoot],
          previewRoots: [shareRoot],
          privatePathPatterns: ["(?:^|/)secret-clients(?:/|$)"],
        },
      })
    );
    const configured = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(configured.privacy?.shareableRoots).toContain(path.resolve(shareRoot));
    expect(configured.privacy?.previewRoots).toEqual([path.resolve(shareRoot)]);

    // Normal workspaces (inside or outside legacy shareableRoots, or nonexistent normal paths) are local:false
    expect(isPrivatePath(appDir, configured.privacy)).toBe(false);
    expect(isPrivatePath(vaultWorkDir, configured.privacy)).toBe(false);
    expect(isPrivatePath(path.join(shareRoot, "does-not-exist-dir"), configured.privacy)).toBe(false);

    // Symlink into sealed folder or dangling symlink fails closed as private (realpath check)
    expect(isPrivatePath(symlinkToHealth, configured.privacy)).toBe(true);
    expect(isPrivatePath(path.join(symlinkToHealth, "nonexistent-sub"), configured.privacy)).toBe(true);
    expect(isPrivatePath(danglingLink, configured.privacy)).toBe(true);
    expect(isPrivatePath(path.join(danglingLink, "sub"), configured.privacy)).toBe(true);

    // Bidi characters in raw path OR hidden behind a clean symlink target fail closed as private
    expect(isPrivatePath(`${shareRoot}/\u202edesk-v2`, configured.privacy)).toBe(true);
    const bidiDir = path.join(shareRoot, "dir-\u202e-bidi");
    fs.mkdirSync(bidiDir, { recursive: true });
    const cleanSymlinkToBidi = path.join(shareRoot, "clean-link-to-bidi");
    fs.symlinkSync(bidiDir, cleanSymlinkToBidi);
    expect(isPrivatePath(cleanSymlinkToBidi, configured.privacy)).toBe(true);

    // Built-in sealed folders & credential/key paths remain private
    expect(isPrivatePath(healthDir, configured.privacy)).toBe(true);
    expect(isPrivatePath(sshInsideShare, configured.privacy)).toBe(true);
    expect(isPrivatePath(taxInsideShare, configured.privacy)).toBe(true);
    expect(isPrivatePath(payrollInsideShare, configured.privacy)).toBe(true);
    expect(isPrivatePath(m365Dir, configured.privacy)).toBe(true);
    expect(isPrivatePath(envFile, configured.privacy)).toBe(true);
    expect(isPrivatePath(keyFile, configured.privacy)).toBe(true);
    // Custom privatePathPatterns remain private
    expect(isPrivatePath(secretClientsDir, configured.privacy)).toBe(true);

    // File preview still enforces configured privacy.privatePathPatterns on both resolveFile and HTML assets
    const privClientFile = path.join(secretClientsDir, "brief.md");
    fs.writeFileSync(privClientFile, "Confidential client notes");
    const fpSvc = createFilePreviewService({
      allowedRoots: configured.privacy?.previewRoots,
      extraPrivatePatterns: configured.privacy?.privatePathPatterns,
      homeDir: dir,
    });
    expect(fpSvc.resolveFile(privClientFile, { portKind: "local", deviceId: null, unlockHash: null }).status).toBe(403);
  });

  it("S8: gates vaultBackup and athenaIndexer behind opt-in config.features (both default false)", async () => {
    const dir = makeTempDir("desk-v2-w3-s8-");
    const prevEnableVb = process.env.DESK_V2_ENABLE_VAULT_BACKUP;
    const prevEnableAt = process.env.DESK_V2_ENABLE_ATHENA_INDEX;
    const prevDisableVb = process.env.DESK_V2_DISABLE_VAULT_BACKUP;
    const prevDisableAt = process.env.DESK_V2_DISABLE_ATHENA_INDEX;
    delete process.env.DESK_V2_ENABLE_VAULT_BACKUP;
    delete process.env.DESK_V2_ENABLE_ATHENA_INDEX;
    delete process.env.DESK_V2_DISABLE_VAULT_BACKUP;
    delete process.env.DESK_V2_DISABLE_ATHENA_INDEX;
    try {
      const defCfg = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
      expect(defCfg.features?.vaultBackup).toBe(false);
      expect(defCfg.features?.athenaIndexer).toBe(false);

      fs.writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({
          features: { vaultBackup: true, athenaIndexer: true },
        })
      );
      const optInCfg = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
      expect(optInCfg.features?.vaultBackup).toBe(true);
      expect(optInCfg.features?.athenaIndexer).toBe(true);

      process.env.DESK_V2_DISABLE_VAULT_BACKUP = "1";
      process.env.DESK_V2_DISABLE_ATHENA_INDEX = "1";
      const overridden = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
      expect(overridden.features?.vaultBackup).toBe(false);
      expect(overridden.features?.athenaIndexer).toBe(false);
    } finally {
      if (prevEnableVb === undefined) delete process.env.DESK_V2_ENABLE_VAULT_BACKUP;
      else process.env.DESK_V2_ENABLE_VAULT_BACKUP = prevEnableVb;
      if (prevEnableAt === undefined) delete process.env.DESK_V2_ENABLE_ATHENA_INDEX;
      else process.env.DESK_V2_ENABLE_ATHENA_INDEX = prevEnableAt;
      if (prevDisableVb === undefined) delete process.env.DESK_V2_DISABLE_VAULT_BACKUP;
      else process.env.DESK_V2_DISABLE_VAULT_BACKUP = prevDisableVb;
      if (prevDisableAt === undefined) delete process.env.DESK_V2_DISABLE_ATHENA_INDEX;
      else process.env.DESK_V2_DISABLE_ATHENA_INDEX = prevDisableAt;
    }
  });

  it("S9: restricts HTML preview asset resolution to the HTML file's own directory or explicitly referenced relative paths", () => {
    const tmp = makeTempDir("desk-v2-w3-s9-");
    const root = path.join(tmp, "preview");
    const reportDir = path.join(root, "report");
    const assetsDir = path.join(reportDir, "assets");
    const hiddenSubdir = path.join(reportDir, "other-data");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(hiddenSubdir, { recursive: true });

    const htmlPath = path.join(reportDir, "index.html");
    const siblingCss = path.join(reportDir, "local.css");
    const refImg = path.join(assetsDir, "chart.png");
    const unrefData = path.join(hiddenSubdir, "internal.json");
    const unrefInAssets = path.join(assetsDir, "unreferenced.txt");

    fs.writeFileSync(
      htmlPath,
      "<!doctype html><html><head><link rel='stylesheet' href='local.css'></head><body><img src='./assets/chart.png?v=1'></body></html>"
    );
    fs.writeFileSync(siblingCss, "body { margin: 0; }");
    fs.writeFileSync(refImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(unrefData, JSON.stringify({ private: true }));
    fs.writeFileSync(unrefInAssets, "not referenced");

    const refs = extractReferencedHtmlAssets(fs.readFileSync(htmlPath, "utf8"));
    expect(refs.has("local.css")).toBe(true);
    expect(refs.has("assets/chart.png")).toBe(true);

    const svc = createFilePreviewService({ allowedRoots: [root], homeDir: tmp });
    const scope = { portKind: "local" as const, deviceId: null, unlockHash: null };
    const resolved = svc.resolveFile(htmlPath, scope);
    expect(resolved.status).toBe(200);
    const entry = svc.lookupToken(resolved.body.token!)!;

    // Same-directory file allowed
    expect(svc.openViewAsset(entry, "local.css").ok).toBe(true);
    // Explicitly referenced subdirectory asset allowed
    expect(svc.openViewAsset(entry, "assets/chart.png").ok).toBe(true);
    // Unreferenced files in subdirectories BLOCKED (S9)
    for (const headOnly of [false, true]) {
      expect(svc.openViewAsset(entry, "other-data/internal.json", { headOnly })).toMatchObject({ ok: false, status: 403 });
      expect(svc.openViewAsset(entry, "assets/unreferenced.txt", { headOnly })).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("loads portable config-driven paths and contains zero hardcoded /Users/<name> paths in server/schema src", async () => {
    const dir = makeTempDir("desk-v2-w3-paths-");
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        userName: "Dana",
        deskWorkspaceLabel: "COCKPIT",
        paths: {
          seatsDir: "~/seats",
          scratchDir: "~/tmp-scratch",
          vaultDir: "~/notes-vault",
          herdrBin: "/usr/local/bin/herdr",
          ffBinDir: "~/bin/ff",
        },
        linear: {
          keychainAccount: "dana",
          teamKey: "DANA",
        },
        whiteboard: {
          needsOwnerStatus: "needs_dana",
        },
      })
    );
    const cfg = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    const home = os.homedir();
    expect(cfg.userName).toBe("Dana");
    expect(cfg.deskWorkspaceLabel).toBe("COCKPIT");
    expect(cfg.seatsDir).toBe(path.resolve(home, "seats"));
    expect(cfg.scratchDir).toBe(path.resolve(home, "tmp-scratch"));
    expect(cfg.paths?.vaultDir).toBe(path.resolve(home, "notes-vault"));
    expect(cfg.paths?.herdrBin).toBe("/usr/local/bin/herdr");
    expect(cfg.paths?.ffBinDir).toBe(path.resolve(home, "bin/ff"));
    expect(cfg.linear?.keychainAccount).toBe("dana");
    expect(cfg.linear?.teamKey).toBe("DANA");

    // Static portability guard: zero literal /Users/<name> in packages/server/src or packages/schema/src
    const repoRoot = path.resolve(__dirname, "..");
    const srcFiles = [
      ...walkTsFiles(path.join(repoRoot, "packages/server/src")),
      ...walkTsFiles(path.join(repoRoot, "packages/schema/src")),
    ];
    expect(srcFiles.length).toBeGreaterThan(20);
    for (const file of srcFiles) {
      const text = fs.readFileSync(file, "utf8");
      expect(text, `${path.relative(repoRoot, file)} must not contain hardcoded developer /Users/<name> path`).not.toMatch(
        /\/Users\/(?!alice\b|user\b|example\b)[A-Za-z0-9._-]+/
      );
    }
  });

  it("rejects invalid or over-length privacy.privatePathPatterns in config and fails closed in privacy/preview", async () => {
    const dirInvalid = makeTempDir("desk-v2-w3-badpat-");
    fs.writeFileSync(
      path.join(dirInvalid, "config.json"),
      JSON.stringify({
        privacy: {
          shareableRoots: [dirInvalid],
          privatePathPatterns: ["[unterminated"],
        },
      })
    );
    const invalidRes = await Effect.runPromise(
      loadConfig({ stateDir: dirInvalid, deskV1StateDir: dirInvalid }).pipe(Effect.either)
    );
    expect(invalidRes._tag).toBe("Left");

    const dirLong = makeTempDir("desk-v2-w3-longpat-");
    fs.writeFileSync(
      path.join(dirLong, "config.json"),
      JSON.stringify({
        privacy: {
          shareableRoots: [dirLong],
          privatePathPatterns: ["a".repeat(257)],
        },
      })
    );
    const longRes = await Effect.runPromise(
      loadConfig({ stateDir: dirLong, deskV1StateDir: dirLong }).pipe(Effect.either)
    );
    expect(longRes._tag).toBe("Left");

    // Runtime fail-closed guard if unvalidated patterns are passed directly to isPrivatePath or filePreview
    const normalFile = path.join(dirInvalid, "readme.txt");
    fs.writeFileSync(normalFile, "ok");
    expect(
      isPrivatePath(dirInvalid, {
        shareableRoots: [dirInvalid],
        privatePathPatterns: ["[unterminated"],
      })
    ).toBe(true);
    expect(
      isPrivatePath(dirInvalid, {
        shareableRoots: [dirInvalid],
        privatePathPatterns: ["a".repeat(257)],
      })
    ).toBe(true);

    const previewSvc = createFilePreviewService({
      allowedRoots: [dirInvalid],
      extraPrivatePatterns: ["a".repeat(257)],
      homeDir: dirInvalid,
    });
    const blocked = previewSvc.resolveFile(normalFile, {
      portKind: "local",
      deviceId: null,
      unlockHash: null,
    });
    expect(blocked.status).toBe(403);
  });
});
