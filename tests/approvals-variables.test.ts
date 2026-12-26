import { describe, expect, it } from "vitest";
import { hardDenyReason } from "@desk-v2/server";

const home = "/Users/alice";
const vault = `${home}/Documents/Vault`;
const deny = (command: string) => hardDenyReason(command, { cwd: `${home}/Code/acme`, homeDir: home, protectedRoots: [vault] });

describe("hard-deny rules and shell variables", () => {
  it.each([
    "F=--force; git push origin feature $F",
    "F=--fo\"rce\"; git push origin feature ${F}",
    "A=--fo; F=${A}rce; git push origin feature $F",
    "B=+main && git push origin $B",
    "bash -c 'F=-f; git push origin feature $F'",
    "R=rm; $R -rf \"$HOME\"",
    "R=rm; $R -rf ~; R=ls",
    "S=supabase; $S db push",
    "P=approvals; curl -X POST http://localhost:8765/api/$P/DA-001/approve",
    "K=id_rsa; cat backup/$K",
    // What a program prints can be an option.
    "git push origin \"$(printf -- --%s force)\"",
    "git push origin $(cat options)",
    "git push origin `cat options`",
    // Nobody can say what these run.
    "$TOOL -rf dist",
    "read R < name; sudo $R dist",
    "for r in rm; do $r dist; done",
    `A=${"x".repeat(1500)}; ${"B=$A$A$A; A=$B; ".repeat(20)} echo $A`,
  ])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it.each([
    "B=feature; git push origin $B",
    "git push -u origin $(git branch --show-current)",
    "git push -u origin \"$(git rev-parse --abbrev-ref HEAD)\"",
    "B=$(git branch --show-current); git push origin $B",
    "git push origin feature && echo $(date) $USER",
    "NODE_ENV=test pnpm build",
    "$HOME/bin/tidy docs",
    "echo \"costs ($X) more\"",
    "for f in a b; do cat $f; done",
    "gh pr create --title x --body \"$(cat <<'EOF'\nRun `git push` and then `gh pr view`.\nEOF\n)\"",
  ])("lets %s through to a person", (command) => {
    expect(deny(command)).toBeNull();
  });

  it.each([`find ${vault}/*/. -delete`, `rm -rf ${vault}/*/./`, "bash -c -o errexit 'cd ~;rm -rf *'"])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it("answers quickly on hostile input", () => {
    let slowest = 0;
    for (const piece of ["a=", "a=$a", "a='", "a=\"", "a=$a$a;", "$a ", "${a", "a=b;$a ", "/.", "$(git branch ", "bash -c 'x' "]) {
      const started = Date.now();
      deny(piece.repeat(Math.floor(4096 / piece.length)));
      slowest = Math.max(slowest, Date.now() - started);
    }
    expect(slowest).toBeLessThan(1000);
  });
});
