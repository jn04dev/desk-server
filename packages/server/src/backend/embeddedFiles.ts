import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { BackendMode, BackendSettings } from "@desk-v2/schema";
import { isExecutableFile } from "./launchers.js";

const DEFAULT_SESSION = "desk-embedded";

/** What Desk remembers about its own Herdr, so the next server finds the running one instead of starting a second. */
export const BackendRecord = Schema.Struct({
  mode: BackendMode,
  /** Null when Herdr runs but Desk does not know its process, because an earlier record was lost. */
  pid: Schema.NullOr(Schema.Number),
  /** As `ps` tells it. Together with the pid it names one process, also after the system used the pid again. */
  startTime: Schema.NullOr(Schema.String),
  socket: Schema.String,
  session: Schema.String,
  version: Schema.NullOr(Schema.String),
});
export type BackendRecord = typeof BackendRecord.Type;

export interface EmbeddedFiles {
  readonly session: string;
  readonly configPath: string;
  readonly logPath: string;
  readonly readRecord: () => BackendRecord | null;
  readonly writeRecord: (record: BackendRecord) => void;
  readonly readSettings: () => BackendSettings;
  readonly writeSettings: (settings: BackendSettings) => void;
  /** The kept command of that version, or null. */
  readonly commandOf: (version: string) => string | null;
  /**
   * Keeps a copy of the command. An app update brings a new one while the old Herdr runs on, and a command refuses
   * to talk to a server with another protocol. The copy only ever talks to the socket; it never starts a server.
   */
  readonly keepCommand: (bin: string, version: string) => void;
}

const folderOf = (stateDir: string) => path.join(stateDir, "embedded-herdr");
const recordPathOf = (stateDir: string) => path.join(folderOf(stateDir), "backend.json");

function readJson<A, I>(file: string, schema: Schema.Schema<A, I>): A | null {
  try {
    return Schema.decodeUnknownSync(schema)(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function writeWhole(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const writeJson = (file: string, value: unknown) => writeWhole(file, `${JSON.stringify(value, null, 2)}\n`);

/** The mode the last server on this folder ran in, for a config that does not say. */
export const rememberedBackendMode = (stateDir: string): BackendMode | null =>
  readJson(recordPathOf(stateDir), BackendRecord)?.mode ?? null;

/** Called when the config says "external": without this, a config that loses the key would switch back silently. */
export function rememberExternalMode(stateDir: string): void {
  const record = readJson(recordPathOf(stateDir), BackendRecord);
  if (record?.mode === "embedded") writeJson(recordPathOf(stateDir), { ...record, mode: "external" });
}

/** Never the default session, and never the same one for two state folders. */
export function embeddedSessionName(stateDir: string, homeDir = os.homedir()): string {
  const resolved = path.resolve(stateDir);
  if (resolved === path.join(homeDir, ".desk-v2")) return DEFAULT_SESSION;
  return `${DEFAULT_SESSION}-${crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 8)}`;
}

/** Herdr's own settings in embedded mode. Desk.app brings new versions, so Herdr does not ask for them. */
export const embeddedHerdrConfig = (settings: BackendSettings): string => `# Written by Desk Server at every start. Changes here are lost.
onboarding = false

[update]
version_check = false
manifest_check = ${settings.detectionRuleUpdates}

[session]
resume_agents_on_restore = true
`;

export function createEmbeddedFiles(stateDir: string): EmbeddedFiles {
  const folder = folderOf(stateDir);
  const settingsPath = path.join(folder, "settings.json");
  const configPath = path.join(folder, "config.toml");
  const commands = path.join(folder, "bin");
  const commandPath = (version: string) => path.join(commands, `herdr-${version.replace(/[^\w.-]/g, "_")}`);
  const commandOf = (version: string) => (isExecutableFile(commandPath(version)) ? commandPath(version) : null);
  const readSettings = () => readJson(settingsPath, BackendSettings) ?? { detectionRuleUpdates: true };
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeWhole(configPath, embeddedHerdrConfig(readSettings()));
  return {
    session: embeddedSessionName(stateDir),
    configPath,
    logPath: path.join(folder, "herdr.log"),
    readRecord: () => readJson(recordPathOf(stateDir), BackendRecord),
    writeRecord: (record) => writeJson(recordPathOf(stateDir), record),
    readSettings,
    writeSettings(settings) {
      writeJson(settingsPath, settings);
      writeWhole(configPath, embeddedHerdrConfig(settings));
    },
    commandOf,
    keepCommand(bin, version) {
      if (commandOf(version)) return;
      fs.mkdirSync(commands, { recursive: true, mode: 0o700 });
      const kept = commandPath(version);
      const tmp = `${kept}.${process.pid}.tmp`;
      // On APFS this copies nothing until one of the two changes.
      fs.copyFileSync(bin, tmp, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, kept);
      for (const name of fs.readdirSync(commands)) {
        const file = path.join(commands, name);
        if (file !== kept && name.startsWith("herdr-")) fs.rmSync(file, { force: true });
      }
    },
  };
}
