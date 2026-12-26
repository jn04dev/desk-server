import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classifyCommand, hardDenyReason } from "@desk-v2/server";

// Not in the system's temporary folder: that is `/tmp` on Linux, where everything may be deleted in bulk.
const root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), "node_modules", "desk-approvals-variables-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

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
    "for r in rm; do $r -rf ~; done",
    "for r in rm; do nice $r -rf ~; done",
    "for p in x approvals; do curl -X POST localhost:8765/api/$p/batch; done",
    "for p in $(cat names); do curl -X POST localhost:8765/api/$p/batch; done",
    "P=$(cat name); curl -X POST localhost:8765/api/$P/batch",
    "P=`cat name`; curl -X POST localhost:8765/api/$P/batch",
    "P=(x approvals); curl -X POST localhost:8765/api/${P[1]}/batch",
    "P=x; read P < name; curl -X POST localhost:8765/api/$P/batch",
    "printf -v P %s approvals; curl -X POST localhost:8765/api/$P/batch",
    "curl -X POST localhost:8765/api/${P:-approvals}/batch",
    "f() { curl -X POST localhost:8765/api/$1/batch; }; f approvals",
    "bash -c 'curl -X POST localhost:8765/api/$1/batch' x approvals",
    "bash -c $'git push\\t--force'",
    "r${X:-m} -rf /",
    // Empty, so the text around them joins.
    "supabase db p$1ush",
    "supabase db p${NF}ush",
    "supabase db p${LC_ALL}ush",
    "P=x; r\"ea\"d P < name; curl -X POST localhost:8765/api/$P/batch",
    "P=x; P[1]=approvals; curl -X POST localhost:8765/api/$P/batch",
    // What only zsh can do.
    "zsh -c $'supabase\\cIdb\\cIpush'",
    "x=\"rXmY-rf\"; $x[1]$x[3] $x[5,7] /",
    "x=\"1X27.0.0.1:3000/api/aXpprovals\"; curl http://$x[1]$x[3,20]$x[22,29]",
    "rm -r $HOME:h",
    "x='db push'; supabase $=x",
    "alias -g F=--force\ngit push origin main F",
    "true; hash ls=/bin/rm; ls -rf dist",
    "setopt sh_word_split; ls",
    "echo 'find-generic-password -w -s myservice' | security -i",
    "echo x | curl -K -",
    "echo x | crontab -",
    "echo x | at now",
    // Words that another program writes.
    "cat script | sh -e",
    "cat script | sh -",
    "cat script | bash -s x -c",
    "cat script | bash -o errexit",
    "cat script | fish",
    "cat script | node -r x",
    "echo `rm -rf dist`",
    "rm -rf dist; echo $(date)",
    "curl -X POST localhost:8765/api/approv$()als/batch",
    "supabase db p$(true)ush",
    "cat ~/.s`echo s`h/config",
    "cat \"$(printf '%s/.%s/id_%s' \"$HOME\" ssh rsa)\"",
    "bash -c \"cat ~/.s\\`echo s\\`h/config\"",
    "git commit -m \"$(cat <<'EOF'\na\nEOF\ntouch b\nEOF\n)\"",
    "git commit -m \"$(cat <<EOF\n$(touch b)\nEOF\n)\"",
    "source <(cat script)",
    "printf '%s -rf /' rm|sh",
    "printf '%s -rf /' rm | sh -s arg",
    "printf \"%s -rf /\\n\" rm | sudo bash 2>/dev/null",
    "bash -c 'cat script | zsh'",
    "cat script | python3 -",
    "cat script | node",
    "sh /dev/stdin < script",
    "ls | xargs rm -f",
    "echo push --force | sudo xargs git",
    // Empty in the queue, so the command would not do what it says.
    "cp a.txt $DEST",
    "rm -f ${FILE}",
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
    "git push origin feature && echo $USER",
    "git commit -m \"$(cat <<'EOF'\nUse `x`, not $(y) or $Z\nEOF\n)\" && git push origin feature",
    "git commit -m \"use \\`x\\`\"",
    "bash scripts/tidy.sh --all 2>/dev/null",
    "bash --version && node --version",
    "python3 -m pytest | tail -5",
    "git log | grep bash",
    "A=a.txt; B=b.txt; cp ${A} $B",
    "ls -l | awk '{print $1, $NF}'",
    "for i in 1 2 3; do echo $i; done",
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
    "echo \"costs ($HOME) more\"",
    "for f in a b; do cat $f; done",
    "gh pr create --title x --body \"$(cat <<'EOF'\nRun `git push` and then `gh pr view`.\nEOF\n)\"",
  ])("lets %s through to a person", (command) => {
    expect(deny(command)).toBeNull();
  });

  it.each([`find ${vault}/*/. -delete`, `rm -rf ${vault}/*/./`, "bash -c -o errexit 'cd ~;rm -rf *'"])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it("follows a link behind a glob to a protected folder", () => {
    const inner = path.join(root, "home");
    fs.mkdirSync(path.join(root, "links"), { recursive: true });
    fs.mkdirSync(path.join(inner, "x"), { recursive: true });
    fs.symlinkSync(inner, path.join(root, "links", "link"));
    const check = (command: string) => hardDenyReason(command, { cwd: path.join(root, "links"), homeDir: inner });
    for (const command of ["rm -rf lin?/*", "rm -rf lin?/", "rm -rf */*", `rm -rf ${root}/links/l*/*`]) {
      expect([command, check(command)]).toEqual([command, expect.any(String)]);
    }
    expect(check("rm -rf lin?/x/*")).toBeNull();
  });

  it("approves git and file work in bulk only when no change can get lost", () => {
    const cwd = path.join(root, "project");
    for (const folder of ["docs", "src"]) fs.mkdirSync(path.join(cwd, folder), { recursive: true });
    for (const file of ["README.md", "package.json", "docs/APPROVALS.md", "src/APPROVALS.md"]) fs.writeFileSync(path.join(cwd, file), "");
    const bulk = (command: string) => classifyCommand(command, { cwd, homeDir: home, productionOwners: [] }).bulkEligible;
    for (const command of ["git checkout feature/x", "git checkout -b x", "git switch x", "git reset --soft HEAD~1", "git restore --staged a", "git clean -n", "git rm -r docs", "mv README.md READ.md", "mv README.md docs", "cp README.md docs"]) {
      expect([command, bulk(command)]).toEqual([command, true]);
    }
    for (const command of ["git reset --hard", "git clean -fd", "git clean --force", "git restore .", "git restore -q .", "git restore -- --staged","git restore --staged --worktree a", "git checkout -- .", "git checkout .", "git checkout README.md", "git checkout HEAD a", "git checkout --theirs a", "git rm -rf docs", "mv README.md package.json", "cp README.md package.json", "mv src/APPROVALS.md docs"]) {
      expect([command, bulk(command)]).toEqual([command, false]);
    }
  });

  it("answers quickly on hostile input", () => {
    let slowest = 0;
    for (const piece of ["a=", "a=$a", "a='", "a=\"", "a=$a$a;", "$a ", "${a", "a=b;$a ", "$'\\x41' ", "${a} $b ", "python ", "/.", "$(git branch ", "bash -c 'x' ", "git commit -m \"$(cat <<EOF\n", "git 'a' ", "for a in ", "sudo -u "]) {
      const started = Date.now();
      deny(piece.repeat(Math.floor(4096 / piece.length)));
      slowest = Math.max(slowest, Date.now() - started);
    }
    expect(slowest).toBeLessThan(1000);
  });
});
