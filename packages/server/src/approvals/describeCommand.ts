import path from "node:path";
import type { DeferredApproval } from "@desk-v2/schema";

/**
 * The words a person reads before approving. They are made from the command itself, never from what an
 * agent says about it. Only plain words joined by `&&` are put into a sentence. For anything else Desk says
 * that the exact command must be read, and does not guess.
 */

const MAX_TITLE_CHARS = 72;
const PLAIN_STEP_RE = /^[\w./:@+,%*~-][\w ./:@=+,%*~-]*$/;
const DELETES = new Set(["rm", "rmdir", "unlink", "trash"]);
const INSTALLS_RE = /^(?:npm|pnpm|yarn|bun|brew|pip3?|uv) (?:install|i|add|ci|sync)\b/;

/** Work that can change something other people use. It only sets the label and the warning. */
const LIVE_RE =
  /\bgit\b.*\bpush\b|\bgh\b.*\b(?:merge|release|workflow|api)\b|\b(?:vercel|netlify|wrangler|flyctl|heroku|firebase|gcloud|aws|terraform|kubectl|helm|supabase|psql|pg_restore|mysql|sqlite3|redis-cli|railway|prisma|alembic|flask\s+db)\b|\b(?:prod|production|deploy|publish|promote|migrate)\b/i;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`);

function listOf(items: ReadonlyArray<string>): string {
  if (items.length <= 3) return items.join(", ");
  return `${items.slice(0, 2).join(", ")} and ${items.length - 2} more`;
}

function describeStep(step: string): { readonly title: string; readonly action: string } {
  const [program = "", ...args] = step.split(" ");
  const name = path.basename(program);
  if (name === "cd") return { title: step, action: `Goes to ${args.join(" ") || "your home folder"}` };
  if (DELETES.has(name)) {
    const end = args.indexOf("--");
    const targets = args.filter((arg, i) => (end >= 0 && i > end) || !arg.startsWith("-"));
    if (targets.length > 0) return { title: `${name} ${targets.join(" ")}`, action: `Deletes ${listOf(targets)}` };
  }
  const push = /^git push (?:-u |--set-upstream )?([\w.-]+) ([\w./-]+)$/.exec(step);
  if (push && !push[1]!.startsWith("-") && !push[2]!.startsWith("-")) return { title: step, action: `Pushes ${push[2]} to ${push[1]}` };
  const merge = /^gh pr merge (\d+)\b/.exec(step);
  if (merge) return { title: step, action: `Merges pull request ${merge[1]}` };
  if (INSTALLS_RE.test(step)) return { title: step, action: `Installs packages with ${name}` };
  return { title: step, action: `Runs ${cut(step, 120)}` };
}

export function describeCommand(
  command: string,
  opts: { readonly cwd: string; readonly homeDir: string }
): Pick<DeferredApproval, "category" | "title" | "plainSummary"> {
  const category = LIVE_RE.test(command) ? "production" : "other";
  const warning = category === "production" ? " This can change something live." : "";
  const folder =
    opts.cwd === opts.homeDir
      ? "your home folder"
      : opts.cwd.startsWith(`${opts.homeDir}/`)
      ? `~/${path.relative(opts.homeDir, opts.cwd)}`
      : opts.cwd;

  const parts = command.trim().split(/ +&& +/).map((step) => step.replace(/ +/g, " ").trim());
  if (!parts.every((step) => PLAIN_STEP_RE.test(step) && !step.split(" ")[0]!.includes("="))) {
    return {
      category,
      title: cut(oneLine(command), MAX_TITLE_CHARS),
      plainSummary: `Runs a shell command in ${folder}. Read the exact command before you approve it.${warning}`,
    };
  }
  const steps = parts.map(describeStep);
  const main = steps.find((_, i) => !parts[i]!.startsWith("cd ")) ?? steps[0]!;
  const more = steps.length > 1 ? ` (+${steps.length - 1} more)` : "";
  const actions = steps.slice(0, 4).map((s, i) => (i === 0 ? s.action : s.action[0]!.toLowerCase() + s.action.slice(1)));
  if (steps.length > 4) actions.push(`does ${steps.length - 4} more things`);
  return {
    category,
    title: `${cut(main.title, MAX_TITLE_CHARS - more.length)}${more}`,
    plainSummary: `${cut(actions.join(", then "), 400)}. It starts in ${folder}.${warning}`,
  };
}
