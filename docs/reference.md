# pi-guards reference

For people who already use pi-guards and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Which commands ask](#which-commands-ask)
- [Which file changes ask](#which-file-changes-ask)
- [Other tools that are checked](#other-tools-that-are-checked)
- [Your answers](#your-answers)
- [Workers](#workers)
- [Who answers first](#who-answers-first)
- [What the judge goes by](#what-the-judge-goes-by)
- [Sensitive files](#sensitive-files)
- [The gravest reasons](#the-gravest-reasons)
- [MCP calls](#mcp-calls)
- [Your own rules](#your-own-rules)
- [Settings](#settings)
- [The decision log](#the-decision-log)
- [What is sent to a model](#what-is-sent-to-a-model)
- [Limits](#limits)
- [For extension authors](#for-extension-authors)

## Words used here

- **Flagged**: a call the rules found risky. It runs only after a rule, a model or you allow it.
- **Reason**: why it was flagged, such as "pushing to a remote". You see it in the question.
- **Workspace**: the folder Pi, or the worker, runs in.
- **Worker**: an agent started by pi-swarm, pi-teamwork, pi-orchestrator or pi-workflow.
- **Judge**: the chat model that reads a flagged call and allows it, asks you or blocks it.
- **Decision model**: a model that picks one of several answers and says how sure it is. It does not chat.

## Which commands ask

The rules read a command the way the shell does. Words inside quotes or a commit message do not count, so `git commit -m 'git push --force'` runs.

### Git

| Asks | Runs |
| --- | --- |
| `git push` with `--force`, `--force-with-lease`, `--delete`, `--mirror`, `--prune`, or a `+` or `:` before a branch | A plain `git push` |
| `git reset` with `--hard`, `--merge` or `--keep`, and `git clean -f` | `git rebase`, `git branch -D` |
| `git reflog expire`, `git gc --prune=now` | `git restore --staged`, switching or creating branches |
| `checkout .`, `checkout [ref] -- path`, `checkout name` where `name` is an existing file or directory, worktree restores, `stash drop/clear`, forced `rm` or `worktree remove`, `update-ref` and `filter-branch` | `checkout name` where no file or directory has that name, unknown git commands |
| Inline `-c`, config edits, computed keys, shell or risky aliases, hooks, helpers, drivers, includes and other settings that load or run code | Reads, ordinary settings like `user.name` or `pull.rebase` (including unset), `alias.st status` |

### Deleting and overwriting

These ask when the target is outside the workspace, is the workspace itself, is `.git`, `.jj` or `.hg`, or cannot be known in advance (`$x`, `src/*`):

- `rm -r` and `rm -f`
- `rsync --delete` and `find -delete`
- `chmod -R`

A named path inside the workspace runs (`rm -rf node_modules`), and so does one directly inside the temp folder (`rm -rf /tmp/abc`).

A command that removes, moves or overwrites an existing file outside the workspace, the temp folder and any repository asks too.

### System changes

- `sudo`, `su` and `doas`
- `dd` to a disk and anything else that writes to one
- `crontab` and `defaults write`
- Writing to a hidden file in your home folder, such as `~/.zshrc`
- Setting a variable that makes another program run code, such as `LD_PRELOAD` or `GIT_SSH_COMMAND`

### Code nobody has read

- A download that is run: `curl … | sh`, or saved first and then run. An interpreter in or after a group or loop behind a download's pipe counts too, such as `curl … | while read -r l; do node x.js; done` or `curl … | (head -1; cat) | python3 -m json.tool`
- Risky commands given to runners (`npx -c`, `uv run`), or visible in a script the command writes and runs
- Text sent into a shell: `echo … | sh`
- A program whose name is only known when it runs: `$x push`

Code written in the command itself (`python3 -c`, `node -e`) and `kill` run without asking.

### Publishing and remote changes

- Packages and images: `npm publish`, `npm unpublish`, `cargo publish`, `uv publish`, `poetry publish`, `docker push`, `docker build --push`
- Scripts named `deploy`, `release` or `publish`
- Servers and clouds: `terraform apply`, `kubectl delete`, `helm upgrade`, and `aws` commands that change something
- GitHub: merging, closing, reopening or locking a pull request; closing, deleting, transferring or locking an issue; changing releases, secrets or variables; workflow runs, and deleting a repository, gist or label
- Data: `docker system prune`, `docker volume rm`, `dropdb`, `redis-cli FLUSHALL`, and `DROP`, `TRUNCATE` or `DELETE FROM` given to a database program
- `curl -X DELETE` to another machine, and `gh api -X DELETE`
- MongoDB `dropDatabase`, `drop` and `deleteMany`, Prisma `migrate reset` or `db push --force-reset`, and Rails or Rake `db:drop` and `db:reset`
- Credential files (private keys, `.env`, cloud credentials, `.netrc`, `.npmrc`, Pi's `auth.json`) and environment dumps sent to another machine by upload options, pipes or input redirects, e.g. `env | curl` or `nc host 80 < .env`

Opening or commenting on a pull request or issue runs. Ordinary JSON requests, Authorization headers using a variable, local reads, `.env.example` and uploads to localhost do not trigger the secret rule.

## Which file changes ask

This covers Pi's `edit` and `write` tools.

| Change | What happens |
| --- | --- |
| A file in the workspace, the temp folder or any git, jj or hg repository | Runs |
| A new file elsewhere | Runs, unless it or its folder is hidden |
| An existing file elsewhere | Asks |
| `.git`, `.jj`, `.hg`, or Pi's own settings (`.pi`, `~/.pi/agent`) | Asks |
| The files that [grant permission](#files-that-grant-permission) | Asks you, never a model |
| A project file in a worker's worktree, under `.pi/worktrees` | Runs |
| A hidden file or folder in your home folder | Asks |
| A system folder such as `/etc`, or a macOS startup item | Asks, also with an `allow` rule |

The rows from `.git` down win over the ones above them. The home folder row has one exception: a project that lives deeper inside a hidden home folder can change its own files.

Links are followed. A link in the workspace that leads outside counts as outside.

The path is read as Pi reads it. `~` and `file://` are expanded, and a leading `@` is part of the name. When Pi's `edit` could pick between several spellings of a name, for example with different kinds of spaces, each one is checked.

## Other tools that are checked

| Tool | What is checked |
| --- | --- |
| `powershell` | The command, by the same rules. They know programs such as `git` and `rm`, not PowerShell's own language |
| `pi-background` | The command, like `bash` |
| `teamwork_workflow` | Its test command |
| `swarm`, action `verify` | Every check it would run |
| `generate_image` | Input images outside the workspace, even in another repository |
| `read`, `grep` | [Sensitive files](#sensitive-files), and [your own rules](#your-own-rules) |
| Tools of an MCP server (an outside program that gives Pi more tools) | Workers only: every call, answered by you, unless a server from your own `mcp.json` marks the tool as read-only |

## Your answers

Your main Pi session offers these choices:

- **Deny once** blocks this call. Esc does the same.
- **Allow once** runs this call only.
- **Allow git push for this session, any arguments** runs that program again without asking. It covers one reason only: if the same program is flagged for another reason, you are asked again. A push with an option that carries a command, such as `--receive-pack`, is allowed only as that exact command.
- **Allow this exact command for this session** appears instead when the call is risky enough, names a protected file, or cannot be read as a simple program.
- **Always allow this exact command in this project** runs it and saves [exactly this command](#your-own-rules) for this project.
- **Deny for this session** blocks this exact command until the session ends.
- **Create a rule…** opens the steps of [**Add a rule**](#your-own-rules) at the last one, filled in with a rule that clears this call: the program with its subcommand, such as `git push *`, or else exactly this command or file. Change it as you like; nothing is saved until you press Enter. Esc goes back step by step, to choose **Block** or **Ask me**, and then to the question. Once saved, the rule holds in all projects, and the call is checked again: it runs, is blocked, or asks again and says that the rule does not cover it.

**Create a rule…** is missing when no such rule can clear the call, as for `sudo` or `npx wrangler deploy`, or when an `ask` rule asks about it. For a command that seems to hold a password or token nothing is filled in.

"Always allow" for a command appears only when one rule can say just that command and would clear it. So it is missing for a command with quotes, `*`, a pipe or a second command, for the gravest reasons and sensitive files, for a call that an `ask` rule asks about, and for a command that seems to hold a password or token.

A question that does not fit the window is shown in pages, and says so. Page Down and Page Up turn them. Until you have seen the end, only the first answer, which allows nothing, can be picked.

File changes offer neither "for this session" nor "always". There is no time limit on a question, and only one is open at a time.

Without the interactive screen (print or JSON mode), a flagged call that no model allows is blocked.

`/guards off` lasts for the session, also after you resume it. A worker's call that is already waiting still needs its answer.

## Workers

![A list of waiting workers above the question about one of them](images/worker.png)

A flagged call from a worker waits before it runs. A list above the editor shows every waiting call, and Pi asks about them one at a time: **Deny**, **Allow once**, **Always allow this exact command in this project** when a rule can do that, **Create a rule…**, or **Deny with a reason**. Esc denies.

- The call waits as long as needed, also after you close Pi and open the session again.
- The question closes by itself when the call is answered elsewhere, for example on pi-swarm's board, or when the worker is stopped.
- Without the interactive screen, your main agent is told about the waiting call. Open the session in interactive Pi to answer it.

Workers have no "for this session" choices.

## Who answers first

[Your own rules](#your-own-rules) come first. A worker's [MCP call](#mcp-calls), the read of a [sensitive file](#sensitive-files), a change to a [file that grants permission](#files-that-grant-permission), a command behind an array index that pi-guards cannot surely read (`a[1|0]=x cmd`, or one with a blank: `a[ 0 ]=x cmd`), and one that is [too complex to check](#limits) or may run in [too many folders](#limits) then go straight to you, since no model should see what may be a secret read, or let an agent give itself rights. Every other flagged call goes through these steps:

1. **The fast pre-check**, a small decision model, may clear a routine call. It is off unless you turn it on, with `/guards decision on` for TypeSafe's Jev (it needs `TYPESAFE_API_KEY`). It clears a call only when it is sure that the call is routine and that no entry of your [lists](#what-the-judge-goes-by) fits. It never blocks, and it does not see flagged pushes, publishing, deploys, changes to `.git` or Pi's settings, [the gravest reasons](#the-gravest-reasons), or a command that pi-guards could not read: hidden in an expansion, given as text to a shell, or run with a variable that runs code.
2. **The AI judge**, a chat model, reads the call, what you said and the lists. It allows the call, asks you, or blocks it. The default is `claude-code/claude-sonnet-5-6`.
3. **You** decide the rest. The question shows what the models said.

The judge can block only by naming an entry of `hard_deny`. You see a notice, and the agent is told which entry it was.

A missing model, a failure, no quota, an unclear or cut answer, or no answer within 30 seconds (10 for the fast pre-check) leaves the call to you. Without the interactive screen your main session's call is then blocked, and a worker's waits. A judge that is missing or fails is told to you once per session. A command longer than 8,000 characters is never judged by a model.

With `/guards judge off` and no fast pre-check, every flagged call comes to you.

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

## Sensitive files

What an agent reads goes to its model's provider. So reading a file that is named like a secret asks you, and no model sees or clears the question. Without the interactive screen your main session's call is blocked, and a worker's waits.

- Files: `.env` and `.env.*`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, private ssh keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `auth.json` (Pi's own too), `mcp-auth.json`, `credentials.json` and service account files.
- Folders: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.config/gcloud` and `.config/gh`.

`.env.example`, `.env.sample`, `.env.template` and public keys do not ask.

This covers `read`, `grep` when its path or glob names such a file, and shell commands that visibly read one: `cat`, `head`, `grep`, `jq`, `sed` and similar, `git show HEAD:.env`, `< .env`, and copying, moving or linking one to another name (`cp`, `mv`, `ln`, `install`, `rsync`). A pattern counts when it spells part of such a name, as `cat .e*`, `cat .en[v]` or `cat .{env,x}` do, and so does a name whose brace lists make more than 64 spellings; `cat *` and `cat *.json` do not. Calls from code mode scripts are checked the same way. Listing names (`ls ~/.ssh`) and using a key (`ssh host`) do not ask.

To read one without a question, allow it: `Read(~/.kube/config)` in [your own rules](#your-own-rules).

## The gravest reasons

No `allow` rule clears these and the fast pre-check does not see them. The judge or you answer them:

- privilege escalation, such as `sudo`
- disk or system commands
- writing a system or startup file
- piping a download into a shell
- sending secrets to another machine

## Files that grant permission

Only you answer a change to these files, in your main session and for workers. No model sees the call and no `allow` rule clears it:

- your own `~/.pi/agent/pi-guards.json`, and `pi-guards.json.lock` beside it, which exists while it is saved
- Pi's list of trusted folders, `~/.pi/agent/trust.json`

This covers `edit` and `write`, and shell commands that visibly change them: `echo x >`, `cp`, `rm`, `sed -i`, `find -delete`, a git command that names them, also through a link, a wildcard or another spelling. A command that replaces or removes their folder, or may write any name into it (`tar -C ~/.pi/agent`), counts too. A copy into the folder counts by the names it copies.

Not seen, so these run without a question:

- a path that starts with a variable: `echo x > "$d/trust.json"`. After `cd "$d"` only the name `pi-guards.json` is seen
- a program not known to write the files it names, such as `perl -pi`, `patch`, `awk -i inplace` or `gzip` (see [Limits](#limits)), and `touch`, which changes no content
- a script that writes them without naming them, such as `node -e` with a computed path
- a link that the same command makes first

Without the interactive screen your main session's call is blocked, and a worker's waits. A project's own `.pi/pi-guards.json` goes to the judge, as other project settings do. `/guards` and **Always allow** save as before.

## MCP calls

Only you answer a worker's MCP call. No model sees or clears it. Its question can answer it for good, in this project:

- **Always allow this tool in this project**
- **Always allow all shop tools in this project, even those that change data**, for a server named `shop`

Such an answer holds for this project folder, this server name and the server's definition at that time. With another definition you are asked again. For a server that the project's `.pi/mcp.json` defines or replaces, Pi must trust the project too. Your `pi-guards.json` keeps a hash of the definition, not the definition. `/permissions` lists these rules under **Allow** and removes them.

An `allow` in [your own rules](#your-own-rules) holds in all projects, but only for a server from your own `mcp.json`. For a server that this project defines, **Add a rule** saves it for this project instead, and says so.

A tool its server marks as read-only runs without asking, but only when the server is defined in `mcp.json` in your Pi agent folder (`~/.pi/agent`). A server that a project's `.pi/mcp.json` defines, or replaces under the same name, is asked about unless you allowed it as above. A project entry that only changes `enabled`, `exposure` or `toolExposure` of your server does not replace it.

Your answer holds for the server as it is defined when you give it. If its definition in `mcp.json` changes while a call waits, the old answer does not count. The waiting call ends without running, and you are asked again when the worker repeats it. A call to a server that is not connected does not run and asks nothing.

## Your own rules

Rules settle a call for good, before any model and before the checks above. `/permissions` shows them in three lists, **Block** (`deny` in the file), **Ask me** (`ask`) and **Allow** (`allow`), each rule with where it comes from: `all projects` (your own file), `this project` ([always allowed](#always-allow) here) or `project file`. **Add a rule** asks what should happen, for what kind of call, and for which: type only the part inside the brackets, such as `git push *` for `Bash(git push *)`. It goes to your own file. Choose a rule of yours to remove it. What you change there holds at once, in this session and its workers, and the agent is told of the `deny` rules from its next run. Other open sessions read it at their next start. Without the interactive screen, `/permissions` prints the rules.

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
| `ask` | You are asked every time. No model sees the call. Without the interactive screen your main session's call is blocked and a worker's waits |
| `allow` | The call runs without a question and without a model |

| Rule | Matches |
| --- | --- |
| `Bash(git push *)` | A shell command. `*` is any text, and a final ` *` also covers the command without arguments. `Bash(git push:*)` is the same rule. Without `*` the whole command must be equal |
| `Edit(~/notes/**)` | Changing a file, with `edit` or `write` |
| `Read(~/.ssh/**)` | Reading a file, with `read`, `grep` or as an image |
| `mcp__server__tool`, `mcp__server__*` | A tool of an MCP server. The tool part is required. This is the only way a rule reaches your main session's MCP calls |

The start of a path says where it counts from:

| Path | Counts from |
| --- | --- |
| `//etc/hosts` | The root of the disk |
| `~/notes/**` | Your home folder |
| `/src/**` | The project |
| `src/**`, `./src/**` | The folder the call runs in. A `deny` or `ask` counts from the project too |

A single `/` is not the root of the disk. You are told when a rule names a folder that is there and not in the project, such as `/etc/hosts`.

In a path, `*` stays within one folder and `**` crosses folders. Links are followed. A `deny` or `ask` also covers everything in a folder it matches, and a single name such as `Read(.env)` or `Read(secrets/**)` matches at any depth. An `allow` matches only as written: `Edit(src/**)` does not cover `lib/src/a.ts`.

The rules are written as in [Claude Code](https://code.claude.com/docs/en/permissions). These things differ:

- An `allow` does not cover what is in a folder it matches: write `Edit(src/**)`, not `Edit(src)`.
- `/src` in your own file counts from the project, not from the settings folder.
- A final ` *` covers the command without arguments also when the rule has another `*`.
- Rules for other tools, a tool name alone (`Bash`), `Tool(parameter:value)`, and `!`, `?`, `[` or `\` in a path cannot be read. You are told what to write instead, such as `Edit(...)` for `Write(...)`.
- `deny` and `ask` see more forms of a command, as described below.

**Deny and ask are wide.** A `Bash` rule holds when any command in the call matches, also behind `git -C`, `timeout`, `sudo`, `bash -c` or `&&`. `Edit` and `Read` rules also hold for files a shell command visibly changes or reads. A command too hidden to check, such as `$G push` or one with an unclosed quote, asks you when you have such rules. Operands are not guessed: a rule does not see a file or word that comes from a variable, a wildcard, a form such as `~user` or the input, such as `cat "$f"`.

**Allow is narrow.** It runs a command only where, and with what, the rule shows. Every flagged command in the call must match, as written, and anything pi-guards does not know keeps the question. An allow never clears:

- one of [the gravest reasons](#the-gravest-reasons)
- a command that runs outside the project, or in a folder that is not known: after `cd ../other`, `cd "$d"`, `cd ~+/x`, `cd -` or `popd`. `cd sub && git push` is fine, but `cd sub && cd ..` asks: the first `cd` may fail
- a command that cannot be fully read: one with a variable, a wildcard, or text run by another program such as `bash -c`
- code from a here-document, the input or an option, such as `node -e`, `make -f -` or `git -c alias.x=!cmd x`. Other git settings given in the command, such as `-c core.sshCommand=cmd`, `core.pager`, `credential.helper` or `--config-env`, do run under a wide rule such as `Bash(git *)`
- a call that runs a substitution (`$(...)`), or that may change the shell the command runs in: it sets a variable (`A=1 npm publish`, `read`, `for`, `$((...))`), defines a function, or uses a shell builtin such as `source`, `alias` or `trap`. `echo`, `printf`, `test`, `[`, `set -euo pipefail` and similar are fine, and so is any other program
- a call that writes to a computed path, or outside the project and the temp folders, unless an `Edit` rule allows that file
- the read of a [sensitive file](#sensitive-files), unless a `Read` rule allows it. A `Bash` rule is not enough
- a shell command that changes a home config file, Pi's project settings or `.git`. Use an `Edit` rule for those files
- a change to a `pi-guards.json` that holds rules, also through a link, in the file it links to, or by a git command that names it or its folder. A git command for the whole tree is not seen as such a change: `git checkout branch`, `git checkout -f`, `git reset --hard` and `git clean` may remove or replace the file
- a change to a [file that grants permission](#files-that-grant-permission)
- a call to an MCP server that a project defines or replaces, unless you [allowed it for that project](#mcp-calls)
- a command whose steering file another command in the same call visibly changes: `echo x > .npmrc && npm publish`, or a new `Makefile` before `make deploy`. This covers a list of known files per program (`package.json`, `Dockerfile`, `*.tf` and similar), `.env` files, the files the command names, and the script it runs. For a `git push`, every other git command in the call must be one known to leave its remote, git's settings, the upstream and the current branch alone: `add`, `commit`, `status`, `log`, `diff`, `show`, `tag`, `reset`, `merge`, `rebase`, `fetch`, `pull`, `stash`, another `push` and a few more, in their plain forms, the reading forms of `remote`, `branch` and `config`, and a setting such as `user.name`. So `git add . && git commit -m x && git push -f` runs, and `git remote set-url origin … && git push -f`, `git checkout fix && git push -f` or an alias before the push asks

A rule shows the command, not what the command reads from its input, its files or its settings. An allowed `make deploy` or `npm publish` follows the `Makefile` or `.npmrc` it finds, also when an earlier call changed it, or when the same call did so in a way that is not visible: an unpacked archive, a program that writes files, or a script the package runs. The same goes for a git remote, a kubectl or docker context and a terraform workspace.

**A project** can have its own `.pi/pi-guards.json` with `deny` and `ask`. Its `allow` rules wait until you accept them: open `/permissions` and choose **Review the allow rules of this project** in the `allow` list, which shows every rule in full, in pages when they do not fit; you can accept only after the last page. They then hold at once, as your own would, and only while Pi trusts the project. They wait again when the list changes in any way, such as after a `git pull`. You are told at the start how many wait or hold.

What you accept is saved in your own `pi-guards.json` under `acceptedAllow`, for that exact folder. To take it back, choose **Take back what you accepted for this project** in `/permissions`; that counts at once. A script the agent runs that writes this file in a hidden way is not seen, as for any file.

Workers follow the rules of the project your session is open in, whatever folder they work in.

<a id="always-allow"></a>**Always allow** saves its rules in your own `pi-guards.json`, each for one exact project folder:

```json
{
  "projectAllow": {
    "/Users/me/shop": [
      "Bash(git push -f origin main)",
      { "rule": "mcp__docs__*", "server": "docs", "fingerprint": "9f2c…" }
    ]
  }
}
```

The second is for an [MCP server](#mcp-calls), as it was defined when you allowed it. A command clears a call only when its whole text is that command, blanks at the ends aside. With anything before, after or around it, or other quotes, you are asked again: `git push -f origin main | cat`, `timeout 5 git push -f origin main`. A `*` is no pattern here. Deny and ask rules still win, and what no `allow` clears stays so.

They hold at once in this session and its workers, also for a worker in another folder, where the command still has to be one an `allow` may clear. Other open sessions read them at their next start. `/permissions` lists those of this project and removes them.

**A mistake never loosens the guards.** You are told about every rule or file that cannot be read, a rule over 500 characters included. If it might have denied something, every call asks until you fix it. A broken `allow` rule allows nothing.

Rules are read when a session starts. A change you make in the file itself counts from the next start or `/reload`; until then `/permissions` says that the files changed. `/guards off` turns the rules off too.

While `/guards` or `/permissions` is open, a question about a call waits until you close it, and the screen says so. Keys you are still typing then do not answer it.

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

## Limits

- pi-guards reads commands; it does not contain them. It is a safety net, not a sandbox. Global installs, package runners like `npx` and `uvx`, and writing and running a script do not ask by themselves. Existing aliases, unknown git subcommands, programs and project scripts are not inspected. Any of them can do anything your account can.
- Some losses do not ask: local cleanup can discard work, and so can `git checkout name` without `--` for a file already deleted from disk, or for a pattern or a computed name. The name is looked up where the command runs, after a visible `cd` or `git -C`, so a branch named like a file there asks too. The secret rule recognizes common file names and visible data flows, not contents or arbitrary program behavior.
- Input given to a script file or to code on the command line counts as its data, even where that program runs it, as `python3 manage.py shell` does.
- A command too complex for the rules to follow is flagged, not trusted, and only you answer it. The same holds for one that may run in more than 64 folders. Each `cd` into a new relative folder can double their number, so six in one call can be enough.
- A secret read that is hidden in text for a shell (`printf '%s' 'cat .env' | sh`) is not recognized as one. The judge answers it, not surely you.
- The judge is a model, and a model can be wrong or be misled by what it reads. It sees the text of a call, not what a program or script on your machine does.
- A message that another extension sends in your name counts as typed by you.
- Sensitive files are known by name. A search over a whole folder, a program or script that opens one itself, `source .env`, and a secret under an ordinary name do not ask.
- A file or link that is swapped between the check and the change is not noticed.
- If a command's own path goes through a link and then `..` (`link/../file`), the command rules can judge a different file from the one the shell opens.
- The "read-only" mark of a server from your own `mcp.json` is taken on trust.
- An MCP call that waits for you ends if its server is not connected when Pi reopens; the worker can call again.
- An answer to an MCP call is tied to the server's definition, not to the contents of the program it starts, what a remote server does, the values of the environment variables it names, or the account signed in.

## For extension authors

An extension that runs workers can put these guards on them. The contract is `GuardsHost` in `@minhtri2710/pi-durable-shared/guards-host`, and `guards()` from the same module returns it, or `undefined` when pi-guards is not installed.

- Install `extensions(host)` in your Harness, then call `opened` and `closed`.
- Pass `untrustedPrefixes` if your extension writes messages to its workers. Messages that start with one of them are not taken as the user's words. Everything else you submit to a worker counts as its task, which can authorise a `soft_deny` action.
- To show waiting calls in your own view, use `pending`, `subscribe` and `decide`. While `watch` is held, pi-guards does not ask about your calls itself.

pi-guards only decides whether a call may run. Reviewing and testing a worker's result is up to your extension.
