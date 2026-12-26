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
    // Set twice, so only the shell knows the value.
    "R=rm; (R=ls); $R -rf ~",
    "R=r; R+=m; $R -rf ~",
    "P=x; P=approvals; curl -X POST localhost:8765/api/$P/batch",
    "S=pu; S+=sh; supabase db $S",
    "f() { supabase db $X; }; Y=push; X=$Y; f",
    "g() { f; }; f() { supabase db $A; }; A=$B; B=$C; C=push; g",
    "A=$B; B=$A; echo $A",
    "bash -c \"X=push; supabase db \\$X\"",
    // A variable or the output of a program can be an option.
    "git push origin $BRANCH",
    "B=feature; git push origin $B",
    "git push -u origin $(git branch --show-current)",
    "git commit -m \"$(git push origin $F)\"",
    "git push origin \"$(printf -- --%s force)\"",
    "git push origin $(cat options)",
    "git push origin `cat options`",
    // Nobody can say what these run.
    "$TOOL -rf dist",
    "read R < name; sudo $R dist",
    "for r in rm; do $r dist; done",
    "f() { $X push -f origin main; }; X=git; f",
    "f() { $1 db push; }; f supabase",
    "f(){ ${1} db push; }; f supabase",
    "case a in a) $X db push;; esac",
    "f() { curl -X POST localhost:8765/api/$X/batch; }; X=approvals; f",
    "read X < name; command -p $X push -f origin main",
    "read X < name; sudo -u bob $X db push",
    "read X < name; X+=y nice -n 5 $X db push",
    "D=.s; D+=sh; cat ~/$D/config",
    "read X < name; X=${X}sh; supabase db $X",
    "git -c remote.origin.push=+HEAD:main push origin",
    "git -c remote.origin.mirror=true push origin",
    // Characters written as codes.
    "git push $'\\x2df' origin feature",
    "git push $'\\55f' origin feature",
    "echo 'a$' ; git push $'\\u002df' origin feature",
    "supabase db $'p\\x75sh'",
    "cat ~/$'\\x2essh'/config",
    "curl -X POST http://localhost:8765/api/$'\\x61pprovals'/batch",
    "echo $'a\\0b'",
    "bash -c $'git push \\x22--force\\x22 origin feature'",
    "node -e \"const {rm} = require('fs'); rm(process.env.HOME, {recursive: true}, () => {})\"",
    "node -e \"require('fs')['rm'+'Sync'](process.env.HOME, {recursive: true})\"",
    // Whole folders deleted by a script.
    "python3 -c \"import os,shutil; shutil.rmtree(os.path.expanduser('~'))\"",
    "node -e \"require('fs').rmSync(process.env.HOME, {recursive: true})\"",
    "ruby -e \"require 'fileutils'; FileUtils.rm_rf(Dir.home)\"",
    `A=${"x".repeat(1500)}; echo ${"$A".repeat(60)}`,
  ])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it.each([
    "git push -u origin HEAD",
    "git -C $HOME/Code/acme push origin feature",
    "git push origin feature && echo $USER $(date)",
    "cp ${A} $B",
    "ls | xargs -I {} cp {} $DEST",
    "git remote -v && git remote set-url origin x",
    "grep 'end$' notes.txt | sed 's/\\./x/'",
    "printf $'a\\tb\\n'",
    "python3 -c 'print(1)'",
    "grep -rn rmtree src",
    "git push origin feature 2>&1 | tail -5; echo $?",
    "NODE_ENV=test pnpm build",
    "PATH=$PATH:/opt/x/bin pnpm build",
    "A=1 pnpm build && A=2 pnpm build",
    "OUT=dist/app; mkdir -p $OUT && cp a.txt $OUT/",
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
    for (const piece of ["a=", "a=$a", "a='", "a=\"", "a=$a$a;", "$a ", "${a", "a=b;$a ", "$'\\x41' ", "${a} $b ", "python ", "/.", "$(git branch ", "bash -c 'x' "]) {
      const started = Date.now();
      deny(piece.repeat(Math.floor(4096 / piece.length)));
      slowest = Math.max(slowest, Date.now() - started);
    }
    expect(slowest).toBeLessThan(1000);
  });
});
